import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, signTransaction, AccountRole } from '@solana/kit';
import { TurnkeyWallet } from '../../packages/solana/turnkey-wallet.ts';
import { compileNativeTransaction, signNativeLocalTransaction } from '../../packages/solana/native-transaction.ts';
import { VAULT_PROGRAM } from '../../packages/solana/native-market.ts';

async function setup(version = 0) {
  const signer = await generateKeyPairSigner();
  const tx = compileNativeTransaction(signer.address, [{ programAddress: VAULT_PROGRAM, accounts: [{ address: signer.address, role: AccountRole.WRITABLE_SIGNER }], data: new TextEncoder().encode('CFCREAT1') }], { blockhash: VAULT_PROGRAM, lastValidBlockHeight: 100n }, version);
  let approve = async () => {}, sign = async (_owner, hex) => {
    const wire = Buffer.from(hex, 'hex');
    return Buffer.from(getTransactionEncoder().encode(await signTransaction([signer.keyPair], getTransactionDecoder().decode(wire)))).toString('hex');
  };
  const wallet = new TurnkeyWallet({ approve: (...args) => approve(...args), sign: (...args) => sign(...args), logout: async () => {} });
  wallet.setAccounts([{ address: signer.address }]);
  return { wallet, signer, tx, setApprove(fn) { approve = fn; }, setSign(fn) { sign = fn; } };
}
test('Turnkey signs the exact reviewed full-wire legacy, v0 and v1 transaction', async () => {
  for (const version of ['legacy', 0, 1]) {
    const { wallet, tx } = await setup(version);
    const signed = await signNativeLocalTransaction(wallet, wallet.accounts[0], tx, [version]);
    assert.deepEqual(signed.messageBytes, tx.messageBytes);
  }
});
test('Turnkey cancels before signing after account/session change during approval', async () => {
  const { wallet, tx, setApprove, setSign } = await setup();
  let signed = false;
  setApprove(async () => wallet.setAccounts([])); setSign(async () => { signed = true; return ''; });
  await assert.rejects(signNativeLocalTransaction(wallet, wallet.accounts[0], tx, [0]), /session or account changed/);
  assert.equal(signed, false);
});
test('Turnkey rejects malformed remote signature and overlapping approvals', async () => {
  const { wallet, tx, setSign, setApprove } = await setup();
  setSign(async () => '00');
  await assert.rejects(signNativeLocalTransaction(wallet, wallet.accounts[0], tx, [0]), /invalid signed transaction/);
  let release;
  setApprove(() => new Promise(resolve => { release = resolve; }));
  const first = signNativeLocalTransaction(wallet, wallet.accounts[0], tx, [0]);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(signNativeLocalTransaction(wallet, wallet.accounts[0], tx, [0]), /one Turnkey transaction/);
  release(); await assert.rejects(first, /invalid signed transaction/);
});
test('Turnkey never exposes signing on public networks', async () => {
  const { wallet, tx } = await setup();
  await assert.rejects(wallet.features['solana:signTransaction'].signTransaction({ account: wallet.accounts[0], chain: 'solana:mainnet', transaction: getTransactionEncoder().encode(tx) }), /only signs/);
});
test('Turnkey signs only for its configured cluster and re-issues accounts when the cluster changes', async () => {
  const { wallet, tx } = await setup(0);
  const changes = [];
  wallet.features['standard:events'].on('change', change => changes.push(change));
  const before = wallet.accounts[0];
  wallet.setChain('solana:devnet');
  assert.deepEqual(wallet.chains, ['solana:devnet']);
  assert.deepEqual(wallet.accounts[0].chains, ['solana:devnet']);
  assert.equal(changes.length, 1);
  await assert.rejects(signNativeLocalTransaction(wallet, before, tx, [0]), /must support solana:localnet/);
  await assert.rejects(signNativeLocalTransaction(wallet, wallet.accounts[0], tx, [0]), /must support solana:localnet/);
  const signed = await signNativeLocalTransaction(wallet, wallet.accounts[0], tx, [0], 'solana:devnet');
  assert.deepEqual(signed.messageBytes, tx.messageBytes);
});
