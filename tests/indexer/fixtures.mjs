import { createPrivateKey, createPublicKey } from 'node:crypto';
import { getAddressDecoder, getBase58Decoder } from '@solana/kit';
import { SUPPLY, initialCurve, swap } from '../../packages/protocol/curve.ts';
import { deriveNativeMarketAccounts, VAULT_PROGRAM, HOOK_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from '../../packages/solana/native-market.ts';
import { publicKey } from '../../packages/solana/native-wire.ts';
import { digest } from '../../packages/indexer/source.mjs';

export const key = seed => {
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8' });
  return getAddressDecoder().decode(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32));
};
export const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
export const encodedEvent = (name, ...fields) => 'Program data: ' + [Buffer.from(name), ...fields.map(f => typeof f === 'string' ? Buffer.from(publicKey(f)) : Buffer.from(f))].map(b => b.toString('base64')).join(' ');
export const signature = n => '3'.repeat(82) + String(n).split('').map(d => 'ABCDEFGHJK'[Number(d)]).join('').padStart(4, 'A');
export const instruction = (programIdIndex, accounts, tag) => ({ programIdIndex, accounts, data: getBase58Decoder().decode(Buffer.from(tag)) });
export const logs = (events = [], program = VAULT_PROGRAM) => [`Program ${program} invoke [1]`, ...events, `Program ${program} success`];
export function transaction({ id, keys, instructions = [], events = [], pre = [], post = [], error = null, logMessages }) {
  const rows = values => values.map(t => ({ accountIndex: keys.indexOf(t.account), mint: t.mint, owner: t.authority, programId: t.program,
    uiTokenAmount: { amount: String(t.balance), decimals: 6, uiAmount: null, uiAmountString: '0' } }));
  return { version: 0, transaction: { signatures: [signature(id)], message: { accountKeys: keys, header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 }, recentBlockhash: key(91), instructions } },
    meta: { err: error, fee: 5000, preBalances: keys.map(() => 0), postBalances: keys.map(() => 0), preTokenBalances: rows(pre), postTokenBalances: rows(post), innerInstructions: [], loadedAddresses: { writable: [], readonly: [] }, logMessages: logMessages ?? logs(events) } };
}
export const block = (slot, parentSlot, previousBlockhash, transactions = []) => ({ blockhash: key(slot % 250), previousBlockhash, parentSlot, blockHeight: slot, blockTime: 1_800_000_000 + slot, transactions });
export function configuration(endpoint = 'http://127.0.0.1:8899/') {
  const code = Buffer.from('pinned fixture executable');
  return { version: 1, enabled: true, deployment: { endpoint, genesis: key(90), transactionVersions: [0], programs: [VAULT_PROGRAM, HOOK_PROGRAM].map(address => ({ address, loader: 'BPFLoader2111111111111111111111111111111111', dataSha256: digest(code) })) }, anchor: { slot: 0, blockhash: key(0) }, markets: [], code };
}
export async function fixture() {
  const creator = key(11), owner = key(12), baseMint = key(13), quoteMint = key(14);
  const a = await deriveNativeMarketAccounts(owner, baseMint, quoteMint);
  const rows = new Map();
  const base = (account, authority, balance) => ({ account, mint: baseMint, authority, balance, program: TOKEN_2022_PROGRAM });
  const quote = (account, authority, balance) => ({ account, mint: quoteMint, authority, balance, program: TOKEN_PROGRAM });
  rows.set(a.baseVault, base(a.baseVault, a.market, SUPPLY)); rows.set(a.quoteVault, quote(a.quoteVault, a.market, 0n));
  const launchKeys = [creator, a.market, baseMint, quoteMint, a.baseVault, a.quoteVault, TOKEN_2022_PROGRAM, VAULT_PROGRAM];
  const launch = transaction({ id: 1, keys: launchKeys, instructions: [instruction(7, [0, 1, 2, 3, 4, 5, 6], 'CFMKINI3')], pre: [...rows.values()], post: [...rows.values()] });
  const enroll = transaction({ id: 2, keys: [owner, a.profile, VAULT_PROGRAM], instructions: [instruction(2, [0, 1], 'CFENR002')] });
  rows.set(a.baseUser, base(a.baseUser, a.profile, 0n)); rows.set(a.quoteUser, quote(a.quoteUser, a.profile, 1_000_000_000n));
  const fill = swap(initialCurve(), 'buy', 100_000_000n);
  const pre = structuredClone([...rows.values()]);
  rows.get(a.baseVault).balance -= fill.output; rows.get(a.baseUser).balance += fill.output;
  rows.get(a.quoteVault).balance += fill.input; rows.get(a.quoteUser).balance -= fill.input;
  const tradeEvent = encodedEvent('CF_SWAP_2', a.market, owner, Uint8Array.of(4), u64(fill.input), u64(fill.output), u64(fill.fee), u64(0), u64(fill.feeAllocation.creator), u64(fill.feeAllocation.holders), u64(fill.feeAllocation.protocol));
  const trade = transaction({ id: 3, keys: [VAULT_PROGRAM, ...rows.keys()], events: [tradeEvent], pre, post: [...rows.values()] });
  const config = configuration(); delete config.code;
  return { config, creator, owner, a, rows, base, quote, fill, tradeEvent, launch, enroll, trade,
    blocks: [{ slot: 1, block: block(1, 0, key(0), [launch]) }, { slot: 2, block: block(2, 1, key(1), [enroll]) }, { slot: 3, block: block(3, 2, key(2), [trade]) }] };
}
