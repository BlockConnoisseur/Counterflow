import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { AccountRole, generateKeyPairSigner, getAddressEncoder, getSignatureFromTransaction, getTransactionDecoder, getTransactionEncoder, getCompiledTransactionMessageDecoder, signTransaction } from '@solana/kit';
import { REVIEWED_PUBLIC_DEPLOYMENTS, createNativeWalletClient, verifyNativeDeployment } from '../../packages/solana/native-client.ts';
import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';
import { WalletController } from '../../packages/solana/wallet-controller.ts';
import { VAULT_PROGRAM, HOOK_PROGRAM } from '../../packages/solana/native-market.ts';
import { programDataPin } from '../../packages/solana/program-pin.ts';
import { compileNativeTransaction, signNativeLocalTransaction } from '../../packages/solana/native-transaction.ts';
import { createBrowserNativeReceiptStore } from '../../packages/solana/native-receipt-store.ts';

const encoder = getTransactionEncoder();
const decoder = getTransactionDecoder();
const hash = async bytes => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
const loader = 'BPFLoader2111111111111111111111111111111111';

// This HTTP transport fixture does not execute programs or represent real settlement.
// Its purpose is to test real signing bytes, network failure handling and reconciliation on Windows.
async function fixture(t, versions = ['legacy', 0, 1]) {
  const signer = await generateKeyPairSigner();
  const alternate = await generateKeyPairSigner();
  const accounts = [signer, alternate].map(key => ({ address: key.address, publicKey: Uint8Array.from(getAddressEncoder().encode(key.address)), chains: ['solana:localnet'], features: ['solana:signTransaction'] }));
  const listeners = new Set();
  const wallet = { name: 'Transport fixture wallet', version: '1.0.0', icon: 'data:image/png;base64,', chains: ['solana:localnet'], accounts: [], features: {
    'standard:connect': { async connect() { wallet.accounts = accounts; return { accounts }; } },
    'standard:events': { on(_event, listener) { listeners.add(listener); return () => listeners.delete(listener); } },
    'solana:signTransaction': { supportedTransactionVersions: versions, async signTransaction({ transaction, account, chain }) {
      assert.equal(account, accounts[0]); assert.equal(chain, 'solana:localnet');
      state.signRequests++;
      return [{ signedTransaction: Uint8Array.from(encoder.encode(await signTransaction([signer.keyPair], decoder.decode(transaction)))) }];
    } },
  } };
  const controller = new WalletController({ get: () => [wallet], on: () => () => {} });
  controller.start(); await controller.connect(wallet);
  const code = new Uint8Array([17, 23, 41, 59]);
  const genesis = (await generateKeyPairSigner()).address;
  const state = { signRequests: 0, sent: 0, simulated: [], wires: [], status: 'confirmed', height: 2, dropSend: false, simulationError: null, transactionError: null, changedCode: false, lookupFails: false, onSimulate: undefined, accounts: new Map() };
  let signature;
  const server = createServer(async (request, response) => {
    try {
      let body = ''; for await (const chunk of request) body += chunk;
      const { id, method, params } = JSON.parse(body);
      let result;
      if (method === 'getGenesisHash') result = genesis;
      else if (method === 'getLatestBlockhash') result = { context: { slot: 5 }, value: { blockhash: genesis, lastValidBlockHeight: 100 } };
      else if (method === 'getAccountInfo') {
        const override = state.accounts.get(params[0]);
        result = { context: { slot: 5 }, value: override ?? { owner: loader, executable: true, lamports: 1, rentEpoch: 0,
          data: [Buffer.from(state.changedCode ? [0] : code).toString('base64'), 'base64'] } };
      }
      else if (method === 'getBlockHeight') result = state.height;
      else if (method === 'simulateTransaction') {
        assert.equal(params[1].sigVerify, true); assert.equal(params[1].replaceRecentBlockhash, false);
        state.simulated.push(params[0]);
        state.onSimulate?.();
        result = { context: { slot: 5 }, value: { err: state.simulationError, logs: [], unitsConsumed: 100 } };
      } else if (method === 'sendTransaction') {
        assert.equal(params[1].skipPreflight, false); assert.equal(params[1].maxRetries, 0);
        assert.equal(params[0], state.simulated.at(-1));
        state.sent++; state.wires.push(params[0]);
        signature = getSignatureFromTransaction(decoder.decode(Buffer.from(params[0], 'base64')));
        if (state.dropSend) { request.socket.destroy(); return; }
        result = signature;
      } else if (method === 'getSignatureStatuses') {
        assert.equal(params[1].searchTransactionHistory, true);
        if (state.lookupFails) { response.writeHead(503).end(); return; }
        result = { context: { slot: 6 }, value: [state.status && signature === params[0][0] ? { slot: 6, confirmations: 1, confirmationStatus: state.status, err: state.transactionError } : null] };
      } else throw new Error('Unexpected RPC: ' + method);
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch (error) { response.writeHead(500).end(String(error)); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { controller.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const config = { endpoint: 'http://127.0.0.1:' + server.address().port + '/', genesis, programs: await Promise.all([VAULT_PROGRAM, HOOK_PROGRAM].map(async address => ({ address, loader, dataSha256: await hash(code) }))) };
  const instruction = { programAddress: VAULT_PROGRAM, accounts: [{ address: signer.address, role: AccountRole.WRITABLE_SIGNER }], data: new Uint8Array([...new TextEncoder().encode('CFCREAT1'), ...new Uint8Array(16)]) };
  let saved = [];
  const store = { load: () => structuredClone(saved), save: receipts => { saved = structuredClone(receipts); } };
  return { signer, accounts, controller, wallet, state, config, instruction, store,
    change(properties) { Object.assign(wallet, properties); for (const listener of listeners) listener(properties); },
    client: createNativeWalletClient(controller, store) };
}

test('real Ed25519 wallet approval uses legacy or v0 and confirms only from signature status', async t => {
  for (const version of ['legacy', 0]) {
    const f = await fixture(t, [version]);
    const receipt = await f.client.sendNativeInstructions([f.instruction], f.config, 'Creator claim');
    assert.equal(receipt.status, 'confirmed'); assert.equal(receipt.version, version);
    assert.equal(f.state.sent, 1); assert.ok(receipt.wireBytes <= 1232);
    const tx = decoder.decode(Buffer.from(f.state.wires[0], 'base64'));
    assert.equal(getCompiledTransactionMessageDecoder().decode(tx.messageBytes).version, version);
    const key = await crypto.subtle.importKey('raw', f.accounts[0].publicKey, 'Ed25519', false, ['verify']);
    assert.equal(await crypto.subtle.verify('Ed25519', key, tx.signatures[f.signer.address], tx.messageBytes), true);
    const restored = createNativeWalletClient(f.controller, f.store);
    assert.equal(restored.receipts[0].signature, receipt.signature);
    f.state.status = 'finalized';
    assert.equal((await restored.reconcile(receipt.signature)).status, 'finalized');
  }
});

test('preflight success never fabricates confirmation; unknown sends reconcile without a duplicate send', async t => {
  const f = await fixture(t);
  f.state.dropSend = true; f.state.status = null;
  const pending = await f.client.sendNativeInstructions([f.instruction], f.config);
  assert.equal(pending.status, 'submission-unknown'); assert.equal(f.state.sent, 1);
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], f.config), /Reconcile the pending/);
  f.state.lookupFails = true;
  assert.equal((await f.client.reconcile(pending.signature)).status, 'submission-unknown');
  f.state.lookupFails = false; f.state.status = 'confirmed';
  assert.equal((await f.client.reconcile(pending.signature)).status, 'confirmed');
  assert.equal(f.state.sent, 1);
});

test('a stale tab imports pending receipts before signing and retains other tabs receipts when saving', async t => {
  const f = await fixture(t);
  const stale = createNativeWalletClient(f.controller, f.store);
  f.state.dropSend = true; f.state.status = null;
  const pending = await f.client.sendNativeInstructions([f.instruction], f.config);
  await assert.rejects(stale.sendNativeInstructions([f.instruction], f.config), /Reconcile the pending/);
  assert.equal(f.state.signRequests, 1);
  const otherSignature = '2'.repeat(88);
  f.store.save([...f.store.load(), { ...pending, signature: otherSignature, label: 'Other tab operation' }]);
  f.state.dropSend = false; f.state.status = 'finalized';
  await f.client.reconcile(pending.signature);
  assert.equal(f.store.load().length, 2);
  stale.refresh();
  assert.equal(stale.receipts.find(item => item.signature === pending.signature).status, 'finalized');
  assert.ok(stale.receipts.some(item => item.signature === otherSignature));
});

test('browser receipt journal preserves concurrent signatures, finality and legacy history', async t => {
  const f = await fixture(t);
  const receipt = await f.client.sendNativeInstructions([f.instruction], f.config);
  const values = new Map([['counterflow.native-receipts.v1', JSON.stringify([receipt])]]);
  const storage = { get length() { return values.size; }, key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const first = createBrowserNativeReceiptStore(storage);
  const second = createBrowserNativeReceiptStore(storage);
  const alternate = { ...receipt, signature: '2'.repeat(88) };
  first.save([{ ...receipt, status: 'finalized', checkedAt: receipt.createdAt + 100 }]);
  second.save([alternate, { ...receipt, status: 'submission-unknown', checkedAt: receipt.createdAt + 200 }]);
  const restored = createNativeWalletClient(f.controller, first);
  assert.equal(restored.receipts.length, 2);
  assert.equal(restored.receipts.find(item => item.signature === receipt.signature).status, 'finalized');
  assert.equal(restored.receipts.find(item => item.signature === alternate.signature).status, 'confirmed');
  const events = [];
  restored.subscribe(receipts => events.push(receipts));
  second.save([{ ...alternate, status: 'finalized', checkedAt: receipt.createdAt + 300 }]);
  restored.refresh();
  assert.equal(events.at(-1).find(item => item.signature === alternate.signature).status, 'finalized');
  const oldPending = { ...receipt, signature: '3'.repeat(88), status: 'submission-unknown', createdAt: 1 };
  first.save([oldPending]);
  for (let i = 0; i < 40; i++) first.save([{ ...receipt, signature: '4'.repeat(86) + String.fromCharCode(65 + Math.floor(i / 20)) + '123456789ABCDEFGHJKLM'[i % 20], status: 'finalized', createdAt: receipt.createdAt + 1000 + i }]);
  restored.refresh();
  assert.ok(restored.receipts.some(item => item.signature === oldPending.signature));
  assert.equal(restored.receipts.filter(item => item.status === 'finalized').length, 30);
  assert.equal(values.size, 32); // Thirty terminal keys, one unresolved key and the legacy array.
});

test('pending receipts from another tab block after wallet approval and during preflight', async t => {
  for (const during of ['approval', 'preflight']) {
    const f = await fixture(t);
    const publishOtherPending = () => f.store.save([...f.store.load(), {
      signature: '2'.repeat(88), owner: f.signer.address, label: 'Other tab deposit',
      status: 'submission-unknown', version: 'legacy', wireBytes: 200, lastValidBlockHeight: '100',
      createdAt: Date.now(), configuration: f.config,
    }]);
    if (during === 'approval') {
      const original = f.wallet.features['solana:signTransaction'].signTransaction;
      f.wallet.features['solana:signTransaction'].signTransaction = async input => {
        const signed = await original(input); publishOtherPending(); return signed;
      };
    } else f.state.onSimulate = publishOtherPending;
    await assert.rejects(f.client.sendNativeInstructions([f.instruction], f.config), /Reconcile the pending/);
    assert.equal(f.state.sent, 0);
    assert.equal(f.client.receipts.find(item => item.signature === '2'.repeat(88)).status, 'submission-unknown');
    if (during === 'preflight') assert.equal(f.client.receipts.find(item => item.signature !== '2'.repeat(88)).status, 'not-submitted');
  }
});

test('failed preflight, transaction failure and expiry remain separate outcomes', async t => {
  const preflight = await fixture(t);
  preflight.state.simulationError = { InstructionError: [0, 'Custom'] };
  assert.equal((await preflight.client.sendNativeInstructions([preflight.instruction], preflight.config)).status, 'simulation-failed');
  assert.equal(preflight.state.sent, 0);
  const failed = await fixture(t);
  failed.state.transactionError = { InstructionError: [0, 'Custom'] };
  assert.equal((await failed.client.sendNativeInstructions([failed.instruction], failed.config)).status, 'failed');
  const expired = await fixture(t);
  expired.state.status = null;
  const receipt = await expired.client.sendNativeInstructions([expired.instruction], expired.config);
  expired.state.height = 101;
  assert.equal((await expired.client.reconcile(receipt.signature)).status, 'expired');
  assert.equal(expired.state.sent, 1);
});

test('account/capability changes during wallet approval or preflight invalidate sending', async t => {
  const f = await fixture(t);
  const original = f.wallet.features['solana:signTransaction'].signTransaction;
  f.wallet.features['solana:signTransaction'].signTransaction = async input => {
    const signed = await original(input); f.change({ accounts: [f.accounts[1]] }); return signed;
  };
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], f.config), /changed during approval/);
  assert.equal(f.state.sent, 0);
  const g = await fixture(t);
  g.state.onSimulate = () => g.change({ features: { ...g.wallet.features } });
  await assert.rejects(g.client.sendNativeInstructions([g.instruction], g.config), /capabilities changed/);
  assert.equal(g.state.sent, 0); assert.equal(g.client.receipts[0].status, 'not-submitted');
});

test('deployment, endpoint, size and receipt persistence gates fail before submission', async t => {
  const f = await fixture(t);
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], { ...f.config, endpoint: 'https://api.mainnet-beta.solana.com' }), /loopback/);
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], { ...f.config, genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' }), /public cluster/i);
  // Public clusters: only devnet has a reviewed deployment, and only with its exact pins.
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], { ...f.config, genesis: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' }), /no reviewed/);
  const devnet = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], { ...f.config, genesis: devnet, endpoint: 'https://api.devnet.solana.com/' }), /exact reviewed program pins/);
  const pinned = { ...f.config, genesis: devnet, endpoint: 'https://api.devnet.solana.com/', programs: REVIEWED_PUBLIC_DEPLOYMENTS[devnet] };
  const tampered = pinned.programs.map((p, i) => i ? p : { ...p, programData: { ...p.programData, codeSha256: '0'.repeat(64) } });
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], { ...pinned, programs: tampered }), /exact reviewed program pins/);
  assert.throws(() => createLocalNativeRpc('https://api.devnet.solana.com/', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'), /reviewed public endpoint/);
  assert.throws(() => createLocalNativeRpc('https://devnet.example.com/', devnet), /reviewed public endpoint/);
  assert.throws(() => createLocalNativeRpc('http://api.devnet.solana.com/', devnet), /reviewed public endpoint/);
  assert.ok(createLocalNativeRpc('https://api.devnet.solana.com/', devnet));
  f.state.changedCode = true;
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], f.config), /identity does not match/);
  assert.equal(f.state.signRequests, 0);
  f.state.changedCode = false;
  await assert.rejects(f.client.sendNativeInstructions([{ ...f.instruction, data: new Uint8Array([...f.instruction.data, ...new Uint8Array(2420)]) }], f.config), /1,232-byte/);
  await assert.rejects(f.client.sendNativeInstructions([f.instruction], { ...f.config, transactionVersions: [1] }), /v1 evidence/);
  const blocked = createNativeWalletClient(f.controller, { load: () => [], save() { throw new Error('storage blocked'); } });
  await assert.rejects(blocked.sendNativeInstructions([f.instruction], f.config), /Receipt storage failed/);
  assert.equal(f.state.sent, 0);
});

test('wallet cannot change the approved message or forge its returned signature', async t => {
  const f = await fixture(t);
  const tx = compileNativeTransaction(f.signer.address, [f.instruction], { blockhash: f.config.genesis, lastValidBlockHeight: 100n }, 'legacy');
  const altered = compileNativeTransaction(f.signer.address, [{ ...f.instruction, data: new Uint8Array([...f.instruction.data.slice(0, -1), 9]) }], { blockhash: f.config.genesis, lastValidBlockHeight: 100n }, 'legacy');
  f.wallet.features['solana:signTransaction'].signTransaction = async () => [{ signedTransaction: Uint8Array.from(encoder.encode(await signTransaction([f.signer.keyPair], altered))) }];
  await assert.rejects(signNativeLocalTransaction(f.wallet, f.accounts[0], tx, ['legacy']), /changed the approved transaction/);
  const signed = await signTransaction([f.signer.keyPair], tx);
  const forged = Uint8Array.from(signed.signatures[f.signer.address]); forged[0] ^= 1;
  f.wallet.features['solana:signTransaction'].signTransaction = async () => [{ signedTransaction: Uint8Array.from(encoder.encode({ ...signed, signatures: { [f.signer.address]: forged } })) }];
  await assert.rejects(signNativeLocalTransaction(f.wallet, f.accounts[0], tx, ['legacy']), /invalid signature/);
});

test('protected payloads stay v1-only and require explicit wallet and runtime capability', async t => {
  const f = await fixture(t, [1]);
  const protectedInstruction = { ...f.instruction, data: new Uint8Array([...new TextEncoder().encode('CFACT002'), ...new Uint8Array(2420)]) };
  await assert.rejects(f.client.sendNativeInstructions([protectedInstruction], f.config), /no compatible transaction version/);
  const config = { ...f.config, transactionVersions: [1], v1RuntimeEvidence: 'Transport fixture only; not runtime execution evidence.' };
  const receipt = await f.client.sendNativeInstructions([protectedInstruction], config);
  assert.equal(receipt.version, 1); assert.equal(receipt.status, 'confirmed');
  assert.ok(receipt.wireBytes > 1232 && receipt.wireBytes <= 4096);
  assert.equal(getCompiledTransactionMessageDecoder().decode(decoder.decode(Buffer.from(f.state.wires[0], 'base64')).messageBytes).version, 1);
  const g = await fixture(t, ['legacy', 0]);
  await assert.rejects(g.client.sendNativeInstructions([protectedInstruction], g.config), /Protected native operations require v1/);
  await assert.rejects(g.client.sendNativeInstructions([protectedInstruction], { ...g.config, transactionVersions: [1], v1RuntimeEvidence: 'fixture' }), /no compatible transaction version/);
  assert.equal(g.state.signRequests, 0); assert.equal(g.state.sent, 0);
});

test('expiry, code replacement and disconnect while approving stop the exact signed transaction', async t => {
  for (const scenario of ['expiry', 'code', 'disconnect']) {
    const f = await fixture(t);
    const original = f.wallet.features['solana:signTransaction'].signTransaction;
    f.wallet.features['solana:signTransaction'].signTransaction = async input => {
      const signed = await original(input);
      if (scenario === 'expiry') f.state.height = 101;
      if (scenario === 'code') f.state.changedCode = true;
      if (scenario === 'disconnect') await f.controller.disconnect();
      return signed;
    };
    await assert.rejects(f.client.sendNativeInstructions([f.instruction], f.config), /expired|identity does not match|capabilities changed/);
    assert.equal(f.state.sent, 0); assert.equal(f.state.simulated.length, 0);
  }
});

test('upgradeable deployment gate pins the executable pointer, the upgrade authority and the code', async t => {
  const f = await fixture(t);
  const upgradeableLoader = 'BPFLoaderUpgradeab1e11111111111111111111111';
  const codeAddress = (await generateKeyPairSigner()).address, authority = (await generateKeyPairSigner()).address;
  const pointer = new Uint8Array([2, 0, 0, 0, ...getAddressEncoder().encode(codeAddress)]);
  // state 3 | slot 7 | Some(authority) | ELF | padding
  const code = new Uint8Array([3, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, 1, ...getAddressEncoder().encode(authority), 11, 22, 33, 0, 0]);
  const set = bytes => f.state.accounts.set(codeAddress, { owner: upgradeableLoader, executable: false, lamports: 1, rentEpoch: 0, data: [Buffer.from(bytes).toString('base64'), 'base64'] });
  f.state.accounts.set(VAULT_PROGRAM, { owner: upgradeableLoader, executable: true, lamports: 1, rentEpoch: 0, data: [Buffer.from(pointer).toString('base64'), 'base64'] });
  set(code);
  const pin = await programDataPin(code);
  assert.equal(pin.authority, authority);
  const config = { ...f.config, programs: [{ address: VAULT_PROGRAM, loader: upgradeableLoader, dataSha256: await hash(pointer), programData: { address: codeAddress, ...pin } }, f.config.programs[1]] };
  assert.equal(await (await verifyNativeDeployment(config)).blockHeight(), 2n);
  // Anyone can extend a program: a new deployment slot and more zero padding. The pin still holds.
  const extended = new Uint8Array(code.length + 10_240); extended.set(code); extended[4] = 99;
  set(extended);
  assert.equal(await (await verifyNativeDeployment(config)).blockHeight(), 2n);
  // Changed code, a changed authority and a removed authority are all refused.
  const changedCode = Uint8Array.from(code); changedCode[46] = 23;
  const changedAuthority = Uint8Array.from(code); changedAuthority[20] ^= 1;
  const noAuthority = Uint8Array.from(code); noAuthority[12] = 0;
  const appended = new Uint8Array([...code, 5]);
  for (const bytes of [changedCode, changedAuthority, noAuthority, appended, code.slice(0, 44)]) {
    set(bytes);
    await assert.rejects(verifyNativeDeployment(config), /code or upgrade authority changed/);
  }
  set(code);
  await assert.rejects(verifyNativeDeployment({ ...config, programs: [{ ...config.programs[0], programData: { ...config.programs[0].programData, authority: null } }, config.programs[1]] }), /code or upgrade authority changed/);
  await assert.rejects(verifyNativeDeployment({ ...config, programs: [config.programs[0]] }), /both the native vault and transfer-hook/);
  assert.equal(f.state.signRequests, 0); assert.equal(f.state.sent, 0);
});

test('reconcile rebroadcasts the identical signed bytes while unconfirmed, without a new approval', async t => {
  const f = await fixture(t);
  f.state.status = null;
  let saved = [];
  const store = { load: () => structuredClone(saved), save(receipts) { saved = structuredClone(receipts); } };
  const client = createNativeWalletClient(f.controller, store);
  const receipt = await client.sendNativeInstructions([f.instruction], f.config);
  assert.equal(receipt.status, 'submission-unknown');
  const sentBefore = f.state.sent;
  assert.equal(sentBefore, 1, 'no immediate resend');
  assert.equal((await client.reconcile(receipt.signature)).status, 'submission-unknown');
  assert.equal(f.state.sent, sentBefore, 'no resend within the rebroadcast interval');
  saved = saved.map(r => ({ ...r, createdAt: r.createdAt - 5_000, broadcastAt: undefined }));
  client.refresh();
  assert.equal((await client.reconcile(receipt.signature)).status, 'submission-unknown');
  assert.equal(f.state.sent, sentBefore + 1);
  assert.equal(f.state.wires.at(-1), f.state.wires[0]);
  assert.equal(f.state.signRequests, 1);
  // Stored bytes that do not carry this signature are discarded on restore and never broadcast.
  saved = saved.map(r => ({ ...r, broadcastAt: undefined, createdAt: r.createdAt - 5_000, wire: Buffer.from(new Uint8Array(64)).toString('base64') }));
  const restored = createNativeWalletClient(f.controller, store);
  assert.equal(restored.receipts[0].wire, undefined);
  const sentRestored = f.state.sent;
  await restored.reconcile(receipt.signature);
  assert.equal(f.state.sent, sentRestored);
  f.state.status = 'confirmed';
  assert.equal((await restored.reconcile(receipt.signature)).status, 'confirmed');
});

test('a saved pre-send signature survives later storage failure without a duplicate approval', async t => {
  const f = await fixture(t);
  let saved = [], writes = 0;
  const store = { load: () => structuredClone(saved), save(receipts) { if (++writes > 1) throw new Error('storage became unavailable'); saved = structuredClone(receipts); } };
  const client = createNativeWalletClient(f.controller, store);
  const receipt = await client.sendNativeInstructions([f.instruction], f.config);
  assert.equal(receipt.status, 'confirmed'); assert.match(receipt.persistenceWarning, /could not be saved/);
  const restored = createNativeWalletClient(f.controller, store);
  assert.equal(restored.receipts[0].signature, receipt.signature); assert.equal(restored.receipts[0].status, 'submission-unknown');
  assert.equal((await restored.reconcile(receipt.signature)).status, 'confirmed');
  assert.equal(f.state.sent, 1); assert.equal(f.state.signRequests, 1);
});
