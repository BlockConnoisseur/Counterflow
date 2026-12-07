import { getAddressDecoder, getBase58Encoder } from '@solana/kit';
import { VAULT_PROGRAM } from '../solana/native-market.ts';

const key = bytes => {
  if (bytes.length !== 32) throw new Error('Invalid native event address.');
  return getAddressDecoder().decode(bytes);
};
/** A multisig proposal is not due until enough governors approve it. */
const NOT_DUE = 2n ** 64n - 1n;
const number = bytes => {
  if (bytes.length !== 8) throw new Error('Invalid native event amount.');
  return bytes.readBigUInt64LE();
};
function fields(line) {
  return line.slice(14).split(' ').map(value => {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error('Invalid program event encoding.');
    return Buffer.from(value, 'base64');
  });
}
function decode(parts) {
  const tag = parts[0].toString('utf8');
  // Governance is not a market event: it is recorded separately so pending upgrades stay visible.
  const governance = { CF_UPGRADE_PROPOSED: 6, CF_UPGRADE_APPROVED: 6, CF_UPGRADE_CANCELLED: 3, CF_UPGRADE_EXECUTED: 5 };
  if (tag in governance) {
    if (parts.length !== governance[tag]) throw new Error(`Malformed ${tag} event.`);
    if (tag === 'CF_UPGRADE_APPROVED') {
      // Approval bits per compiled governor; the due slot stays u64::MAX until the threshold is met.
      if (parts[4].length !== 1) throw new Error(`Malformed ${tag} event.`);
      const dueSlot = number(parts[5]);
      return { kind: 'governance', status: 'approved', target: key(parts[1]), buffer: key(parts[2]), governor: key(parts[3]),
        approvals: parts[4][0], dueSlot: dueSlot === NOT_DUE ? null : dueSlot };
    }
    if (tag === 'CF_UPGRADE_CANCELLED') return { kind: 'governance', status: 'cancelled', target: key(parts[1]), buffer: key(parts[2]) };
    if (parts[1].length !== 1 || ![1, 3].includes(parts[1][0]) || parts[4].length !== 32) throw new Error(`Malformed ${tag} event.`);
    const action = parts[1][0] === 1 ? 'upgrade' : 'finalize';
    if (tag === 'CF_UPGRADE_EXECUTED') return { kind: 'governance', status: 'executed', action, target: key(parts[2]), buffer: key(parts[3]), bufferHash: parts[4].toString('hex') };
    const dueSlot = number(parts[5]);
    return { kind: 'governance', status: 'proposed', action, target: key(parts[2]), buffer: key(parts[3]), bufferHash: parts[4].toString('hex'), dueSlot: dueSlot === NOT_DUE ? null : dueSlot };
  }
  const lengths = { CF_ATTEST_1: 4, CF_SWAP_2: 11, CF_MIGRATE_1: 5, CF_CREATOR_1: 5, CF_PROTOCOL_1: 5, CF_HOLDER_1: 6, CF_EPOCH_1: 4, CF_LAUNCH_1: 9, CF_QUOTE_DEPOSIT_1: 8, CF_QUOTE_WITHDRAW_1: 8 };
  if (!(tag in lengths)) {
    if (['CF_KEY_ROTATED_1', 'CF_RECOVERY_CONFIG_1', 'CF_RECOVERY_REQUEST_1', 'CF_RECOVERY_VETOED_1', 'CF_RECOVERY_FINALIZED_1', 'CF_RECOVERY_CLEARED_1'].includes(tag)) return null;
    throw new Error(`Unknown native event schema ${tag}.`);
  }
  if (parts.length !== lengths[tag]) throw new Error(`Malformed ${tag} event.`);
  const market = key(parts[1]);
  if (tag === 'CF_QUOTE_DEPOSIT_1' || tag === 'CF_QUOTE_WITHDRAW_1') return { kind: 'custody', direction: tag === 'CF_QUOTE_DEPOSIT_1' ? 'deposit' : 'withdraw', market,
    owner: key(parts[2]), profile: key(parts[3]), quoteMint: key(parts[4]), source: key(parts[5]), destination: key(parts[6]), amount: number(parts[7]) };
  if (tag === 'CF_SWAP_2') {
    if (parts[3].length !== 1 || ![4, 5, 6, 7].includes(parts[3][0])) throw new Error('Unknown swap operation.');
    return { kind: 'trade', market, owner: key(parts[2]), operation: parts[3][0], input: number(parts[4]), output: number(parts[5]), fee: number(parts[6]), nonce: number(parts[7]), allocation: { creator: number(parts[8]), holders: number(parts[9]), protocol: number(parts[10]) } };
  }
  if (tag === 'CF_MIGRATE_1') return { kind: 'graduation', market, base: number(parts[2]), quote: number(parts[3]), surplus: number(parts[4]) };
  if (tag === 'CF_ATTEST_1') {
    if (parts[3].length !== 4) throw new Error('Malformed creator attestation event.');
    return { kind: 'attest', market, owner: key(parts[2]), keyEpoch: parts[3].readUInt32LE(0) };
  }
  if (tag === 'CF_CREATOR_1') return { kind: 'creator-claim', market, owner: key(parts[2]), quote: number(parts[3]), base: number(parts[4]) };
  if (tag === 'CF_PROTOCOL_1') return { kind: 'protocol-claim', market, owner: key(parts[2]), quote: number(parts[3]), base: number(parts[4]) };
  if (tag === 'CF_HOLDER_1') return { kind: 'holder-claim', market, epoch: key(parts[2]), owner: key(parts[3]), quote: number(parts[4]), base: number(parts[5]) };
  if (tag === 'CF_LAUNCH_1') {
    if (parts[5].length !== 32 || parts[6].length < 1 || parts[6].length > 32 || parts[7].length < 2 || parts[7].length > 10 || parts[8].length < 1 || parts[8].length > 200) throw new Error('Malformed launch metadata.');
    const text = new TextDecoder('utf-8', { fatal: true });
    const name = text.decode(parts[6]), symbol = text.decode(parts[7]), uri = text.decode(parts[8]);
    if (name !== name.trim() || /\p{Cc}/u.test(name) || !/^[A-Z0-9]{2,10}$/.test(symbol) || !/^(https:\/\/|ipfs:\/\/|ar:\/\/)[\x21-\x7e]+$/.test(uri)) throw new Error('Unsupported launch metadata.');
    return { kind: 'launch', market, baseMint: key(parts[2]), quoteMint: key(parts[3]), creator: key(parts[4]),
      nonce: parts[5].toString('hex'), name, symbol, uri };
  }
  const args = parts[3];
  if (args.length !== 96) throw new Error('Invalid reward epoch payload.');
  return { kind: 'epoch', market, epoch: key(parts[2]), start: number(args.subarray(0, 8)), end: number(args.subarray(8, 16)), quote: number(args.subarray(16, 24)), base: number(args.subarray(24, 32)), root: args.subarray(32, 64).toString('hex'), sourceHash: args.subarray(64).toString('hex') };
}

/** Buffer per invocation: an event in a failed CPI is discarded even if its caller succeeds. */
export function nativeEvents(logs) {
  if (!Array.isArray(logs)) throw new Error('Full execution logs are required for native history.');
  const stack = [], result = [];
  for (let index = 0; index < logs.length; index++) {
    const line = logs[index];
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]+) invoke \[(\d+)\]$/.exec(line);
    const finish = /^Program ([1-9A-HJ-NP-Za-km-z]+) (success|failed:.*)$/.exec(line);
    if (invoke) {
      if (Number(invoke[2]) !== stack.length + 1) throw new Error('Program invocation stack is incomplete.');
      stack.push({ program: invoke[1], events: [] });
    } else if (finish) {
      const frame = stack.pop();
      if (!frame || frame.program !== finish[1]) throw new Error('Program invocation stack conflicts with logs.');
      if (finish[2] === 'success') (stack.at(-1)?.events ?? result).push(...frame.events);
    } else if (line.startsWith('Program data: ') && stack.at(-1)?.program === VAULT_PROGRAM) {
      const event = decode(fields(line));
      if (event) stack.at(-1).events.push({ ...event, logIndex: index });
    }
  }
  if (stack.length) throw new Error('Truncated program execution logs.');
  return result;
}

export function transactionKeys(transaction) {
  const keys = transaction.transaction?.message?.accountKeys;
  if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string')) throw new Error('Indexer requires raw JSON account keys.');
  return [...keys, ...(transaction.meta?.loadedAddresses?.writable ?? []), ...(transaction.meta?.loadedAddresses?.readonly ?? [])];
}
export function nativeInstructions(transaction, keys) {
  const outer = transaction.transaction.message.instructions;
  if (!Array.isArray(outer)) throw new Error('Missing raw transaction instructions.');
  return outer.filter(ix => keys[ix.programIdIndex] === VAULT_PROGRAM).map(ix => {
    const data = Buffer.from(getBase58Encoder().encode(ix.data));
    return { tag: data.subarray(0, 8).toString('utf8'), data: data.subarray(8), accounts: ix.accounts.map(i => keys[i]) };
  });
}
