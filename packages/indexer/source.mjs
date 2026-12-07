import { createHash } from 'node:crypto';
import { address, getAddressDecoder } from '@solana/kit';
import { validateNativeConfiguration } from '../solana/native-client.ts';
import { programDataPin } from '../solana/program-pin.ts';
import { VAULT_PROGRAM as VAULT, TOKEN_2022_PROGRAM as TOKEN_2022 } from '../solana/native-market.ts';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(canonical(value))).digest('hex');
export const integer = value => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Unsafe or negative slot/index.');
  return n;
};
export function validateConfiguration(input) {
  if (!input || input.version !== 1 || typeof input.enabled !== 'boolean') throw new Error('Invalid indexer configuration.');
  if (!input.enabled) return { version: 1, enabled: false };
  validateNativeConfiguration(input.deployment);
  // Release deployments name their reviewed publisher; the public fixture is a development default only.
  if (input.deployment.rewardPublisher !== undefined) address(input.deployment.rewardPublisher);
  if (input.deployment.protocolTreasury !== undefined) address(input.deployment.protocolTreasury);
  if (input.deployment.protocolTreasury !== undefined && input.deployment.protocolTreasury === input.deployment.rewardPublisher) throw new Error('The protocol treasury and reward publisher must differ.');
  integer(input.anchor?.slot); address(input.anchor?.blockhash);
  if (!Array.isArray(input.markets ?? [])) throw new Error('Invalid market display metadata.');
  return structuredClone(input);
}

/** Read-only local RPC. No submission or signing method is exposed. */
export function createFinalizedRpc(configuration, fetcher = fetch) {
  const config = validateConfiguration(configuration);
  if (!config.enabled) throw new Error('Indexer is disabled until a deployment is configured.');
  let id = 0;
  const call = async (method, params = []) => {
    const requestId = ++id;
    let response;
    // Public endpoints rate-limit reads (HTTP 429): back off and retry. The indexer never submits.
    for (let attempt = 0; ; attempt++) {
      response = await fetcher(config.deployment.endpoint, { method: 'POST', redirect: 'error', credentials: 'omit',
        signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) });
      if (response.status !== 429 || attempt >= 6) break;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
    if (!response.ok) throw new Error(`Native RPC HTTP ${response.status}.`);
    const body = await response.text();
    if (body.length > 64_000_000) throw new Error('Native RPC response exceeds the local ingestion limit.');
    const result = JSON.parse(body);
    if (result.id !== requestId || result.jsonrpc !== '2.0' || result.error || !Object.hasOwn(result, 'result')) throw new Error(`Native RPC ${method} returned an invalid or failed response.`);
    return result.result;
  };
  const account = async key => {
    const result = await call('getAccountInfo', [key, { commitment: 'finalized', encoding: 'base64', minContextSlot: config.anchor.slot }]);
    if (!result?.value || integer(result.context?.slot) < config.anchor.slot || result.value.data?.[1] !== 'base64') throw new Error('Missing finalized program identity.');
    return { ...result.value, bytes: Buffer.from(result.value.data[0], 'base64') };
  };
  const maxVersion = config.deployment.transactionVersions?.includes(1) ? 1 : 0;
  // 'full' fetches complete blocks (localnet/archive). 'filtered' fetches only block headers plus
  // address-indexed transactions; it trusts the RPC's address index for completeness (documented).
  // 'sparse' (public clusters with rate-limited block reads) is 'filtered' that commits only the blocks holding
  // address-indexed transactions plus the latest produced block of each window. Coverage of the gaps rests on
  // the RPC's address index, as in 'filtered'; each committed block still carries its own finalized header.
  const sparse = config.ingestion?.mode === 'sparse';
  const filtered = config.ingestion?.mode === 'filtered' || sparse;
  let prepared = null;
  async function signaturesInRange(target, start, end) {
    const found = [];
    let before;
    for (;;) {
      const page = await call('getSignaturesForAddress', [target, { commitment: 'finalized', limit: 1000, ...(before ? { before } : {}) }]);
      if (!Array.isArray(page)) throw new Error('Address signature index is malformed.');
      for (const item of page) if (integer(item.slot) >= start && item.slot <= end) found.push(item.signature);
      if (page.length < 1000 || integer(page.at(-1).slot) < start) return found;
      before = page.at(-1).signature;
    }
  }
  async function filteredBlock(slot) {
    if (!prepared || slot < prepared.start || slot > prepared.end) await this_.prepare(slot, slot, prepared?.watched ?? []);
    const header = await call('getBlock', [slot, { commitment: 'finalized', encoding: 'json', transactionDetails: 'none', rewards: false, maxSupportedTransactionVersion: maxVersion }]);
    if (!header) throw new Error(`Finalized block ${slot} is unavailable; coverage cannot advance.`);
    let transactions = prepared.bySlot.get(slot) ?? [];
    if (transactions.length) {
      // Execution order and provenance come from the finalized block's own signature list.
      const order = (await call('getBlock', [slot, { commitment: 'finalized', encoding: 'json', transactionDetails: 'signatures', rewards: false, maxSupportedTransactionVersion: maxVersion }])).signatures;
      const index = new Map(order.map((signature, i) => [signature, i]));
      if (transactions.some(t => !index.has(t.transaction.signatures[0]))) throw new Error('Address-indexed transaction is missing from its finalized block.');
      transactions = transactions.map(t => ({ ...t, blockIndex: index.get(t.transaction.signatures[0]) })).sort((a, b) => a.blockIndex - b.blockIndex);
    }
    const { blockhash, previousBlockhash, parentSlot, blockTime, blockHeight } = header;
    return { blockhash, previousBlockhash, parentSlot, blockTime, blockHeight, transactions };
  }
  const this_ = {
    async verify() {
      if (await call('getGenesisHash') !== config.deployment.genesis) throw new Error('RPC genesis conflicts with the pinned deployment.');
      for (const expected of config.deployment.programs) {
        const actual = await account(expected.address);
        if (!actual.executable || actual.owner !== expected.loader || digest(actual.bytes) !== expected.dataSha256.toLowerCase()) throw new Error('Native program identity changed or does not match configuration.');
        if (expected.loader === 'BPFLoaderUpgradeab1e11111111111111111111111') {
          if (actual.bytes.length !== 36 || actual.bytes.readUInt32LE(0) !== 2 || getAddressDecoder().decode(actual.bytes.subarray(4)) !== expected.programData.address) throw new Error('Upgradeable program pointer conflicts with configuration.');
          const code = await account(expected.programData.address);
          // The pin is the upgrade authority and the code. The deployment slot is not compared:
          // anyone can extend a program, which moves the slot and adds padding but changes neither.
          const pin = code.executable || code.owner !== expected.loader ? null : await programDataPin(code.bytes);
          if (!pin || pin.authority !== expected.programData.authority || pin.codeSha256 !== expected.programData.codeSha256.toLowerCase()) throw new Error('Program code or upgrade authority conflicts with configuration.');
        }
      }
    },
    async tip() { return integer(await call('getSlot', [{ commitment: 'finalized' }])); },
    window: sparse ? 2_000 : 128,
    async slots(start, end) {
      if (sparse) {
        if (!prepared || prepared.start !== start || prepared.end !== end) throw new Error('Sparse ingestion prepares a range before listing its slots.');
        const produced = await call('getBlocks', [integer(Math.max(start, end - 150)), integer(end), { commitment: 'finalized' }]);
        if (!Array.isArray(produced) || produced.some(slot => integer(slot) < start || slot > end)) throw new Error('RPC block range is malformed.');
        const chosen = new Set([...prepared.bySlot.keys()].filter(slot => slot >= start && slot <= end));
        if (produced.length) chosen.add(produced.at(-1));
        return [...chosen].sort((a, b) => a - b);
      }
      const result = await call('getBlocks', [integer(start), integer(end), { commitment: 'finalized' }]);
      if (!Array.isArray(result) || result.some((slot, i) => integer(slot) < start || slot > end || (i && slot <= result[i - 1]))) throw new Error('RPC block range is malformed.');
      return result;
    },
    async block(slot) {
      if (filtered) return filteredBlock(integer(slot));
      const block = await call('getBlock', [integer(slot), { commitment: 'finalized', encoding: 'json', transactionDetails: 'full', rewards: false, maxSupportedTransactionVersion: maxVersion }]);
      if (!block) throw new Error(`Finalized block ${slot} is unavailable; coverage cannot advance.`);
      return block;
    },
    /** Filtered mode: load every finalized transaction touching the vault program or a watched mint in [start, end]. */
    async prepare(start, end, watched) {
      if (!filtered) return;
      const queue = [...new Set([VAULT, ...watched])], seen = new Set(queue);
      prepared = { start, end, bySlot: new Map(), watched: [...seen] };
      while (queue.length) {
        const target = queue.shift();
        for (const signature of await signaturesInRange(target, start, end)) {
          if ([...prepared.bySlot.values()].some(list => list.some(t => t.transaction.signatures[0] === signature))) continue;
          const tx = await call('getTransaction', [signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: maxVersion }]);
          if (!tx || integer(tx.slot) < start || tx.slot > end) throw new Error('Address-indexed transaction is unavailable or outside its range.');
          const entry = { transaction: tx.transaction, meta: tx.meta, ...(tx.version !== undefined ? { version: tx.version } : {}) };
          prepared.bySlot.set(tx.slot, [...(prepared.bySlot.get(tx.slot) ?? []), entry]);
          // Mints first seen through the vault (launches) are watched too: burns and other
          // non-hooked instructions touch the mint but not the vault program.
          for (const row of [...(tx.meta?.preTokenBalances ?? []), ...(tx.meta?.postTokenBalances ?? [])]) {
            if (row.programId === TOKEN_2022 && !seen.has(row.mint)) { seen.add(row.mint); queue.push(row.mint); prepared.watched.push(row.mint); }
          }
        }
      }
    },
  };
  return this_;
}
