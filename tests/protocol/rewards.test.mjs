import test from 'node:test';
import assert from 'node:assert/strict';
import { getAddressDecoder, getAddressEncoder, getTransactionEncoder } from '@solana/kit';
import { compileRewardEpoch } from '../../packages/protocol/reward-epoch.ts';
import { claimCreatorRewards, claimHolderRewards, decodeNativeRewards, decodeRewardEpoch, deriveRewardEpoch, verifyHolderProof, REWARD_PUBLISHER } from '../../packages/solana/native-rewards.ts';
import { deriveNativeMarketAccounts, VAULT_PROGRAM } from '../../packages/solana/native-market.ts';
import { compileNativeTransaction } from '../../packages/solana/native-transaction.ts';
const key = n => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const market = key(9), creator = key(10), alice = key(11), bob = key(12);
const source = { commitment: 'finalized', complete: true, archiveHash: new Uint8Array(32).fill(1) };
function input() { return { market, creator, start: 0n, end: 200n, supply: 1000n, source,
  quoteBudget: 600n, baseBudget: 60n,
  holdings: [{ account: key(1), authority: alice, owner: alice, balance: 500n, custody: 'wallet' },
    { account: key(2), authority: bob, owner: bob, balance: 0n, custody: 'wallet' },
    { account: key(3), authority: creator, owner: creator, balance: 500n, custody: 'wallet' }],
  closingSupply: 1000n, closing: [{ account: key(1), authority: alice, owner: alice, balance: 0n, custody: 'wallet' }, { account: key(2), authority: bob, owner: bob, balance: 500n, custody: 'wallet' }, { account: key(3), authority: creator, owner: creator, balance: 500n, custody: 'wallet' }],
  journal: [{ kind: 'transfer', slot: 100n, index: 0, signature: 'fixture-transfer', source: key(1), destination: key(2), amount: 500n }] }; }

test('time-weighted epochs share actual allocated budgets and bind every proof field', async () => {
  const result = await compileRewardEpoch(input());
  assert.equal(result.totalWeight, 100_000n);
  assert.deepEqual(result.leaves.map(l => [l.owner, l.quote, l.base]), [[alice, 300n, 30n], [bob, 300n, 30n]]);
  assert.equal(result.quote, 600n); assert.equal(result.base, 60n);
  for (const l of result.leaves) {
    assert.ok(await verifyHolderProof(market, 200n, l.owner, l.quote, l.base, l.proof, result.root));
    for (const changed of [[key(55), 200n, l.owner, l.quote], [market, 201n, l.owner, l.quote], [market, 200n, creator, l.quote], [market, 200n, l.owner, l.quote + 1n]])
      assert.equal(await verifyHolderProof(...changed, l.base, l.proof, result.root), false);
  }
  const quick = input(); quick.journal[0].slot = 199n;
  const shortHold = await compileRewardEpoch(quick);
  assert.equal(shortHold.leaves.find(l => l.owner === bob).quote, 3n);
});
test('multiple accounts and protected-profile ownership cannot multiply eligibility', async () => {
  const original = input(); original.journal = []; original.closing = structuredClone(original.holdings);
  const split = input(); split.journal = []; split.holdings[0].balance = 250n;
  const a = await deriveNativeMarketAccounts(alice, key(44), key(45));
  split.holdings.push({ account: key(4), authority: a.profile, owner: alice, balance: 250n, custody: 'protected-profile' });
  split.closing = structuredClone(split.holdings);
  const before = await compileRewardEpoch(original), after = await compileRewardEpoch(split);
  assert.deepEqual(before.root, after.root);
  split.holdings[3].owner = bob;
  await assert.rejects(compileRewardEpoch(split), /canonical owner/);
});
test('distribution compiler rejects incomplete, nonfinal, contradictory and replayed sources', async () => {
  for (const mutate of [x => x.source = { ...source, complete: false }, x => x.source = { ...source, commitment: 'confirmed' },
    x => x.holdings[0].balance++, x => x.holdings.push(x.holdings[0]), x => x.journal.push(x.journal[0]),
    x => x.journal[0].amount = 501n, x => x.journal[0].destination = key(88), x => x.journal[0].slot = 200n]) {
    const x = input(); mutate(x); await assert.rejects(compileRewardEpoch(x));
  }
});
test('rounding dust is never assigned beyond either fee budget and odd proofs remain valid', async () => {
  const x = input(); x.holdings = Array.from({length: 7}, (_, i) => ({ account: key(100 + i), owner: key(120 + i), authority: key(120 + i), balance: 1n, custody: 'wallet' }));
  x.supply = 7n; x.closingSupply = 7n; x.closing = structuredClone(x.holdings); x.journal = []; x.quoteBudget = 10n; x.baseBudget = 8n;
  const result = await compileRewardEpoch(x);
  assert.equal(result.quote + result.dust.quote, 10n); assert.equal(result.base + result.dust.base, 8n);
  for (const l of result.leaves) assert.ok(await verifyHolderProof(x.market, x.end, l.owner, l.quote, l.base, l.proof, result.root));
  assert.equal(REWARD_PUBLISHER, '92CudvFbL7Tyw2RkWC7NU1ehdNBSjy8FEG1TsJaN8wgz');
});
test('native reward decoding rejects inconsistent counters and old market versions', async () => {
  const a = await deriveNativeMarketAccounts(alice, key(50), key(51));
  const data = new Uint8Array(304), view = new DataView(data.buffer), encode = getAddressEncoder();
  data.set(new TextEncoder().encode('CFMKT004'));
  for (const [i, k] of [a.baseMint,a.quoteMint,a.baseVault,a.quoteVault].entries()) data.set(encode.encode(k), 8 + 32*i);
  data.set(encode.encode(alice), 200); view.setBigUint64(176, 1500n, true); view.setBigUint64(232, 100n, true);
  const account = { address: a.market, programAddress: VAULT_PROGRAM, data };
  assert.equal(decodeNativeRewards(a, account).creatorClaimable.quote, 200n);
  view.setBigUint64(264, 601n, true); assert.throws(() => decodeNativeRewards(a, account), /exceed/);
  view.setBigUint64(264, 0n, true); data.set(new TextEncoder().encode('CFMKT002')); assert.throws(() => decodeNativeRewards(a, account), /does not match/);
  const creator = claimCreatorRewards(a, {quote: 100n, base: 0n}); assert.equal(new TextDecoder().decode(creator.data.slice(0,8)), 'CFCREAT1');
  const claim = await claimHolderRewards(a, 200n, 300n, 30n, []); assert.equal(claim.accounts.length, 20);
  const epoch = await deriveRewardEpoch(a.market, 200n);
  assert.throws(() => decodeRewardEpoch(a.market, epoch, 200n, { ...account, address: epoch, data: new Uint8Array(152) }), /does not match/);
});

test('real claim builders fit ordinary wallet envelopes and reject oversized proofs', async () => {
  const a = await deriveNativeMarketAccounts(alice, key(50), key(51));
  const lifetime = {blockhash:key(25),lastValidBlockHeight:150n};
  const creator = claimCreatorRewards(a, {quote:0n,base:0n});
  assert.ok(getTransactionEncoder().encode(compileNativeTransaction(alice, [creator], lifetime, 'legacy')).length <= 1232);
  const small = await claimHolderRewards(a, 200n, 300n, 30n, Array.from({length:8}, () => new Uint8Array(32).fill(5)));
  assert.ok(getTransactionEncoder().encode(compileNativeTransaction(alice, [small], lifetime, 0)).length <= 1232);
  const large = await claimHolderRewards(a, 200n, 300n, 30n, Array.from({length:20}, () => new Uint8Array(32).fill(5)));
  assert.throws(() => compileNativeTransaction(alice, [large], lifetime, 0), /1,232-byte/);
});

 test('burns and ownership changes checkpoint the prior owner and reconcile closing supply', async () => {
  const x = input(); x.end = 150n; x.supply = 200n; x.closingSupply = 150n;
  x.holdings = [{account:key(1), owner:alice, authority:alice, balance:100n, custody:'wallet'}, {account:key(2), owner:bob, authority:bob, balance:100n, custody:'wallet'}];
  x.journal = [{kind:'authority', slot:75n, index:0, signature:'authority-event', account:key(1), owner:bob, authority:bob, custody:'wallet'}, {kind:'burn', slot:100n, index:0, signature:'burn-event', account:key(2), amount:50n}];
  x.closing = [{...x.holdings[0], owner:bob, authority:bob}, {...x.holdings[1], balance:50n}];
  const result = await compileRewardEpoch(x);
  assert.equal(result.leaves.find(l => l.owner === alice).weight, 7500n);
  assert.equal(result.leaves.find(l => l.owner === bob).weight, 20000n);
  x.journal = []; await assert.rejects(compileRewardEpoch(x), /reconcile/);
});
