import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSigner, getAddressEncoder } from '@solana/kit';
import { WalletController } from '../../packages/solana/wallet-controller.ts';

export async function walletFixture() {
  const keys = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
  const accounts = keys.map(key => ({ address: key.address, publicKey: Uint8Array.from(getAddressEncoder().encode(key.address)),
    chains: ['solana:localnet', 'solana:mainnet'], features: ['solana:signTransaction'] }));
  const events = new Set();
  const registryEvents = { register: new Set(), unregister: new Set() };
  const wallet = {
    name: 'Lifecycle test wallet', version: '1.0.0', icon: 'data:image/png;base64,', accounts: [],
    chains: ['solana:localnet', 'solana:mainnet'],
    features: {
      'standard:connect': { version: '1.0.0', async connect() { wallet.accounts = accounts; return { accounts }; } },
      'standard:disconnect': { version: '1.0.0', async disconnect() { wallet.accounts = []; for (const listener of events) listener({ accounts: [] }); } },
      'standard:events': { version: '1.0.0', on(name, listener) { assert.equal(name, 'change'); events.add(listener); return () => events.delete(listener); } },
      'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0, 1], async signTransaction() { throw new Error('Not used in lifecycle tests'); } },
    },
  };
  let registered = [wallet];
  const registry = { get: () => registered, on(name, listener) { registryEvents[name].add(listener); return () => registryEvents[name].delete(listener); } };
  const controller = new WalletController(registry);
  controller.start();
  return { keys, accounts, wallet, controller, events, registryEvents,
    change(properties) { Object.assign(wallet, properties); for (const listener of [...events]) listener(properties); },
    unregister() { registered = []; for (const listener of registryEvents.unregister) listener(wallet); },
  };
}

test('wallet lifecycle follows authorized accounts, supported chains and capabilities without inferring an active network', async () => {
  const f = await walletFixture();
  assert.equal(f.controller.state.connected, null);
  await f.controller.connect(f.wallet);
  assert.equal(f.controller.state.connected.address, f.accounts[0].address);
  assert.deepEqual(f.controller.state.connected.chains, ['solana:localnet', 'solana:mainnet']);
  assert.equal(f.controller.state.connected.nativeLocalReady, true);
  const captured = f.controller.capture();
  f.controller.selectAccount(f.accounts[1].address);
  assert.throws(captured.assertCurrent, /changed/);
  assert.equal(f.controller.state.connected.address, f.accounts[1].address);
  f.change({ accounts: [f.accounts[0]] });
  assert.equal(f.controller.state.connected.address, f.accounts[0].address);
  f.change({ chains: ['solana:mainnet'] });
  assert.equal(f.controller.state.connected.nativeLocalReady, false);
  const features = { ...f.wallet.features, 'solana:signTransaction': { ...f.wallet.features['solana:signTransaction'], supportedTransactionVersions: [0] } };
  f.change({ features });
  assert.deepEqual(f.controller.state.connected.supportedTransactionVersions, [0]);
  f.change({ accounts: [] });
  assert.equal(f.controller.state.connected, null);
  assert.equal(f.events.size, 0);
  f.controller.stop();
  assert.equal(f.registryEvents.register.size, 0);
});

test('disconnect and provider removal invalidate pending approvals and remove subscriptions', async () => {
  const f = await walletFixture();
  let complete;
  f.wallet.features['standard:connect'].connect = () => new Promise(resolve => { complete = resolve; });
  const pending = f.controller.connect(f.wallet);
  await assert.rejects(f.controller.connect(f.wallet), /already in progress/);
  await f.controller.disconnect();
  f.wallet.accounts = f.accounts;
  complete({ accounts: f.accounts });
  await assert.rejects(pending, /changed while approval/);
  assert.equal(f.controller.state.connected, null);
  f.wallet.features['standard:connect'].connect = async () => ({ accounts: f.accounts });
  await f.controller.connect(f.wallet);
  const capture = f.controller.capture();
  f.unregister();
  assert.equal(f.controller.state.connected, null);
  assert.throws(capture.assertCurrent, /changed/);
  assert.equal(f.events.size, 0);
  f.controller.stop();
});

test('rejected connection, malformed public keys and disconnect failure do not fabricate success', async () => {
  const f = await walletFixture();
  f.wallet.features['standard:connect'].connect = async () => { throw new Error('User rejected'); };
  await assert.rejects(f.controller.connect(f.wallet), /User rejected/);
  assert.equal(f.controller.state.connected, null);
  assert.equal(f.controller.state.busy, false);
  f.wallet.features['standard:connect'].connect = async () => {
    f.wallet.accounts = [{ ...f.accounts[0], publicKey: new Uint8Array(32) }];
    return { accounts: f.wallet.accounts };
  };
  await assert.rejects(f.controller.connect(f.wallet), /valid Solana account/);
  assert.equal(f.controller.state.connected, null);
  f.wallet.features['standard:connect'].connect = async () => { f.wallet.accounts = f.accounts; return { accounts: f.accounts }; };
  await f.controller.connect(f.wallet);
  f.wallet.features['standard:disconnect'].disconnect = async () => { throw new Error('Extension unavailable'); };
  await assert.rejects(f.controller.disconnect(), /Extension unavailable/);
  assert.equal(f.controller.state.connected.address, f.accounts[0].address);
  assert.match(f.controller.state.error, /could not disconnect/);
  f.controller.stop();
});

test('readiness follows the genesis-derived deployment chain, not any chain the wallet lists', async () => {
  const { chainForGenesis } = await import('../../packages/solana/native-transaction.ts');
  assert.equal(chainForGenesis('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'), 'solana:devnet');
  assert.equal(chainForGenesis('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'), 'solana:mainnet');
  assert.equal(chainForGenesis('11111111111111111111111111111111'), 'solana:localnet');
  const f = await walletFixture();
  await f.controller.connect(f.wallet);
  assert.equal(f.controller.state.connected.nativeLocalReady, true);
  f.controller.setTargetChain('solana:devnet');
  assert.equal(f.controller.state.connected.nativeLocalReady, false);
  assert.equal(f.controller.state.connected.protectedNativeReady, false);
  f.controller.setTargetChain('solana:mainnet');
  assert.equal(f.controller.state.connected.protectedNativeReady, true);
  assert.throws(() => f.controller.setTargetChain('devnet'), /Invalid Solana chain/);
});
