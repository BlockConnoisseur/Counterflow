// Client builders for protected pump.fun trading (programs/vault/src/pump.rs): account order and the
// signed intent must match what the program checks.
import assert from 'node:assert/strict';
import test from 'node:test';
import { address, getAddressDecoder, generateKeyPairSigner } from '@solana/kit';
import { buildPumpTrade, buildTraderWithdrawal, decodeBondingCurve, NATIVE_SOL_MINT, PUMP_PROGRAM, quoteBuy, quoteSell, traderAddress, withSlippage } from '../../packages/solana/pump-trade.ts';
import { TOKEN_PROGRAM, VAULT_PROGRAM } from '../../packages/solana/native-market.ts';

const DOMAIN = 'counterflow.intent'.length;
const field = (intent, index) => getAddressDecoder().decode(intent.subarray(DOMAIN + 2 + index * 32, DOMAIN + 2 + (index + 1) * 32));
const number = (intent, index) => new DataView(intent.buffer, intent.byteOffset).getBigUint64(DOMAIN + 2 + 9 * 32 + index * 8, true);
const terms = { deployment: new Uint8Array(32).fill(5), epoch: 1n, nonce: 7n, expirySlot: 900n };

async function fixture() {
  const [owner, profile, mint, creator, fee] = await Promise.all(Array.from({ length: 5 }, () => generateKeyPairSigner().then(k => k.address)));
  return { owner, profile, mint, creator, feeRecipient: fee, tokenProgram: TOKEN_PROGRAM, terms };
}

test('a buy signs SOL from the trading account into its token account, bound to the curve', async () => {
  const f = await fixture();
  const built = await buildPumpTrade({ ...f, side: 'buy', amountIn: 100_000_000n, minimumOut: 5n });
  const trader = await traderAddress(f.owner);
  assert.equal(built.intent[DOMAIN + 1], 2); // swap
  assert.deepEqual([field(built.intent, 2), field(built.intent, 4), field(built.intent, 5), field(built.intent, 6), field(built.intent, 7), field(built.intent, 8)],
    [f.owner, trader, built.held, NATIVE_SOL_MINT, f.mint, built.curve]);
  assert.deepEqual([number(built.intent, 1), number(built.intent, 3), number(built.intent, 4)], [7n, 100_000_000n, 5n]);
  const instruction = built.instruction(new Uint8Array(2420));
  assert.equal(instruction.programAddress, VAULT_PROGRAM);
  assert.equal(instruction.accounts.length, 8 + 16);
  const at = i => instruction.accounts[i].address;
  // Vault prefix, then pump.fun's mint 2, curve 3, user token 5, user 6, program 11.
  assert.deepEqual([at(2), at(3), at(4), at(8 + 2), at(8 + 3), at(8 + 5), at(8 + 6), at(8 + 11)], [trader, f.mint, built.held, f.mint, built.curve, built.held, trader, PUMP_PROGRAM]);
  assert.equal(new TextDecoder().decode(instruction.data.subarray(0, 8)), 'CFPUMP01');
  assert.equal(instruction.data[8], 0);
  assert.equal(instruction.data.length, 8 + 33 + 2420);
  assert.throws(() => built.instruction(new Uint8Array(10)), /proof length/);
});

test('a sell signs tokens out of the trading account for SOL back into it', async () => {
  const f = await fixture();
  const built = await buildPumpTrade({ ...f, side: 'sell', amountIn: 1_000n, minimumOut: 2n });
  const trader = await traderAddress(f.owner);
  assert.deepEqual([field(built.intent, 4), field(built.intent, 5), field(built.intent, 6), field(built.intent, 7)], [built.held, trader, f.mint, NATIVE_SOL_MINT]);
  const instruction = built.instruction(new Uint8Array(2420));
  assert.equal(instruction.accounts.length, 8 + 14);
  assert.equal(instruction.accounts[8 + 9].address, TOKEN_PROGRAM);
  assert.equal(instruction.data[8], 1);
  await assert.rejects(buildPumpTrade({ ...f, side: 'sell', amountIn: 0n, minimumOut: 1n }), /positive/);
});

test('withdrawals go only to the owner: SOL to the wallet, tokens to its token account', async () => {
  const f = await fixture();
  const trader = await traderAddress(f.owner);
  const sol = await buildTraderWithdrawal({ owner: f.owner, profile: f.profile, amount: 5n, terms });
  assert.equal(sol.intent[DOMAIN + 1], 3);
  assert.deepEqual([field(sol.intent, 4), field(sol.intent, 5), field(sol.intent, 6), field(sol.intent, 8)], [trader, f.owner, NATIVE_SOL_MINT, trader]);
  assert.equal(sol.instruction(new Uint8Array(2420)).accounts.length, 4);
  const token = await buildTraderWithdrawal({ owner: f.owner, profile: f.profile, amount: 5n, token: { mint: f.mint, tokenProgram: TOKEN_PROGRAM }, terms });
  assert.equal(field(token.intent, 6), f.mint);
  assert.equal(token.instruction(new Uint8Array(2420)).accounts.length, 9);
});

test('quotes follow the constant-product curve and slippage only lowers the minimum', () => {
  const curve = { virtualTokens: 1_073_000_000_000_000n, virtualSol: 30_000_000_000n, realTokens: 793_100_000_000_000n, realSol: 0n, supply: 1_000_000_000_000_000n, complete: false, creator: address('11111111111111111111111111111111'), mayhem: false };
  const small = quoteBuy(curve, 100_000_000n), large = quoteBuy(curve, 1_000_000_000n);
  assert.ok(small > 0n && large > small * 9n && large < small * 10n, 'price rises with size');
  assert.ok(quoteSell(curve, small) < 100_000_000n, 'a round trip loses the fees');
  assert.equal(withSlippage(10_000n, 500n), 9_500n);
  assert.throws(() => decodeBondingCurve(new Uint8Array(100)), /bonding curve/);
});
