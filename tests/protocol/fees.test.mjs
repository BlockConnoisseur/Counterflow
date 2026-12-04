import assert from 'node:assert/strict';
import test from 'node:test';
import { accrueFees, allocateFees, feeOnGross, feeOnNetBuy, U64_MAX } from '../../packages/protocol/fees.ts';
import { initialCurve, swap, graduate, SCALE, SUPPLY } from '../../packages/protocol/curve.ts';
import { decodeNativeMarket, nativeFeeAllocations, VAULT_PROGRAM } from '../../packages/solana/native-market.ts';
import { getAddressEncoder, address } from '@solana/kit';

const sum = allocation => allocation.creator + allocation.holders + allocation.protocol;

test('150 bps charges the source example once and allocates 30/60/60', () => {
  const fee = feeOnGross(1_000n * SCALE);
  assert.equal(fee, 15n * SCALE);
  assert.deepEqual(allocateFees(fee), { creator: 3n * SCALE, holders: 6n * SCALE, protocol: 6n * SCALE });
  assert.equal(feeOnGross(0n), 0n);
  assert.equal(sum(allocateFees(U64_MAX)), U64_MAX);
  for (const invalid of [-1n, U64_MAX + 1n, 1.5, '1']) {
    assert.throws(() => feeOnGross(invalid), /64-bit/);
    assert.throws(() => allocateFees(invalid), /64-bit/);
  }
  assert.throws(() => feeOnNetBuy(U64_MAX), /64-bit/);
  assert.throws(() => accrueFees(U64_MAX, 1n), /64-bit/);
});

test('every raw fee unit stays conserved and no beneficiary allocation decreases', () => {
  let accumulated = { creator: 0n, holders: 0n, protocol: 0n };
  for (let total = 0n; total < 10_000n; total++) {
    const { total: next, allocation } = accrueFees(total, 1n);
    assert.equal(sum(allocation), 1n);
    for (const key of Object.keys(accumulated)) {
      assert.ok(allocation[key] >= 0n);
      accumulated[key] += allocation[key];
    }
    assert.deepEqual(accumulated, allocateFees(next));
    for (const [bucket, weight] of [[accumulated.creator, 1n], [accumulated.holders, 2n], [accumulated.protocol, 2n]]) {
      const error = bucket * 5n - next * weight;
      assert.ok(error > -5n && error < 5n, 'cumulative rounding differs by less than one raw unit');
    }
  }
});

test('trade splitting does not redirect allocation dust; inverse fee is minimum exact charge', () => {
  let seed = 961n, total = 0n;
  const accumulated = { creator: 0n, holders: 0n, protocol: 0n };
  for (let i = 0; i < 2048; i++) {
    seed = (seed * 6364136223846793005n + 1n) & U64_MAX;
    const fee = seed % 1_000_000n;
    const change = accrueFees(total, fee);
    total = change.total;
    for (const key of Object.keys(accumulated)) accumulated[key] += change.allocation[key];
  }
  assert.deepEqual(accumulated, allocateFees(total));
  for (let net = 0n; net < 20_000n; net++) {
    const gross = net + feeOnNetBuy(net);
    assert.equal(gross - feeOnGross(gross), net);
    if (gross > 0n) assert.ok(gross - 1n - feeOnGross(gross - 1n) < net);
  }
});

test('curve and AMM account in the right asset and graduation preserves all fee allocations', () => {
  let state = initialCurve();
  let walletBase = 0n, walletQuote = 30_000n * SCALE;
  const supplyQuote = walletQuote;
  let seed = 581n;
  function execute(side, amount) {
    const before = state;
    const fill = swap(before, side, amount);
    assert.equal(sum(fill.feeAllocation), fill.fee);
    const asset = before.phase === 'amm' && side === 'sell' ? 'baseFees' : 'fees';
    assert.equal(fill.next[asset], before[asset] + fill.fee);
    assert.equal(fill.next[asset === 'fees' ? 'baseFees' : 'fees'], before[asset === 'fees' ? 'baseFees' : 'fees']);
    assert.deepEqual(fill.feeAllocation, accrueFees(before[asset], fill.fee).allocation);
    walletBase += side === 'buy' ? fill.output : -fill.input;
    walletQuote += side === 'buy' ? -fill.input : fill.output;
    assert.ok(walletBase >= 0n && walletQuote >= 0n);
    state = fill.next;
    assert.equal(walletQuote + state.reserve + state.ammQuote + state.fees, supplyQuote);
    const heldBase = state.phase === 'amm' ? state.ammBase + state.unallocatedBase + state.baseFees : SUPPLY - state.sold;
    assert.equal(walletBase + heldBase, SUPPLY);
    if (state.phase === 'amm') assert.ok(state.ammBase * state.ammQuote >= before.ammBase * before.ammQuote);
  }
  for (let i = 0; i < 64; i++) {
    seed = (seed * 6364136223846793005n + 1n) & U64_MAX;
    execute('buy', (10n + seed % 50n) * SCALE);
    if (i % 3 === 0) execute('sell', walletBase / 3n);
  }
  execute('buy', 20_000n * SCALE);
  const allocated = nativeFeeAllocations(state);
  state = graduate(state);
  assert.deepEqual(nativeFeeAllocations(state), allocated);
  for (let i = 0; i < 256; i++) {
    seed = (seed * 6364136223846793005n + 1n) & U64_MAX;
    execute(i % 2 ? 'sell' : 'buy', i % 2 ? walletBase / 100n : (1n + seed % 10n) * SCALE);
  }
  assert.throws(() => swap(state, 'buy', 1n), /minimum/);
  assert.throws(() => swap(state, 'sell', U64_MAX + 1n), /64-bit/);
  assert.throws(() => swap({ ...state, fees: U64_MAX }, 'buy', SCALE), /64-bit/);
});

test('native account decoder rejects old fee schedules rather than relabeling their accrual', () => {
  const key = address('11111111111111111111111111111111');
  const a = { market: key, baseMint: key, quoteMint: key, baseVault: key, quoteVault: key };
  const data = new Uint8Array(288);
  const encode = getAddressEncoder();
  data.set(new TextEncoder().encode('CFMKT003'));
  for (const offset of [8, 40, 72, 104]) data.set(encode.encode(key), offset);
  new DataView(data.buffer).setBigUint64(176, 15_000_000n, true);
  const account = { address: key, programAddress: VAULT_PROGRAM, data };
  assert.deepEqual(nativeFeeAllocations(decodeNativeMarket(a, account)).quote, { creator: 3_000_000n, holders: 6_000_000n, protocol: 6_000_000n });
  data.set(new TextEncoder().encode('CFMKT001'));
  assert.throws(() => decodeNativeMarket(a, account), /does not match/);
});
