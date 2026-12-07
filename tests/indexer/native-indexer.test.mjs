import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { getProgramDerivedAddress } from '@solana/kit';
import { VAULT_PROGRAM, HOOK_PROGRAM } from '../../packages/solana/native-market.ts';
import { associatedToken, deriveNativeMarketAccounts, TOKEN_PROGRAM } from '../../packages/solana/native-market.ts';
import { SUPPLY } from '../../packages/protocol/curve.ts';
import { publicKey, utf8 } from '../../packages/solana/native-wire.ts';
import { nativeEvents } from '../../packages/indexer/events.mjs';
import { openIndexerStore, createIngester } from '../../packages/indexer/store.mjs';
import { createFinalizedRpc } from '../../packages/indexer/source.mjs';
import { createNativeApi } from '../../packages/indexer/api.mjs';
import { holdingsView } from '../../packages/indexer/projector.mjs';
import { buildRewardProposal, publishedProof } from '../../packages/indexer/rewards.mjs';
import { deriveRewardEpoch } from '../../packages/solana/native-rewards.ts';
import { fixture, key, block, transaction, encodedEvent, u64, configuration } from './fixtures.mjs';

async function setup(t) {
  const f = await fixture(), root = await mkdtemp(join(tmpdir(), 'counterflow-indexer-'));
  let store = await openIndexerStore(root, f.config);
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  return { ...f, root, get store() { return store; }, async reopen() { await store.close(); store = await openIndexerStore(root, f.config); return store; } };
}
test('raw finalized blocks persist, replay, deduplicate and project actual settlement only', async t => {
  const f = await setup(t);
  await f.store.commit(f.blocks);
  assert.equal(f.store.state.trades.length, 1);
  assert.equal(f.store.state.trades[0].quoteAmount, f.fill.input);
  assert.equal(f.store.state.markets[f.a.market].state.fees, f.fill.fee);
  assert.equal(holdingsView(f.store.state, { owner: f.owner })[0].balance, String(f.fill.output));
  assert.equal(await f.store.commit(f.blocks), false);
  const archiveHash = f.store.digest;
  await f.reopen();
  assert.equal(f.store.digest, archiveHash); assert.equal(f.store.state.trades.length, 1);
  const failed = structuredClone(f.trade); failed.transaction.signatures[0] = '5'.repeat(86); failed.meta.err = { InstructionError: [0, 'Custom'] };
  await f.store.commit([{ slot: 4, block: block(4, 3, key(3), [failed]) }]);
  assert.equal(f.store.state.trades.length, 1); assert.equal(f.store.state.failedTransactions, 1);
});
test('nested CPI events are accepted only from successful native invocation scopes', async () => {
  const f = await fixture(), outer = key(31);
  assert.equal(nativeEvents([`Program ${outer} invoke [1]`, f.tradeEvent, `Program ${outer} success`]).length, 0);
  assert.equal(nativeEvents([`Program ${outer} invoke [1]`, `Program ${VAULT_PROGRAM} invoke [2]`, f.tradeEvent, `Program ${VAULT_PROGRAM} failed: custom program error`, `Program ${outer} success`]).length, 0);
  assert.equal(nativeEvents([`Program ${outer} invoke [1]`, `Program ${VAULT_PROGRAM} invoke [2]`, f.tradeEvent, `Program ${VAULT_PROGRAM} success`, `Program ${outer} success`]).length, 1);
  assert.throws(() => nativeEvents([`Program ${VAULT_PROGRAM} invoke [1]`, f.tradeEvent]), /Truncated/);
  assert.throws(() => nativeEvents([`Program ${VAULT_PROGRAM} invoke [1]`, encodedEvent('CF_NEW_UNREVIEWED_SCHEMA'), `Program ${VAULT_PROGRAM} success`]), /Unknown native/);
});
test('permissionless launch discovery verifies mint PDA, metadata and custody-only events never become trades', async t => {
  const f = await setup(t), nonce = Buffer.alloc(32, 9);
  const [baseMint] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-launch-mint'), publicKey(f.creator), nonce] });
  const a = await deriveNativeMarketAccounts(f.owner, baseMint, f.a.quoteMint);
  const launchEvent = encodedEvent('CF_LAUNCH_1', a.market, baseMint, a.quoteMint, f.creator, nonce, Buffer.from('Native launch'), Buffer.from('NATIVE'), Buffer.from('ipfs://verified-content'));
  const base = { ...f.base(a.baseVault, a.market, SUPPLY), mint: baseMint };
  const launch = transaction({ id: 90, keys: [VAULT_PROGRAM, a.baseVault], events: [launchEvent], post: [base] });
  await f.store.commit([{ slot: 1, block: block(1, 0, key(0), [launch]) }]);
  assert.equal(f.store.state.markets[a.market].symbol, 'NATIVE');
  assert.equal(f.store.state.markets[a.market].metadataSource, 'creator-on-chain');
  const walletQuote = await associatedToken(f.owner, a.quoteMint, TOKEN_PROGRAM);
  const funding = transaction({ id: 91, keys: [VAULT_PROGRAM], events: [encodedEvent('CF_QUOTE_DEPOSIT_1', a.market, f.owner, a.profile, a.quoteMint, walletQuote, a.quoteUser, u64(100))] });
  await f.store.commit([{ slot: 2, block: block(2, 1, key(1), [funding]) }]);
  assert.equal(f.store.state.trades.length, 0); assert.equal(f.store.state.custodyTransfers.length, 1);
});
test('creator payout history reconciles fees without increasing economic volume', async t => {
  const f = await setup(t); await f.store.commit(f.blocks);
  const paid = f.fill.feeAllocation.creator;
  const before = structuredClone([...f.rows.values()]); f.rows.get(f.a.quoteVault).balance -= paid;
  const claim = transaction({ id: 50, keys: [VAULT_PROGRAM, ...f.rows.keys()], pre: before, post: [...f.rows.values()], events: [encodedEvent('CF_CREATOR_1', f.a.market, f.creator, u64(paid), u64(0))] });
  await f.store.commit([{ slot: 4, block: block(4, 3, key(3), [claim]) }]);
  assert.equal(f.store.state.claims[0].quote, paid); assert.equal(f.store.state.trades.length, 1);
  assert.equal(f.store.state.markets[f.a.market].creatorPaid.quote, paid);
});
test('missing parents and changed finalized blocks persist a fail-closed conflict', async t => {
  const f = await setup(t); await f.store.commit([f.blocks[0]]);
  await assert.rejects(f.store.commit([f.blocks[2]]), /omitted parent/);
  assert.equal(f.store.state.lastSlot, 1); assert.ok(f.store.blocked);
  await f.reopen(); assert.ok(f.store.blocked);
  await assert.rejects(f.store.commit([f.blocks[1]]), /blocked/);
});
test('archive corruption is rejected on restart without trusting a derived snapshot', async t => {
  const f = await fixture(), root = await mkdtemp(join(tmpdir(), 'counterflow-corrupt-'));
  const store = await openIndexerStore(root, f.config); await store.commit(f.blocks); await store.close();
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, '0000000000000001-0000000000000003.json');
  const saved = JSON.parse(await readFile(path)); saved.blocks[2].block.blockhash = key(70); await writeFile(path, JSON.stringify(saved));
  await assert.rejects(openIndexerStore(root, f.config), /Archive digest/);
});
test('multiple accounts, ownership changes and burns feed reconciled time-weighted unsigned rewards', async t => {
  const f = await setup(t); await f.store.commit(f.blocks);
  const second = key(40), receiver = key(41), receiverAccount = key(42), transferred = f.fill.output / 3n;
  const transferPre = structuredClone([...f.rows.values()]);
  f.rows.get(f.a.baseUser).balance -= transferred;
  f.rows.set(second, f.base(second, f.a.profile, transferred));
  const transfer = transaction({ id: 4, keys: [...f.rows.keys()], pre: transferPre, post: [...f.rows.values()], logMessages: [] });
  await f.store.commit([{ slot: 4, block: block(4, 3, key(3), [transfer]) }]);
  const aggregate = holdingsView(f.store.state, { owner: f.owner });
  assert.equal(aggregate.length, 1); assert.equal(aggregate[0].accounts.length, 2); assert.equal(aggregate[0].balance, String(f.fill.output));
  const before = structuredClone([...f.rows.values()]); f.rows.get(second).authority = receiver;
  f.rows.get(second).balance -= 10n;
  const changed = transaction({ id: 5, keys: [...f.rows.keys()], pre: before, post: [...f.rows.values()], logMessages: [] });
  await f.store.commit([{ slot: 5, block: block(5, 4, key(4), [changed]) }, { slot: 160, block: block(160, 5, key(5)) }]);
  assert.equal(f.store.state.markets[f.a.market].supply, 1_000_000_000_000_000n - 10n);
  const { proposal } = await buildRewardProposal(f.store, f.a.market, 160);
  assert.equal(proposal.status, 'unsigned-proposal'); assert.equal(proposal.claims.length, 2);
  assert.ok(proposal.claims.some(c => c.owner === f.owner)); assert.ok(proposal.claims.some(c => c.owner === receiver));
  assert.equal(Buffer.from(proposal.publication.termsBase64, 'base64').length, 96); assert.equal(proposal.claims.some(c => c.owner === f.creator), false);
  const epoch = await deriveRewardEpoch(f.a.market, 160n);
  const payload = Buffer.concat([u64(1), u64(160), u64(proposal.quote), u64(proposal.base), Buffer.from(proposal.root, 'hex'), Buffer.from(proposal.sourceHash, 'hex')]);
  const publish = transaction({ id: 6, keys: [VAULT_PROGRAM], events: [encodedEvent('CF_EPOCH_1', f.a.market, epoch, payload)] });
  await f.store.commit([{ slot: 200, block: block(200, 160, key(160), [publish]) }]);
  assert.equal((await publishedProof(f.store, f.a.market, 160)).root, proposal.root);
  const allocation = proposal.claims.find(c => c.owner === f.owner);
  const quoteBefore = structuredClone([...f.rows.values()]);
  f.rows.get(f.a.quoteVault).balance -= BigInt(allocation.quote); f.rows.get(f.a.quoteUser).balance += BigInt(allocation.quote);
  const claimEvent = encodedEvent('CF_HOLDER_1', f.a.market, epoch, f.owner, u64(allocation.quote), u64(allocation.base));
  const claim = transaction({ id: 7, keys: [VAULT_PROGRAM, ...f.rows.keys()], pre: quoteBefore, post: [...f.rows.values()], events: [claimEvent] });
  await f.store.commit([{ slot: 201, block: block(201, 200, key(200), [claim]) }]);
  assert.equal(f.store.state.claims.length, 1); assert.equal(f.store.state.trades.length, 1);
  const duplicate = transaction({ id: 8, keys: [VAULT_PROGRAM], events: [claimEvent] });
  await assert.rejects(f.store.commit([{ slot: 202, block: block(202, 201, key(201), [duplicate]) }]), /Duplicate/);
});
test('real loopback JSON-RPC verifies genesis/code, follows finalized ranges, and detects fork conflicts', async t => {
  const f = await fixture(); let changed = false, wrongGenesis = false;
  const responses = new Map([[0, block(0, 0, key(0))], ...f.blocks.map(e => [e.slot, e.block])]);
  const calls = [];
  const rpcServer = createServer(async (request, response) => {
    let body = ''; for await (const data of request) body += data;
    const { id, method, params } = JSON.parse(body); calls.push({ method, params });
    let result;
    if (method === 'getGenesisHash') result = wrongGenesis ? key(89) : f.config.deployment.genesis;
    if (method === 'getAccountInfo') result = { context: { slot: 3 }, value: { owner: f.config.deployment.programs[0].loader, executable: true, data: [configuration().code.toString('base64'), 'base64'] } };
    if (method === 'getSlot') result = 3;
    if (method === 'getBlocks') result = [1, 2, 3].filter(slot => slot >= params[0] && slot <= params[1]);
    if (method === 'getBlock') result = changed && params[0] === 3 ? { ...responses.get(3), blockhash: key(80) } : responses.get(params[0]);
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
  f.config.deployment.endpoint = `http://127.0.0.1:${rpcServer.address().port}/`;
  const root = await mkdtemp(join(tmpdir(), 'counterflow-rpc-')), store = await openIndexerStore(root, f.config);
  t.after(async () => { await store.close(); await new Promise(resolve => rpcServer.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const rpc = createFinalizedRpc(f.config), ingest = createIngester(store, rpc);
  wrongGenesis = true; await assert.rejects(rpc.verify(), /genesis/); wrongGenesis = false;
  await ingest.tick(); assert.equal(store.state.trades.length, 1);
  assert.ok(calls.filter(c => ['getBlock', 'getAccountInfo'].includes(c.method)).every(c => c.params[1].commitment === 'finalized'));
  changed = true; await assert.rejects(ingest.tick(), /conflicts/); assert.ok(store.blocked);
});
test('API is read-only, disabled by default, and returns provenance and finalized market data', async t => {
  const disabled = createNativeApi(); await new Promise(resolve => disabled.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => disabled.close(resolve)));
  const disabledUrl = `http://127.0.0.1:${disabled.address().port}/api/native/v1/markets`;
  const empty = await (await fetch(disabledUrl)).json(); assert.equal(empty.freshness, 'disabled'); assert.deepEqual(empty.data, []);
  assert.equal((await fetch(disabledUrl, { method: 'POST' })).status, 405);
  const f = await setup(t); await f.store.commit(f.blocks);
  const api = createNativeApi({ store: f.store, ingester: { status: { tip: 3, lastVerifiedAt: new Date().toISOString(), error: null } } });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => api.close(resolve)));
  const origin = `http://127.0.0.1:${api.address().port}/api/native/v1`;
  const markets = await (await fetch(origin + '/markets')).json();
  assert.equal(markets.complete, true); assert.equal(markets.commitment, 'finalized'); assert.equal(markets.data[0].tradeCount, 1);
  const candles = await (await fetch(`${origin}/markets/${f.a.market}/candles`)).json();
  assert.equal(candles.data[0].volumeQuote, String(f.fill.input)); assert.equal(candles.data[0].tradeCount, 1);
  const creator = await (await fetch(`${origin}/creators/${f.creator}`)).json(); assert.equal(creator.data.markets.length, 1);
});

test('market search and watchlists filter before pagination, and candles start at the latest bucket', async t => {
  const f = await setup(t); await f.store.commit(f.blocks);
  const extra = key(94);
  f.store.state.markets[extra] = { ...structuredClone(f.store.state.markets[f.a.market]), market: extra, symbol: 'SECOND', createdSlot: 4n };
  const original = f.store.state.trades[0];
  f.store.state.trades.push({ ...structuredClone(original), id: 'later-test-trade', timestamp: new Date(Date.parse(original.timestamp) + 3_600_000).toISOString() });
  const api = createNativeApi({ store: f.store, ingester: { status: { tip: 3, lastVerifiedAt: new Date().toISOString(), error: null } } });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => api.close(resolve)));
  const origin = `http://127.0.0.1:${api.address().port}/api/native/v1`;
  const request = path => fetch(origin + path).then(response => response.json());
  const first = await request('/markets?limit=1');
  assert.equal(first.data[0].market, extra); assert.equal(first.nextCursor, '1');
  const second = await request('/markets?limit=1&cursor=1'); assert.equal(second.data[0].market, f.a.market);
  const searched = await request('/markets?limit=1&q=' + f.a.market); assert.equal(searched.data[0].market, f.a.market); assert.equal(searched.nextCursor, null);
  const watched = await request('/markets?limit=1&watch=' + f.a.market); assert.equal(watched.data[0].market, f.a.market);
  assert.deepEqual((await request('/markets?watch=')).data, []);
  const newest = await request(`/markets/${f.a.market}/candles?limit=1`);
  const older = await request(`/markets/${f.a.market}/candles?limit=1&cursor=1`);
  assert.ok(newest.data[0].time > older.data[0].time); assert.equal(newest.nextCursor, '1');
});


test('second and minute candles preserve trades and aggregate on UTC boundaries', async t => {
  const f = await setup(t); await f.store.commit(f.blocks);
  const original = f.store.state.trades[0];
  const start = Date.UTC(2026, 0, 1);
  f.store.state.trades = [0, 4000, 5000, 14000, 15000, 59000, 60000].map((offset, index) => ({ ...structuredClone(original), id: 'interval-' + index, timestamp: new Date(start + offset).toISOString() }));
  const api = createNativeApi({ store: f.store, ingester: { status: { tip: 3, lastVerifiedAt: new Date().toISOString(), error: null } } });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  const origin = `http://127.0.0.1:${api.address().port}/api/native/v1/markets/${f.a.market}/candles`;
  for (const [interval, count] of [[1, 7], [5, 6], [15, 4], [60, 2], [300, 1]]) {
    const response = await fetch(origin + '?interval=' + interval);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.length, count);
    assert.equal(data.reduce((sum, row) => sum + row.tradeCount, 0), 7);
    assert.equal(data.reduce((sum, row) => sum + BigInt(row.volumeQuote), 0n), original.quoteAmount * 7n);
    assert.ok(data.every(row => row.time % interval === 0));
  }
});

test('creator attestations and governance events are decoded strictly', async () => {
  const { encodedEvent } = await import('./fixtures.mjs');
  const { HOOK_PROGRAM } = await import('../../packages/solana/native-market.ts');
  const wrap = line => nativeEvents([`Program ${VAULT_PROGRAM} invoke [1]`, line, `Program ${VAULT_PROGRAM} success`]);
  const market = '5oEzAP4izB65uRm2yDAEf9oALGwHpWkDfyKb8zBY3euC', creator = '5sAHJgXjaUPK3X1YQWV9x2ZvaS9VVaS3ENzFCNE8nzDu';
  const epoch = Buffer.alloc(4); epoch.writeUInt32LE(2);
  const [attest] = wrap(encodedEvent('CF_ATTEST_1', market, creator, epoch));
  assert.deepEqual({ kind: attest.kind, market: attest.market, owner: attest.owner, keyEpoch: attest.keyEpoch }, { kind: 'attest', market, owner: creator, keyEpoch: 2 });
  assert.throws(() => wrap(encodedEvent('CF_ATTEST_1', market, creator, Buffer.alloc(3))), /Malformed/);
  const hash = Buffer.alloc(32, 7), due = Buffer.alloc(8); due.writeBigUInt64LE(500n);
  const [proposed] = wrap(encodedEvent('CF_UPGRADE_PROPOSED', Buffer.of(1), HOOK_PROGRAM, creator, hash, due));
  assert.equal(proposed.status, 'proposed'); assert.equal(proposed.action, 'upgrade'); assert.equal(proposed.dueSlot, 500n);
  const [executed] = wrap(encodedEvent('CF_UPGRADE_EXECUTED', Buffer.of(3), HOOK_PROGRAM, HOOK_PROGRAM, Buffer.alloc(32)));
  assert.equal(executed.action, 'finalize');
  assert.throws(() => wrap(encodedEvent('CF_UPGRADE_PROPOSED', Buffer.of(2), HOOK_PROGRAM, creator, hash, due)), /Malformed/);
  // Multisig: a proposal below the threshold has no due slot until an approval meets it.
  const notDue = Buffer.alloc(8); notDue.writeBigUInt64LE(2n ** 64n - 1n);
  const [waiting] = wrap(encodedEvent('CF_UPGRADE_PROPOSED', Buffer.of(1), HOOK_PROGRAM, creator, hash, notDue));
  assert.equal(waiting.dueSlot, null);
  const [approved] = wrap(encodedEvent('CF_UPGRADE_APPROVED', HOOK_PROGRAM, creator, market, Buffer.of(0b11), due));
  assert.deepEqual({ status: approved.status, governor: approved.governor, approvals: approved.approvals, dueSlot: approved.dueSlot },
    { status: 'approved', governor: market, approvals: 3, dueSlot: 500n });
  assert.throws(() => wrap(encodedEvent('CF_UPGRADE_APPROVED', HOOK_PROGRAM, creator, market, Buffer.of(1, 1), due)), /Malformed/);
});

test('sparse ingestion skips blocks without Counterflow activity but still refuses forks and reordering', async t => {
  const f = await fixture(), root = await mkdtemp(join(tmpdir(), 'counterflow-indexer-sparse-'));
  const config = { ...f.config, ingestion: { ...f.config.ingestion, mode: 'sparse' } };
  let store = await openIndexerStore(root, config);
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  await store.commit([f.blocks[0]]);
  // The block in between holds nothing for Counterflow, so a sparse source never fetches it.
  await store.commit([f.blocks[2]]);
  assert.equal(store.state.lastSlot, f.blocks[2].slot); assert.ok(!store.blocked);
  // Replaying from disk applies the same rule.
  await store.close(); store = await openIndexerStore(root, config);
  assert.equal(store.state.lastSlot, f.blocks[2].slot);
  // A block that does not move forward, or claims an older parent, is still a conflict.
  await assert.rejects(store.commit([f.blocks[1]]), /fork|out-of-order|omitted parent|Conflicting/);
});
