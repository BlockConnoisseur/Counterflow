import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base58, eventDiscriminator, makeDecoder, programDataLines } from '../../packages/feed/borsh.mjs';
import { createFeedState, PUMP } from '../../packages/feed/state.mjs';
import { safeUrl } from '../../packages/feed/server.mjs';

const key = fill => Buffer.alloc(32, fill);
const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const i64 = v => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
const str = s => Buffer.concat([Buffer.from(Uint32Array.of(Buffer.byteLength(s)).buffer), Buffer.from(s)]);
const idl = { events: [{ name: 'TradeEvent' }, { name: 'Wrapped' }], types: [
  { name: 'TradeEvent', type: { kind: 'struct', fields: [{ name: 'mint', type: 'pubkey' }, { name: 'is_buy', type: 'bool' }, { name: 'amount', type: 'u64' }, { name: 'label', type: 'string' }, { name: 'list', type: { vec: 'u8' } }, { name: 'maybe', type: { option: 'i64' } }] } },
  { name: 'Wrapped', type: { kind: 'struct', fields: [{ name: 'inner', type: { defined: { name: 'TradeEvent' } } }] } }] };

test('decodes an Anchor event from IDL types and rejects short or unknown data', () => {
  const body = Buffer.concat([key(1), Buffer.from([1]), u64(42), str('hi'), Buffer.from([2, 0, 0, 0, 7, 9]), Buffer.from([1]), i64(-5)]);
  const decode = makeDecoder(idl);
  const event = decode(Buffer.concat([Buffer.from(eventDiscriminator('TradeEvent'), 'hex'), body]));
  assert.equal(event.name, 'TradeEvent');
  assert.deepEqual({ ...event.data, amount: Number(event.data.amount) }, { mint: base58(key(1)), is_buy: true, amount: 42, label: 'hi', list: [7, 9], maybe: -5n });
  assert.equal(decode(Buffer.concat([Buffer.from(eventDiscriminator('TradeEvent'), 'hex'), body.subarray(0, 40)])), null);
  assert.equal(decode(Buffer.concat([Buffer.from(eventDiscriminator('Other'), 'hex'), body])), null);
  assert.equal(decode(Buffer.concat([Buffer.from(eventDiscriminator('Wrapped'), 'hex'), body])).data.inner.label, 'hi');
});

test('base58 matches known encodings', () => {
  assert.equal(base58(Buffer.alloc(32)), '11111111111111111111111111111111');
  assert.equal(base58(Buffer.from([0, 0, 1])), '112');
});

test('only data logged by the program itself is read, not data from programs it calls', () => {
  const logs = [`Program ${PUMP} invoke [1]`, 'Program data: AQ==', 'Program Other invoke [2]', 'Program data: Ag==', 'Program Other success', 'Program data: Aw==', `Program ${PUMP} success`, 'Program data: BA=='];
  assert.deepEqual(programDataLines(logs, PUMP).map(b => b[0]), [1, 3]);
});

const create = (mint, extra = {}) => ({ name: 'CreateEvent', data: { name: 'Cat', symbol: 'CAT', uri: 'https://ipfs.io/ipfs/QmQTBt4Qrx93BgX9igrWS6nB4pabV9LtFH5QTEyauK1QRF', mint, bonding_curve: 'b', user: 'dev', creator: 'dev', timestamp: 1000n,
  virtual_token_reserves: 1_073_000_000_000_000n, virtual_sol_reserves: 30_000_000_000n, real_token_reserves: 793_100_000_000_000n, token_total_supply: 1_000_000_000_000_000n, quote_mint: '11111111111111111111111111111111', ...extra } });
const trade = (mint, user, isBuy, realToken, extra = {}) => ({ name: 'TradeEvent', data: { mint, user, is_buy: isBuy, sol_amount: 1_000_000_000n, token_amount: 10_000_000_000_000n, timestamp: 1001n,
  virtual_sol_reserves: 31_000_000_000n, virtual_token_reserves: 1_000_000_000_000_000n, real_sol_reserves: 1_000_000_000n, real_token_reserves: realToken, creator: 'dev', quote_mint: '11111111111111111111111111111111', ...extra } });

test('columns follow bonding progress and migration', () => {
  const s = createFeedState(); s.setSolUsd(100);
  s.apply(create('A')); s.apply(create('B'));
  s.apply(trade('A', 'x', true, 700_000_000_000_000n)); s.apply(trade('B', 'x', true, 300_000_000_000_000n));
  assert.deepEqual(s.column('new').map(r => r.symbol), ['CAT']); assert.equal(s.column('new')[0].mint, 'A');
  assert.equal(s.column('final')[0].mint, 'B');
  const b = s.row('B'); assert.ok(Math.abs(b.progress - (1 - 300 / 793.1)) < 1e-9);
  assert.equal(b.price, 31 / 1e9); assert.equal(b.mcapUsd, 31 / 1e9 * 1e9 * 100);
  s.apply({ name: 'CompletePumpAmmMigrationEvent', data: { user: 'x', mint: 'B', pool: 'P', timestamp: 2000n } });
  assert.equal(s.column('migrated')[0].mint, 'B');
  s.apply({ name: 'BuyEvent', data: { pool: 'P', user: 'y', base_amount_out: 5_000_000n, quote_amount_in: 2_000_000_000n, pool_quote_token_reserves: 80_000_000_000n, pool_base_token_reserves: 200_000_000_000_000n, timestamp: 2001n } });
  assert.equal(s.row('B').buys, 2); assert.equal(s.row('B').price, 80 / 200_000_000);
});

test('tokens first seen mid-life stay out of the new column', () => {
  const s = createFeedState();
  s.apply(trade('Z', 'x', true, 790_000_000_000_000n)); s.setIdentity('Z', { name: 'Zed', symbol: 'ZED', uri: '' });
  assert.equal(s.column('new').length, 0); assert.equal(s.search('zed')[0].mint, 'Z');
});

test('bundles, dev holding and candles come from trades', () => {
  const s = createFeedState();
  s.apply(create('A'));
  for (let i = 0; i < 3; i++) s.apply(trade('A', 'w' + i, true, 790_000_000_000_000n), { slot: 5 });
  assert.equal(s.row('A').bundled, false);
  s.apply(trade('A', 'w4', true, 790_000_000_000_000n), { slot: 5 });
  assert.equal(s.row('A').bundled, true);
  s.apply(trade('A', 'dev', true, 790_000_000_000_000n), { slot: 6 });
  assert.equal(s.row('A').devHolds, 0.01);
  s.apply(trade('A', 'dev', false, 790_000_000_000_000n, { timestamp: 1003n }), { slot: 7 });
  assert.equal(s.row('A').devHolds, 0); assert.equal(s.row('A').devSold, false);
  const d = s.detail('A'); assert.equal(d.candles.length, 2); assert.equal(d.candles[0].v, 5); assert.equal(d.trades[0].side, 'sell');
});

test('unknown quote tokens are ignored rather than mispriced', () => {
  const s = createFeedState(); s.apply(create('A'));
  assert.equal(s.apply(trade('A', 'x', true, 1n, { quote_mint: 'Unknown111111111111111111111111111111111111' })), null);
});

test('creator-supplied URLs go only through the configured gateway or allowed hosts', () => {
  assert.equal(safeUrl('https://ipfs.io/ipfs/QmQTBt4Qrx93BgX9igrWS6nB4pabV9LtFH5QTEyauK1QRF'), 'https://gateway.pinata.cloud/ipfs/QmQTBt4Qrx93BgX9igrWS6nB4pabV9LtFH5QTEyauK1QRF');
  assert.equal(safeUrl('http://169.254.169.254/latest'), null);
  assert.equal(safeUrl('https://evil.example/x.png'), null);
  assert.equal(safeUrl('https://arweave.net:8443/x'), null);
  assert.equal(safeUrl('javascript:alert(1)'), null);
});
