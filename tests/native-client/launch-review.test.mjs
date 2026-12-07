import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { generateKeyPairSigner, getAddressEncoder, getCompiledTransactionMessageDecoder } from '@solana/kit';
import { extension, getMintEncoder } from '@solana-program/token-2022';
import { VAULT_PROGRAM, HOOK_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, SYSTEM_PROGRAM } from '../../packages/solana/native-market.ts';
import { verifyNativeDeployment } from '../../packages/solana/native-client.ts';
import { LaunchReviewGate, prepareInterruptedLaunchRecovery, prepareLaunchReview, observeLaunch, launchReceiptLabel, launchAccountSizes, launchRetryAllowed, readLaunchAttempt, saveLaunchAttempt, startAnotherLaunch, submitLaunchPlan } from '../../apps/web/src/native-launch-service.ts';

const encoder = getAddressEncoder(), text = new TextEncoder();
function storage() { const values = new Map(); return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }; }
function mintBytes(plan, supply = 1_000_000_000_000_000n) {
  const draft = plan.attempt.draft, mint = plan.accounts.baseMint;
  return getMintEncoder().encode({ mintAuthority: null, supply, decimals: 6, isInitialized: true, freezeAuthority: null,
    extensions: [extension('TransferHook', { authority: SYSTEM_PROGRAM, programId: HOOK_PROGRAM }), extension('MetadataPointer', { authority: null, metadataAddress: mint }),
      extension('TokenMetadata', { updateAuthority: null, mint, name: draft.name, symbol: draft.symbol, uri: draft.uri, additionalMetadata: new Map() })] });
}
function marketBytes(plan) {
  const data = new Uint8Array(304); data.set(text.encode('CFMKT004'));
  [plan.accounts.baseMint, plan.accounts.quoteMint, plan.accounts.baseVault, plan.accounts.quoteVault].forEach((key, i) => data.set(encoder.encode(key), 8 + i * 32));
  data.set(encoder.encode(plan.attempt.draft.owner), 200); return data;
}
// HTTP fixture exercises real codecs, request commitment and orchestration. It does not execute native programs.
async function fixture(t) {
  const owner = (await generateKeyPairSigner()).address, genesis = (await generateKeyPairSigner()).address, quoteMint = (await generateKeyPairSigner()).address;
  const code = new Uint8Array([2, 7, 19]), loader = 'BPFLoader2111111111111111111111111111111111';
  const draft = { owner, quoteMint, name: 'Local launch', symbol: 'LOCAL', uri: 'https://example.invalid/token.json' };
  const records = { confirmed: new Map(), finalized: new Map() };
  const rpcAccount = (owner, data, lamports = 100000, executable = false) => ({ owner, executable, lamports, rentEpoch: 0, data: [Buffer.from(data).toString('base64'), 'base64'] });
  const quote = rpcAccount(TOKEN_PROGRAM, getMintEncoder().encode({ mintAuthority: owner, supply: 999999n, decimals: 6, isInitialized: true, freezeAuthority: null, extensions: null }));
  const state = { fee: 5000, balance: 10000000, calls: [], pause: undefined, rentMultiplier: 10, onFee: undefined };
  const server = createServer(async (request, response) => {
    try {
      let body = ''; for await (const chunk of request) body += chunk;
      const { id, method, params = [] } = JSON.parse(body); state.calls.push({ method, params });
      if (state.pause) { const wait = state.pause; state.pause = undefined; await wait; }
      let result;
      if (method === 'getGenesisHash') result = genesis;
      else if (method === 'getLatestBlockhash') result = { context: { slot: 20 }, value: { blockhash: genesis, lastValidBlockHeight: 1000 } };
      else if (method === 'getAccountInfo') {
        // Kit omits the RPC default `finalized` value on the wire.
        const commitment = params[1].commitment ?? 'finalized';
        assert.ok(['confirmed', 'finalized'].includes(commitment));
        result = { context: { slot: 20 }, value: [VAULT_PROGRAM, HOOK_PROGRAM].includes(params[0]) ? rpcAccount(loader, code, 100000, true) : params[0] === quoteMint ? quote : records[commitment].get(params[0]) ?? null };
      } else if (method === 'getFeeForMessage') {
        const message = getCompiledTransactionMessageDecoder().decode(Buffer.from(params[0], 'base64'));
        assert.equal(message.staticAccounts[0], owner); assert.equal(params[1].commitment, 'confirmed');
        state.onFee?.(); result = { context: { slot: 20 }, value: state.fee };
      } else if (method === 'getMinimumBalanceForRentExemption') { assert.equal(params[1].commitment, 'confirmed'); result = 1000 + params[0] * state.rentMultiplier; }
      else if (method === 'getBalance') { assert.equal(params[0], owner); result = { context: { slot: 20 }, value: state.balance }; }
      else throw new Error('Unexpected RPC: ' + method);
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch (error) { t.diagnostic(String(error)); response.writeHead(500).end(String(error)); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', code)).toString('hex');
  const config = { endpoint: 'http://127.0.0.1:' + server.address().port + '/', genesis, programs: [VAULT_PROGRAM, HOOK_PROGRAM].map(address => ({ address, loader, dataSha256: hash })) };
  return { state, draft, config, records, rpcAccount, storage: storage(), create(plan, commitment) { records[commitment].set(plan.accounts.market, rpcAccount(VAULT_PROGRAM, marketBytes(plan))); records[commitment].set(plan.accounts.baseMint, rpcAccount(TOKEN_2022_PROGRAM, mintBytes(plan))); } };
}
const receipt = (plan, status, extra = {}) => ({ owner: plan.attempt.draft.owner, label: launchReceiptLabel(plan), configuration: plan.attempt.configuration,
  signature: '5'.repeat(88), version: 'legacy', status, wireBytes: 800, lastValidBlockHeight: '1000', slot: '20', createdAt: Date.now(), ...extra });

test('review snapshots inputs/config and quotes actual message fee plus native creation sizes', async t => {
  const f = await fixture(t);
  let release; f.state.pause = new Promise(resolve => { release = resolve; });
  const preparing = prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
  f.draft.name = 'Changed while RPC pending'; const original = f.config.programs[0].dataSha256; f.config.programs[0].dataSha256 = '0'.repeat(64);
  release(); const plan = await preparing;
  assert.equal(plan.attempt.draft.name, 'Local launch'); assert.equal(plan.attempt.configuration.programs[0].dataSha256, original);
  assert.throws(() => { plan.attempt.draft.name = 'mutated'; }, TypeError);
  assert.equal(plan.cost.networkFee, 5000n);
  const sizes = launchAccountSizes(plan.attempt, plan);
  assert.deepEqual(sizes.map(item => item.bytes), [mintBytes(plan).length, 304, 40, 121, 175, 165]);
  assert.equal(plan.cost.rent, BigInt(sizes.reduce((total, item) => total + 1000 + item.bytes * 10, 0)));
  assert.equal(plan.cost.total, plan.cost.rent + 5000n);
  assert.equal(plan.cost.balance, 10000000n); assert.equal(plan.observation, 'absent');
});

test('invalidating an in-flight review aborts reads and prevents a stale saved plan', async t => {
  const f = await fixture(t), gate = new LaunchReviewGate(), request = gate.begin();
  let release; f.state.pause = new Promise(resolve => { release = resolve; });
  const preparing = prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [], request.signal);
  gate.invalidate(); release(); await assert.rejects(preparing); assert.throws(request.assertCurrent);
  assert.equal(f.storage.values.size, 0);
  const latest = gate.begin(); latest.assertCurrent(); gate.invalidate();
});

test('submitted attempts retain their original metadata and receipt after edits/reload; unknown cannot retry', async t => {
  const f = await fixture(t), plan = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
  saveLaunchAttempt(f.storage, { ...plan.attempt, submitted: true });
  const unknown = receipt(plan, 'submission-unknown');
  const recovered = await prepareLaunchReview({ ...f.draft, name: 'Different token', symbol: 'OTHER' }, f.config, ['legacy'], f.storage, [unknown]);
  assert.equal(recovered.accounts.baseMint, plan.accounts.baseMint); assert.equal(recovered.attempt.draft.name, plan.attempt.draft.name);
  assert.equal(recovered.receipt.signature, unknown.signature); assert.equal(recovered.cost, undefined); assert.equal(launchRetryAllowed(unknown), false);
  let sends = 0; await assert.rejects(submitLaunchPlan(recovered, ['legacy'], f.storage, async () => { sends++; }), /reconciled/); assert.equal(sends, 0);
  const missing = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []); assert.equal(missing.recoveryRequired, true);
  const unrelated = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [receipt(plan, 'finalized', { label: 'Native launch another-mint' })]);
  assert.equal(unrelated.receipt, undefined); assert.equal(unrelated.recoveryRequired, true);
});

test('failed/expired attempts can review the same mint again and cost increases block approval', async t => {
  const f = await fixture(t), plan = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
  saveLaunchAttempt(f.storage, { ...plan.attempt, submitted: true });
  for (const status of ['failed', 'expired', 'simulation-failed', 'not-submitted']) {
    const failed = receipt(plan, status), retry = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [failed]);
    assert.ok(retry.cost); assert.equal(retry.accounts.baseMint, plan.accounts.baseMint);
  }
  const retry = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [receipt(plan, 'failed')]);
  f.state.fee = 6000; let sends = 0;
  await assert.rejects(submitLaunchPlan(retry, ['legacy'], f.storage, async () => { sends++; }), /cost.*changed/);
  assert.equal(sends, 0);
  f.state.fee = null; await assert.rejects(prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [receipt(plan, 'failed')]), /could not quote/);
});

test('finalized success reads both mint and market at finalized commitment and another launch is explicit', async t => {
  const f = await fixture(t), plan = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []), rpc = await verifyNativeDeployment(f.config);
  f.create(plan, 'confirmed');
  assert.equal((await observeLaunch(plan.attempt, plan, rpc)).observation, 'confirmed');
  await assert.rejects(observeLaunch(plan.attempt, plan, rpc, undefined, receipt(plan, 'finalized')), /no matching finalized/);
  await assert.rejects(startAnotherLaunch({ ...plan, observation: 'confirmed', receipt: receipt(plan, 'confirmed') }, f.storage), /Finalize/);
  f.create(plan, 'finalized'); const finalReceipt = receipt(plan, 'finalized');
  f.state.calls.length = 0;
  const observed = await observeLaunch(plan.attempt, plan, rpc, undefined, finalReceipt);
  assert.equal(observed.observation, 'finalized');
  const reads = f.state.calls.filter(call => call.method === 'getAccountInfo');
  assert.ok(reads.every(call => (call.params[1].commitment ?? 'finalized') === 'finalized' && call.params[1].minContextSlot === 20));
  const altered = { ...plan, attempt: { ...plan.attempt, draft: { ...plan.attempt.draft, name: 'A different immutable token' } } };
  f.records.finalized.set(plan.accounts.baseMint, f.rpcAccount(TOKEN_2022_PROGRAM, mintBytes(altered)));
  await assert.rejects(observeLaunch(plan.attempt, plan, rpc, undefined, finalReceipt), /saved immutable launch/);
  f.create(plan, 'finalized');
  const another = await startAnotherLaunch({ ...plan, ...observed, receipt: finalReceipt }, f.storage);
  assert.notEqual(another.nonce, plan.attempt.nonce); assert.equal(another.submitted, false);
  assert.ok([...f.storage.values.keys()].some(key => key.endsWith('.' + plan.attempt.nonce)));
});

test('signing stores launch identity first, persists returned receipt, and never substitutes a fresh mint', async t => {
  const f = await fixture(t), plan = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
  let sent = 0;
  const result = await submitLaunchPlan(plan, ['legacy'], f.storage, async (instructions, config, label) => {
    const stored = await readLaunchAttempt(f.storage, f.draft, f.config);
    assert.equal(stored.submitted, true); assert.equal(stored.nonce, plan.attempt.nonce);
    assert.deepEqual(instructions[0].data, plan.instruction.data); assert.deepEqual(config.transactionVersions, ['legacy']); assert.equal(label, launchReceiptLabel(plan));
    sent++; return receipt(plan, 'submission-unknown');
  });
  assert.equal(sent, 1); assert.equal(result.status, 'submission-unknown');
  assert.equal((await readLaunchAttempt(f.storage, f.draft, f.config)).signature, result.signature);
});

test('finalized launch recovery accepts legitimately burned supply but rejects inflation', async t => {
  const f = await fixture(t), plan = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []), rpc = await verifyNativeDeployment(f.config);
  f.create(plan, 'finalized');
  for (const supply of [999_999_999_999_999n, 0n]) {
    f.records.finalized.set(plan.accounts.baseMint, f.rpcAccount(TOKEN_2022_PROGRAM, mintBytes(plan, supply)));
    assert.equal((await observeLaunch(plan.attempt, plan, rpc)).observation, 'finalized');
  }
  f.records.finalized.set(plan.accounts.baseMint, f.rpcAccount(TOKEN_2022_PROGRAM, mintBytes(plan, 1_000_000_000_000_001n)));
  await assert.rejects(observeLaunch(plan.attempt, plan, rpc), /saved immutable launch/);
});

async function interrupted(f) {
  const original = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
  saveLaunchAttempt(f.storage, { ...original.attempt, submitted: true });
  return prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
}

test('interrupted approval recovery requires explicit risk acknowledgment and reuses the exact saved identity', async t => {
  const f = await fixture(t), missing = await interrupted(f), savedBefore = [...f.storage.values.entries()];
  assert.equal(missing.recoveryRequired, true); assert.equal(missing.cost, undefined);
  const recovery = await prepareInterruptedLaunchRecovery(missing, ['legacy'], f.storage, () => []);
  assert.equal(recovery.manualRecovery, true); assert.ok(recovery.cost); assert.equal(recovery.recoveryRequired, true);
  assert.deepEqual([...f.storage.values.entries()], savedBefore, 'preparing recovery must not rewrite or reset the saved attempt');
  assert.deepEqual(recovery.attempt, missing.attempt); assert.deepEqual(recovery.instruction.data, missing.instruction.data);
  let sends = 0;
  const sender = async ([instruction], config) => {
    assert.deepEqual(instruction.data, missing.instruction.data);
    assert.equal(config.genesis, missing.attempt.configuration.genesis); assert.equal(config.endpoint, missing.attempt.configuration.endpoint);
    assert.equal((await readLaunchAttempt(f.storage, f.draft, f.config)).nonce, missing.attempt.nonce);
    sends++; return receipt(missing, 'submission-unknown');
  };
  await assert.rejects(submitLaunchPlan(recovery, ['legacy'], f.storage, sender), /Confirm.*unknown/);
  await assert.rejects(submitLaunchPlan(recovery, ['legacy'], f.storage, sender, undefined, { acknowledged: false, getReceipts: () => [] }), /Confirm.*unknown/);
  assert.equal(sends, 0);
  const result = await submitLaunchPlan(recovery, ['legacy'], f.storage, sender, undefined, { acknowledged: true, getReceipts: () => [] });
  assert.equal(sends, 1); assert.equal(result.status, 'submission-unknown');
  const pending = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [result]);
  assert.equal(pending.cost, undefined); assert.equal(pending.recoveryRequired, false);
  await assert.rejects(prepareInterruptedLaunchRecovery(pending, ['legacy'], f.storage, () => [result]), /Only an interrupted/);
});

test('recovery refuses known receipts, changed saved details, existing mint identity and a market that lands late', async t => {
  const f = await fixture(t), missing = await interrupted(f), unknown = receipt(missing, 'submission-unknown');
  await assert.rejects(prepareInterruptedLaunchRecovery(missing, ['legacy'], f.storage, () => [unknown]), /known launch receipt/);
  const changed = { ...missing.attempt, draft: { ...missing.attempt.draft, name: 'Changed saved metadata' } };
  saveLaunchAttempt(f.storage, changed);
  await assert.rejects(prepareInterruptedLaunchRecovery(missing, ['legacy'], f.storage, () => []), /exact saved interrupted/);
  saveLaunchAttempt(f.storage, missing.attempt);
  f.records.confirmed.set(missing.accounts.baseMint, f.rpcAccount(SYSTEM_PROGRAM, new Uint8Array(), 100));
  await assert.rejects(prepareInterruptedLaunchRecovery(missing, ['legacy'], f.storage, () => []), /mint account is present/);
  f.records.confirmed.delete(missing.accounts.baseMint);
  const recovery = await prepareInterruptedLaunchRecovery(missing, ['legacy'], f.storage, () => []);
  f.create(missing, 'confirmed'); let sends = 0;
  await assert.rejects(submitLaunchPlan(recovery, ['legacy'], f.storage, async () => { sends++; }, undefined, { acknowledged: true, getReceipts: () => [] }), /market already exists/);
  assert.equal(sends, 0);
});

test('a receipt appearing during recovery cost refresh blocks signing; rejected approval preserves original unknown state', async t => {
  const f = await fixture(t), missing = await interrupted(f), recovery = await prepareInterruptedLaunchRecovery(missing, ['legacy'], f.storage, () => []);
  const known = []; let sends = 0;
  f.state.onFee = () => known.push(receipt(missing, 'submission-unknown'));
  await assert.rejects(submitLaunchPlan(recovery, ['legacy'], f.storage, async () => { sends++; }, undefined, { acknowledged: true, getReceipts: () => known }), /known launch receipt/);
  assert.equal(sends, 0);
  f.state.onFee = undefined;
  await assert.rejects(submitLaunchPlan(recovery, ['legacy'], f.storage, async () => { throw new Error('Wallet approval rejected'); }, undefined, { acknowledged: true, getReceipts: () => [] }), /approval rejected/);
  const saved = await readLaunchAttempt(f.storage, f.draft, f.config);
  assert.deepEqual(saved, missing.attempt); assert.equal(saved.submitted, true);
  saveLaunchAttempt(f.storage, { ...saved, signature: '5'.repeat(88) });
  const withSignature = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
  await assert.rejects(prepareInterruptedLaunchRecovery(withSignature, ['legacy'], f.storage, () => []), /no recorded signature/);
});

test('wallet rejection preserves a late signature linked during ordinary or recovery approval', async t => {
  for (const recovering of [false, true]) {
    const f = await fixture(t), original = recovering ? await interrupted(f) : await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
    const plan = recovering ? await prepareInterruptedLaunchRecovery(original, ['legacy'], f.storage, () => []) : original;
    const linked = { ...plan.attempt, submitted: true, signature: '6'.repeat(88) };
    await assert.rejects(submitLaunchPlan(plan, ['legacy'], f.storage, async () => {
      saveLaunchAttempt(f.storage, linked);
      throw new Error('Wallet approval rejected after the other tab linked a receipt');
    }, undefined, recovering ? { acknowledged: true, getReceipts: () => [] } : undefined), /approval rejected/);
    assert.deepEqual(await readLaunchAttempt(f.storage, f.draft, f.config), linked);
  }
});

test('ordinary rejection resets only its unchanged submitting snapshot', async t => {
  const f = await fixture(t), plan = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, []);
  await assert.rejects(submitLaunchPlan(plan, ['legacy'], f.storage, async () => { throw new Error('Wallet rejected'); }), /Wallet rejected/);
  assert.deepEqual(await readLaunchAttempt(f.storage, f.draft, f.config), plan.attempt);
  const changed = { ...plan.attempt, submitted: true, createdAt: plan.attempt.createdAt + 1 };
  await assert.rejects(submitLaunchPlan(plan, ['legacy'], f.storage, async () => {
    saveLaunchAttempt(f.storage, changed); throw new Error('Wallet rejected');
  }), /Wallet rejected/);
  assert.deepEqual(await readLaunchAttempt(f.storage, f.draft, f.config), changed, 'compare the entire record, not just signature or submitted');
});

test('a duplicate result preserves the original late receipt link and pending receipt takes priority', async t => {
  const f = await fixture(t), missing = await interrupted(f), recovery = await prepareInterruptedLaunchRecovery(missing, ['legacy'], f.storage, () => []);
  const original = receipt(missing, 'submission-unknown', { signature: '6'.repeat(88), createdAt: 1 });
  const duplicate = receipt(missing, 'failed', { signature: '7'.repeat(88), createdAt: 2 });
  const linked = { ...missing.attempt, signature: original.signature };
  const result = await submitLaunchPlan(recovery, ['legacy'], f.storage, async () => {
    saveLaunchAttempt(f.storage, linked); return duplicate;
  }, undefined, { acknowledged: true, getReceipts: () => [] });
  assert.equal(result.signature, duplicate.signature); assert.match(result.persistenceWarning, /receipt link was preserved/);
  assert.deepEqual(await readLaunchAttempt(f.storage, f.draft, f.config), linked);
  const review = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [duplicate, original]);
  assert.equal(review.receipt.signature, original.signature); assert.equal(review.cost, undefined);
  await assert.rejects(submitLaunchPlan(review, ['legacy'], f.storage, async () => { assert.fail('pending original must prevent another approval'); }), /reconciled/);
  const withoutOriginal = await prepareLaunchReview(f.draft, f.config, ['legacy'], f.storage, [duplicate]);
  assert.equal(withoutOriginal.receipt, undefined); assert.equal(withoutOriginal.cost, undefined);
});
