// Finalized indexing of the connected rehearsal (checklist items 4 and 12). Runs after
// native-flow.test.mjs against the same validator; reads its evidence file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getAddressDecoder } from '@solana/kit';
import { createFinalizedRpc, validateConfiguration } from '../../packages/indexer/source.mjs';
import { openIndexerStore, createIngester } from '../../packages/indexer/store.mjs';
import { createNativeApi } from '../../packages/indexer/api.mjs';
import { HOOK_PROGRAM, VAULT_PROGRAM } from '../../packages/solana/native-market.ts';
import { programDataPin } from '../../packages/solana/program-pin.ts';

const endpoint = process.env.COUNTERFLOW_RPC, evidencePath = process.env.COUNTERFLOW_EVIDENCE;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? `${v}n` : v);
async function raw(method, params) {
  const r = await (await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}

test('finalized indexer reproduces the connected flow and survives restart', { skip: !(endpoint && evidencePath) && 'connected run not configured', timeout: 15 * 60_000 }, async () => {
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  assert.ok(evidence.market, 'flow evidence must include the market');
  const programs = [];
  for (const program of [VAULT_PROGRAM, HOOK_PROGRAM]) {
    const info = (await raw('getAccountInfo', [program, { encoding: 'base64', commitment: 'finalized' }])).value;
    const bytes = Buffer.from(info.data[0], 'base64');
    const identity = { address: program, loader: info.owner, dataSha256: createHash('sha256').update(bytes).digest('hex') };
    if (info.owner === 'BPFLoaderUpgradeab1e11111111111111111111111') {
      const programData = getAddressDecoder().decode(bytes.subarray(4, 36));
      const code = (await raw('getAccountInfo', [programData, { encoding: 'base64', commitment: 'finalized' }])).value;
      identity.programData = { address: programData, ...await programDataPin(Buffer.from(code.data[0], 'base64')) };
    }
    programs.push(identity);
  }
  const anchorSlot = Number(evidence.anchorSlot);
  const anchor = await raw('getBlock', [anchorSlot, { encoding: 'json', transactionDetails: 'none', rewards: false, commitment: 'finalized', maxSupportedTransactionVersion: 1 }]);
  const config = validateConfiguration({ version: 1, enabled: true, markets: [],
    deployment: { endpoint, genesis: evidence.genesis, programs, transactionVersions: [1], v1RuntimeEvidence: 'connected CI rehearsal', rewardPublisher: evidence.publisher, protocolTreasury: evidence.treasury },
    anchor: { slot: anchorSlot, blockhash: anchor.blockhash } });
  const lastStageSlot = Math.max(...evidence.stages.map(s => s.slot));
  while (Number(await raw('getSlot', [{ commitment: 'finalized' }])) < lastStageSlot) await sleep(1000);

  const dir = mkdtempSync(join(tmpdir(), 'cf-indexer-'));
  async function catchUp() {
    const store = await openIndexerStore(dir, config);
    const ingester = createIngester(store, createFinalizedRpc(config));
    for (let i = 0; i < 2000 && store.state.lastSlot < lastStageSlot; i++) {
      await ingester.tick();
      assert.ok(!store.blocked, `archive blocked: ${ingester.status.error}`);
    }
    assert.ok(store.state.lastSlot >= lastStageSlot, 'indexer reached the last flow slot');
    return { store, ingester };
  }
  const first = await catchUp();
  const server = createNativeApi({ store: first.store, ingester: first.ingester });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  let trades;
  try {
  const api = async path => (await fetch(`http://127.0.0.1:${server.address().port}/api/native/v1/${path}`)).json();
  const marketResponse = await api(`markets/${evidence.market}`);
  const market = marketResponse.data;
  assert.ok(market, `market missing from API: ${JSON.stringify(marketResponse).slice(0, 600)}`);
  assert.equal(market.market, evidence.market);
  assert.equal(market.baseMint, evidence.baseMint);
  const settled = evidence.stages.filter(s => /curve buy|curve sell|AMM buy|AMM sell|creator curve buy|threshold-crossing/.test(s.name));
  for (const signature of evidence.extraTrades ?? []) settled.push({ name: 'race winner', signature });
  trades = (await api(`markets/${evidence.market}/trades?limit=200`)).data;
  assert.equal(trades.length, settled.length, `every settled order is indexed exactly once: ${JSON.stringify(trades.map(t => t.signature))} vs ${JSON.stringify(settled.map(s => s.name))}`);
  assert.deepEqual(new Set(trades.map(t => t.signature)), new Set(settled.map(s => s.signature)));
  const status = (await api('status')).data;
  assert.ok(status.failedTransactions >= 2, `landed failures are archived but not counted as trades: ${JSON.stringify(status)}`);
  const epochs = (await api(`markets/${evidence.market}/epochs`)).data;
  assert.equal(epochs.length, 1, JSON.stringify(epochs));
  const claims = (await api(`markets/${evidence.market}/claims`)).data;
  assert.ok(claims.some(c => c.kind === 'creator-claim') && claims.length >= 2, `creator and holder claims indexed: ${JSON.stringify(claims)}`);
  const candles = (await api(`markets/${evidence.market}/candles?interval=60`)).data;
  assert.ok(candles.length >= 1);
  } finally { server.closeAllConnections(); server.close(); }
  const before = json(first.store.state);
  await first.store.close();

  // Restart from durable storage: same state, no duplicates.
  const second = await catchUp();
  await second.ingester.tick();
  assert.equal(second.store.state.trades.length, trades.length, 'restart does not duplicate trades');
  assert.equal(json(second.store.state.markets), json(first.store.state.markets), 'restart reproduces markets');
  const fullState = second.store.state;
  await second.store.close();

  // Production mode: headers for every slot plus address-indexed transactions only.
  // It must reproduce the full-block projection exactly.
  const filteredConfig = { ...config, ingestion: { mode: 'filtered' } };
  const fdir = mkdtempSync(join(tmpdir(), 'cf-indexer-filtered-'));
  const fstore = await openIndexerStore(fdir, filteredConfig);
  const fingester = createIngester(fstore, createFinalizedRpc(filteredConfig));
  for (let i = 0; i < 2000 && fstore.state.lastSlot < fullState.lastSlot; i++) {
    await fingester.tick(); assert.ok(!fstore.blocked, `filtered archive blocked: ${fingester.status.error}`);
  }
  const f = fstore.state, full = fullState;
  const upTo = json;
  assert.equal(upTo(f.markets), upTo(full.markets), 'filtered markets equal full-block markets');
  assert.equal(upTo(f.trades), upTo(full.trades), 'filtered trades equal full-block trades');
  assert.equal(upTo(f.claims), upTo(full.claims), 'filtered claims equal full-block claims');
  assert.equal(upTo(f.epochs), upTo(full.epochs), 'filtered epochs equal full-block epochs');
  await fstore.close();
});
