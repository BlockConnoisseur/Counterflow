import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSigner } from '@solana/kit';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { createLocalCredential, credentialBinding, credentialDeployment, parseEncryptedCredential, unlockLocalCredential } from '../../packages/solana/local-credential.ts';
import { NativeCredentialSession } from '../../apps/web/src/native-security.ts';

const passphrase = 'a separate credential passphrase for tests';
async function binding() { return credentialBinding((await generateKeyPairSigner()).address, (await generateKeyPairSigner()).address); }
function storage() { const values = new Map(); return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }; }

test('encrypted seed backup roundtrips and produces real ML-DSA44 proofs without storing a secret', async () => {
  const context = await binding(), first = await createLocalCredential(context, passphrase);
  const json = JSON.stringify(first.envelope);
  assert.equal(Buffer.from(first.envelope.ciphertext, 'base64').length, 48);
  assert.equal(first.envelope.iterations, 600000);
  assert.ok(!json.includes(passphrase) && !json.includes('secretKey') && !json.includes('seed'));
  const message = new TextEncoder().encode('counterflow bound authorization fixture');
  const proof = first.credential.sign(message);
  assert.equal(proof.length, 2420); assert.equal(ml_dsa44.verify(proof, message, first.credential.publicKey), true);
  first.credential.lock(); assert.throws(() => first.credential.sign(message), /Unlock/);
  const restored = await unlockLocalCredential(JSON.parse(json), context, passphrase);
  assert.equal(ml_dsa44.verify(restored.sign(message), message, restored.publicKey), true);
  assert.deepEqual(restored.publicKey, first.credential.publicKey); restored.lock();
  const second = await createLocalCredential(context, passphrase);
  assert.notEqual(second.envelope.salt, first.envelope.salt); assert.notEqual(second.envelope.iv, first.envelope.iv); second.credential.lock();
});

test('wrong passphrase, authenticated metadata/ciphertext tampering and foreign wallet/genesis backups fail closed', async () => {
  const context = await binding(), created = await createLocalCredential(context, passphrase); created.credential.lock();
  await assert.rejects(unlockLocalCredential(created.envelope, context, 'another sufficiently long passphrase'), /Could not unlock/);
  for (const field of ['salt', 'iv', 'publicKey', 'ciphertext']) {
    const damaged = structuredClone(created.envelope), bytes = Buffer.from(damaged[field], 'base64'); bytes[0] ^= 1; damaged[field] = bytes.toString('base64');
    await assert.rejects(unlockLocalCredential(damaged, context, passphrase), /Could not unlock/);
  }
  await assert.rejects(parseEncryptedCredential(created.envelope, await binding()), /another wallet/);
  const otherGenesis = await credentialBinding(context.owner, (await generateKeyPairSigner()).address);
  await assert.rejects(parseEncryptedCredential(created.envelope, otherGenesis), /another wallet/);
  await assert.rejects(parseEncryptedCredential({ ...created.envelope, iterations: 1 }, context), /another wallet/);
  await assert.rejects(createLocalCredential(context, 'short'), /12/);
});

test('session persists only encrypted bytes, aborts outstanding leases, and rejects unlock finishing after a lock', async () => {
  const disk = storage(), session = new NativeCredentialSession(disk), context = await binding();
  await session.configure(context); await session.create(passphrase);
  const lease = session.lease(), backup = session.exportBackup();
  assert.equal(session.getSnapshot().unlocked, true); assert.equal(disk.values.size, 1);
  assert.ok([...disk.values.values()].every(value => !value.includes(passphrase) && !value.includes('secretKey')));
  session.lock(); assert.equal(lease.signal.aborted, true); assert.throws(lease.assert, /locked/);
  const unlocking = session.unlock(passphrase); session.lock();
  await assert.rejects(unlocking, /locked while approval/); assert.equal(session.getSnapshot().unlocked, false);
  await session.importBackup(backup, passphrase); assert.equal(session.getSnapshot().unlocked, true);
  const prior = session.lease(); await session.configure(await binding());
  assert.equal(prior.signal.aborted, true); assert.equal(session.getSnapshot().unlocked, false); assert.equal(session.getSnapshot().envelope, undefined);
});

test('failed storage cannot activate a generated credential; import rejects the wrong on-chain key', async () => {
  const context = await binding(), blocked = new NativeCredentialSession({ getItem: () => null, setItem() { throw new Error('storage denied'); } });
  await blocked.configure(context); await assert.rejects(blocked.create(passphrase), /storage denied/);
  assert.equal(blocked.getSnapshot().unlocked, false); assert.throws(() => blocked.lease(), /Unlock/);
  const created = await createLocalCredential(context, passphrase); created.credential.lock();
  const session = new NativeCredentialSession(storage()); await session.configure(context);
  await assert.rejects(session.importBackup(JSON.stringify(created.envelope), passphrase, new Uint8Array(1312)), /does not match the on-chain/);
  const deployment = await credentialDeployment(context.genesis);
  assert.equal(deployment.length, 32); assert.notDeepEqual(deployment, new TextEncoder().encode(context.genesis));
});
