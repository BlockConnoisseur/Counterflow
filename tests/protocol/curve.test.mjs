import assert from 'node:assert/strict';
import test from 'node:test';
import { GRADUATION_RESERVE, SCALE, SUPPLY, graduate, initialCurve, reserveAt, swap } from '../../packages/protocol/curve.ts';
import { createLab } from '../../packages/protocol/lab.ts';

test('curve uses only funded reserves and rounds against reversible extraction', () => {
  let state = initialCurve();
  for (let size = 1n; size < 200n; size++) {
    const buy = swap(state, 'buy', size * SCALE);
    assert.equal(buy.next.reserve, reserveAt(buy.next.sold));
    const sell = swap(buy.next, 'sell', buy.output);
    assert.equal(sell.next.reserve, state.reserve);
    assert.ok(sell.output < buy.input);
    state = sell.next;
  }
  assert.equal(state.reserve, 0n);
});

test('graduation reconciles reserve and base supply and preserves the policy', () => {
  const order = swap(initialCurve(), 'buy', 20_000n * SCALE);
  const ready = order.next;
  assert.equal(ready.reserve, GRADUATION_RESERVE);
  assert.equal(ready.phase, 'ready');
  assert.equal(order.fee, 164_640_431n);
  assert.equal(order.input, 10_976_028_732n);
  assert.ok(order.unspent > 0n);
  const amm = graduate(ready);
  assert.equal(amm.ammQuote, ready.reserve);
  assert.equal(amm.reserve, 0n);
  assert.equal(amm.ammBase + amm.unallocatedBase + amm.sold, SUPPLY);
  assert.equal(amm.policy, ready.policy);
  assert.throws(() => graduate(amm), /not eligible/);
});

test('wrong proofs, changed destinations and replay cannot move covered balances', async () => {
  const lab = await createLab();
  const secret = await lab.enroll();
  const intent = lab.preview('deposit', 100n * SCALE, 'Protected');
  const { signature, proof } = await lab.authorize(intent, secret);
  await assert.rejects(lab.execute(intent, signature), /Independent/);
  await assert.rejects(lab.execute({ ...intent, destination: 'other' }, signature, proof), /terms/);
  assert.equal(lab.snapshot().protected.quote, 0n);
  await lab.execute(intent, signature, proof);
  assert.equal(lab.snapshot().protected.quote, 100n * SCALE);
  await assert.rejects(lab.execute(intent, signature, proof), /consumed/);
  const withdraw = lab.preview('withdraw', 5n * SCALE, 'Standard');
  await assert.rejects(lab.execute(withdraw, (await lab.authorize(withdraw)).signature), /full protected/);
  secret.fill(0);
});

test('session authorizes buys within remaining and per-trade bounds', async () => {
  const lab = await createLab();
  const secret = await lab.enroll();
  const deposit = lab.preview('deposit', 100n * SCALE, 'Protected');
  const credentials = await lab.authorize(deposit, secret);
  await lab.execute(deposit, credentials.signature, credentials.proof);
  await lab.openSession(secret, 15n * SCALE, 10n * SCALE);
  const oversize = lab.preview('buy', 11n * SCALE, 'Session');
  await assert.rejects(lab.execute(oversize, (await lab.authorize(oversize)).signature), /capped/);
  const buy = lab.preview('buy', 10n * SCALE, 'Session');
  const tx = await lab.execute(buy, (await lab.authorize(buy)).signature);
  assert.equal(tx.mode, 'Session');
  assert.ok(lab.snapshot().session.remaining < 6n * SCALE);
  lab.revokeSession();
  await assert.rejects(lab.authorize(lab.preview('buy', SCALE, 'Session')), /Start/);
  secret.fill(0);
});

test('an unknown mode or operation cannot bypass protected authorization', async () => {
  const lab = await createLab();
  for (const override of [{ mode: 'Unrecognized' }, { action: 'unsupported' }]) {
    const intent = { ...lab.preview('buy', 10n * SCALE, 'Standard'), ...override };
    await assert.rejects(lab.execute(intent, (await lab.authorize(intent)).signature), /unsupported policy fields/);
  }
});

test('native wire encoding rejects invalid fields and agrees with the Rust fixture', async () => {
  const { readFile } = await import('node:fs/promises');
  const { encodeNativeIntent } = await import('../../packages/protocol/native-intent.ts');
  const value = (byte) => new Uint8Array(32).fill(byte);
  const input = {
    operation: 'swap', deployment: value(1), program: value(2), owner: value(3), profile: value(4),
    source: value(5), destination: value(6), inputMint: value(7), outputMint: value(8), market: value(9),
    epoch: 2n, nonce: 17n, expirySlot: 400n, maxInput: 2_000_000n, minOutput: 1_000_000n, maxFee: 20_000n,
  };
  const fixture = await readFile(new URL('../../programs/authorization/fixtures/native-intent.hex', import.meta.url), 'utf8');
  assert.equal(Buffer.from(encodeNativeIntent(input)).toString('hex'), fixture.trim());
  for (const [operation, tag] of [['curveBuy', 4], ['curveSell', 5], ['ammBuy', 6], ['ammSell', 7]]) {
    const intent = encodeNativeIntent({ ...input, operation });
    assert.equal(intent[19], tag);
  }
  assert.throws(() => encodeNativeIntent({ ...input, maxFee: -1n }), /encoded/);
  assert.throws(() => encodeNativeIntent({ ...input, destination: new Uint8Array(31) }), /encoded/);
});
