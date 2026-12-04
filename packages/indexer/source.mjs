import { createHash } from 'node:crypto';
import { address, getAddressDecoder } from '@solana/kit';
import { validateNativeConfiguration } from '../solana/native-client.ts';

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
    const response = await fetcher(config.deployment.endpoint, { method: 'POST', redirect: 'error', credentials: 'omit',
      signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) });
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
  return {
    async verify() {
      if (await call('getGenesisHash') !== config.deployment.genesis) throw new Error('RPC genesis conflicts with the pinned deployment.');
      for (const expected of config.deployment.programs) {
        const actual = await account(expected.address);
        if (!actual.executable || actual.owner !== expected.loader || digest(actual.bytes) !== expected.dataSha256.toLowerCase()) throw new Error('Native program identity changed or does not match configuration.');
        if (expected.loader === 'BPFLoaderUpgradeab1e11111111111111111111111') {
          if (actual.bytes.length !== 36 || actual.bytes.readUInt32LE(0) !== 2 || getAddressDecoder().decode(actual.bytes.subarray(4)) !== expected.programData.address) throw new Error('Upgradeable program pointer conflicts with configuration.');
          const code = await account(expected.programData.address);
          if (code.executable || code.owner !== expected.loader || code.bytes.length < 13 || code.bytes.readUInt32LE(0) !== 3 ||
              code.bytes.readBigUInt64LE(4) > BigInt(config.anchor.slot) || digest(code.bytes) !== expected.programData.dataSha256.toLowerCase()) throw new Error('Program code, authority or deployment slot conflicts with the archive boundary.');
        }
      }
    },
    async tip() { return integer(await call('getSlot', [{ commitment: 'finalized' }])); },
    async slots(start, end) {
      const result = await call('getBlocks', [integer(start), integer(end), { commitment: 'finalized' }]);
      if (!Array.isArray(result) || result.some((slot, i) => integer(slot) < start || slot > end || (i && slot <= result[i - 1]))) throw new Error('RPC block range is malformed.');
      return result;
    },
    async block(slot) {
      const block = await call('getBlock', [integer(slot), { commitment: 'finalized', encoding: 'json', transactionDetails: 'full', rewards: false, maxSupportedTransactionVersion: maxVersion }]);
      if (!block) throw new Error(`Finalized block ${slot} is unavailable; coverage cannot advance.`);
      return block;
    },
  };
}
