import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountRole, address } from '@solana/kit';
import { deriveNativeMarketAccounts, VAULT_PROGRAM } from '../../packages/solana/native-market.ts';
import { deriveNativeFundingAccounts, prepareVaultTokenAccounts, depositNativeQuote, buildNativeQuoteWithdrawal } from '../../packages/solana/native-funding.ts';
import { encodeNativeIntent } from '../../packages/protocol/native-intent.ts';
import { publicKey } from '../../packages/solana/native-wire.ts';

const a = await deriveNativeMarketAccounts(address('11111111111111111111111111111112'), address('11111111111111111111111111111113'), address('11111111111111111111111111111114'));
const terms = { deployment: new Uint8Array(32).fill(3), epoch: 2n, nonce: 4n, expirySlot: 100n, amount: 75_000_000n };
const tag = instruction => new TextDecoder().decode(instruction.data.slice(0, 8));

test('native funding uses distinct ordinary and protected tags with exact canonical endpoints', async () => {
  const f = await deriveNativeFundingAccounts(a);
  const setup = await prepareVaultTokenAccounts(a);
  const deposit = await depositNativeQuote(a, 100_000_000n);
  const withdrawal = await buildNativeQuoteWithdrawal(a, terms);
  const signed = withdrawal.instruction(new Uint8Array(2420));
  assert.deepEqual([tag(setup), tag(deposit), tag(signed)], ['CFATAS01', 'CFQDEP01', 'CFQWDR01']);
  assert.deepEqual(setup.accounts.slice(5, 9).map(account => account.address), [f.walletBase, f.walletQuote, a.baseUser, a.quoteUser]);
  assert.equal(deposit.accounts[1].role, AccountRole.READONLY);
  assert.equal(signed.accounts[1].role, AccountRole.WRITABLE);
  assert.deepEqual(signed.accounts.slice(5, 7).map(account => account.address), [f.walletQuote, a.quoteUser]);
  assert.equal(deposit.data.length, 16);
  assert.equal(signed.data.length, 2452);
  assert.deepEqual(withdrawal.intent, encodeNativeIntent({ ...terms, operation: 'withdraw', program: publicKey(VAULT_PROGRAM),
    owner: publicKey(a.owner), profile: publicKey(a.profile), source: publicKey(a.quoteUser), destination: publicKey(f.walletQuote),
    inputMint: publicKey(a.quoteMint), outputMint: publicKey(a.quoteMint), market: publicKey(a.market), maxInput: terms.amount, minOutput: terms.amount, maxFee: 0n }));
  assert.throws(() => withdrawal.instruction(new Uint8Array(2419)), /proof length/);
});

test('native funding rejects zero, overflowing and malformed withdrawal terms', async () => {
  for (const amount of [0n, -1n, 1n << 64n]) {
    await assert.rejects(depositNativeQuote(a, amount));
    await assert.rejects(buildNativeQuoteWithdrawal(a, { ...terms, amount }));
  }
  await assert.rejects(buildNativeQuoteWithdrawal(a, { ...terms, deployment: new Uint8Array(32) }));
  await assert.rejects(buildNativeQuoteWithdrawal(a, { ...terms, nonce: -1n }));
  await assert.rejects(buildNativeQuoteWithdrawal(a, { ...terms, epoch: 1n << 64n }));
});
