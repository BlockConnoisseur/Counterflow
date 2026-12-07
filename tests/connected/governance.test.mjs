// Governed program upgrade on a real validator. Runs after the indexer check: an upgrade changes the
// program code, and the indexer correctly refuses to project one archive across two code versions.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { getTransferSolInstruction } from '@solana-program/system';
import test from 'node:test';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { createKeyPairSignerFromBytes, generateKeyPairSigner, getBase64EncodedWireTransaction, getAddressDecoder, getCompiledTransactionMessageDecoder, signTransaction } from '@solana/kit';
import { HOOK_PROGRAM, VAULT_PROGRAM, activateProfile, decodeActiveProfile, enrollProfile, enrollmentMessage, prepareProfile, deriveNativeMarketAccounts } from '../../packages/solana/native-market.ts';
import { UpgradeAction, cancelUpgrade, decodeUpgradeProposal, executeUpgrade, governedBufferHash, programDataAddress, proposeUpgrade, upgradeAuthority, upgradeProposalAddress, upgradeSigningBytes } from '../../packages/solana/native-governance.ts';
import { compileNativeV1 } from '../../packages/solana/native-transaction.ts';
import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';

const endpoint = process.env.COUNTERFLOW_RPC;
const governorPath = process.env.COUNTERFLOW_GOVERNOR_KEYPAIR;
const buffer = process.env.COUNTERFLOW_UPGRADE_BUFFER;
const evidencePath = process.env.COUNTERFLOW_GOVERNANCE_EVIDENCE ?? 'target/connected/governance.json';
// Public clusters: a funder pays instead of the faucet, and the governor's ML-DSA seed and deployment id
// persist (COUNTERFLOW_IDENTITY_STATE) so its profile is never stranded by a failed run.
const funderPath = process.env.COUNTERFLOW_FUNDER_KEYPAIR;
const identityPath = process.env.COUNTERFLOW_IDENTITY_STATE;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hex = bytes => Buffer.from(bytes).toString('hex');
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);

async function raw(method, params) {
  let response;
  for (let attempt = 0; ; attempt++) {
    response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    // A 429 is the gateway refusing the request; resending identical signed bytes is safe.
    if (response.status !== 429 || attempt >= 6) break;
    await sleep(500 * 2 ** attempt);
  }
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

test('program upgrades need the governor ML-DSA proof, wait the timelock, and land only the approved bytes',
  { skip: !(endpoint && governorPath && buffer) && 'governance harness not configured', timeout: 20 * 60_000 }, async t => {
  const genesis = await raw('getGenesisHash', []);
  const rpc = createLocalNativeRpc(endpoint, genesis);
  const evidence = { endpoint, genesis, stages: [], checks: [] };
  const note = (check, detail = {}) => evidence.checks.push({ check, ...detail });
  const governor = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(governorPath, 'utf8'))));
  const outsider = await generateKeyPairSigner();
  const funder = funderPath && await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(funderPath, 'utf8'))));
  if (!funder) for (const who of [governor, outsider]) {
    const signature = await raw('requestAirdrop', [who.address, 5_000_000_000, { commitment: 'confirmed' }]);
    for (let i = 0; i < 60 && !(await raw('getSignatureStatuses', [[signature]])).value[0]?.confirmationStatus; i++) await sleep(500);
  }
  const slot = async () => BigInt(await raw('getSlot', [{ commitment: 'confirmed' }]));
  const account = async address => { const value = await rpc.account(address); assert.ok(value, `${address} missing`); return value; };
  const sign = async (payer, instructions) => signTransaction([payer.keyPair], compileNativeV1(payer.address, instructions, await rpc.lifetime()));
  async function stage(name, payer, instructions) {
    const signed = await sign(payer, instructions);
    assert.equal(getCompiledTransactionMessageDecoder().decode(signed.messageBytes).version, 1);
    const receipt = await rpc.submit(signed);
    assert.notEqual(receipt.status, 'simulation-failed', `${name}: ${json(receipt.simulation?.err)}\n${receipt.simulation?.logs?.join('\n')}`);
    // Public RPCs drop packets: rebroadcast the identical signed bytes while unconfirmed (one signature executes at most once).
    const wire = getBase64EncodedWireTransaction(signed);
    for (let i = 0; i < 240; i++) {
      if (i % 4 === 3) await raw('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]).catch(() => {});
      const status = await rpc.status(receipt.signature);
      if (status?.err) assert.fail(`${name}: ${json(status.err)}`);
      if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') { evidence.stages.push({ name, signature: receipt.signature }); return; }
      await sleep(500);
    }
    assert.fail(`${name}: not confirmed`);
  }
  async function rejected(name, payer, instructions, code) {
    const result = await rpc.submit(await sign(payer, instructions));
    assert.equal(result.status, 'simulation-failed', `${name} must fail preflight`);
    if (code !== undefined) assert.deepEqual(result.simulation.err, { InstructionError: [0n, { Custom: BigInt(code) }] }, name);
    note(`rejected: ${name}`, { err: json(result.simulation.err) });
  }

  if (funder) {
    await stage('fund governor and executor', funder, [governor, outsider].map(who =>
      getTransferSolInstruction({ source: funder, destination: who.address, amount: who === governor ? 300_000_000n : 50_000_000n })));
    t.after(async () => {
      for (const who of [governor, outsider]) {
        try {
          const left = BigInt((await raw('getBalance', [who.address, { commitment: 'confirmed' }])).value) - 5_000n;
          if (left > 0n) await stage('return leftover SOL', who, [getTransferSolInstruction({ source: who, destination: funder.address, amount: left })]);
        } catch (error) { console.error('leftover return failed for', who.address, error.message); }
      }
    });
  }

  // The governor's own protected profile and ML-DSA-44 credential. Mints are irrelevant to the profile address.
  const a = await deriveNativeMarketAccounts(governor.address, HOOK_PROGRAM, VAULT_PROGRAM);
  const identity = identityPath ? (existsSync(identityPath) ? JSON.parse(readFileSync(identityPath, 'utf8')) : { genesis, deployment: hex(randomBytes(32)), seeds: {} }) : null;
  if (identity) assert.equal(identity.genesis, genesis, 'COUNTERFLOW_IDENTITY_STATE belongs to another cluster');
  if (identity && !identity.seeds.governor) {
    identity.seeds.governor = { owner: governor.address, seed: hex(randomBytes(32)) };
    writeFileSync(identityPath, JSON.stringify(identity, null, 2), { mode: 0o600 });
  }
  if (identity) assert.equal(identity.seeds.governor.owner, governor.address, 'identity state belongs to another governor');
  const deployment = identity ? Uint8Array.from(Buffer.from(identity.deployment, 'hex')) : crypto.getRandomValues(new Uint8Array(32));
  const credential = identity ? ml_dsa44.keygen(Uint8Array.from(Buffer.from(identity.seeds.governor.seed, 'hex'))) : ml_dsa44.keygen();
  const existing = await rpc.account(a.profile);
  if (existing) {
    const active = decodeActiveProfile(a, existing);
    assert.deepEqual(active.deployment, deployment, 'governor profile is bound to another deployment id');
    assert.deepEqual(Uint8Array.from(existing.data.slice(88, 88 + 1312)), Uint8Array.from(credential.publicKey), 'governor profile holds a different ML-DSA key');
    note('governor profile reused', { profile: a.profile });
  } else {
    await stage('governor enrollment', governor, [enrollProfile(a, deployment, credential.publicKey)]);
    for (let row = 0; row < 4; row++) await stage(`governor verifier row ${row + 1}`, governor, [prepareProfile(a)]);
    await stage('governor activation', governor, [activateProfile(a, ml_dsa44.sign(enrollmentMessage(a, deployment, credential.publicKey), credential.secretKey))]);
  }
  const profile = async () => decodeActiveProfile(a, await account(a.profile));

  const target = process.env.COUNTERFLOW_UPGRADE_TARGET === 'vault' ? VAULT_PROGRAM : HOOK_PROGRAM, programData = await programDataAddress(target);
  const before = Buffer.from((await account(programData)).data);
  assert.equal(getAddressDecoder().decode(before.subarray(13, 45)), await upgradeAuthority(), 'the target upgrade authority is the governance PDA');
  const deployedSlot = before.readBigUInt64LE(4);
  const hash = await governedBufferHash(await account(buffer));
  const intentFor = async (action, buf, digest) => upgradeSigningBytes(governor.address, await profile(), action, target, buf, digest);

  const intent = await intentFor(UpgradeAction.Upgrade, buffer, hash);
  await rejected('upgrade proposal with a forged ML-DSA proof (valid Ed25519)', governor,
    [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, ml_dsa44.keygen().secretKey))], 6);
  await rejected('upgrade proposal by a non-governor signer', outsider,
    [await proposeUpgrade(outsider.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, credential.secretKey))]);
  const finalizeIntent = await intentFor(UpgradeAction.Finalize, target, new Uint8Array(32));
  await rejected('a finalize proof presented as an upgrade proof', governor,
    [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(finalizeIntent, credential.secretKey))], 6);
  await stage('governed upgrade proposal (ML-DSA)', governor, [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, credential.secretKey))]);
  const proposal = decodeUpgradeProposal(await account(await upgradeProposalAddress(target, buffer)));
  assert.deepEqual(proposal.bufferHash, hash);
  await rejected('replaying the consumed upgrade proof', governor,
    [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, credential.secretKey))]);

  // A finalize proposal, then a cancel: forged cancel rejected, genuine cancel closes it.
  const finalize = await intentFor(UpgradeAction.Finalize, target, new Uint8Array(32));
  await stage('finalize proposal (ML-DSA)', governor, [await proposeUpgrade(governor.address, UpgradeAction.Finalize, target, target, ml_dsa44.sign(finalize, credential.secretKey))]);
  const cancel = await intentFor(UpgradeAction.Cancel, target, new Uint8Array(32));
  await rejected('cancel with a forged ML-DSA proof (valid Ed25519)', governor,
    [await cancelUpgrade(governor.address, target, target, ml_dsa44.sign(cancel, ml_dsa44.keygen().secretKey))], 6);
  await stage('finalize proposal cancelled (ML-DSA)', governor, [await cancelUpgrade(governor.address, target, target, ml_dsa44.sign(cancel, credential.secretKey))]);
  assert.equal(await rpc.account(await upgradeProposalAddress(target, target)), null, 'the cancelled proposal is closed');

  await rejected('upgrade execution before the timelock', outsider, [await executeUpgrade(outsider.address, governor.address, target, buffer)], 130);
  note('upgrade proposal recorded', { dueSlot: proposal.dueSlot, bufferHash: hex(hash) });
  while ((await slot()) < proposal.dueSlot) await sleep(1000);
  // Permissionless once due: an unrelated account executes, and only the approved bytes can land.
  await stage('governed upgrade execution (permissionless)', outsider, [await executeUpgrade(outsider.address, governor.address, target, buffer)]);
  const after = Buffer.from((await account(programData)).data);
  assert.ok(after.readBigUInt64LE(4) > deployedSlot, 'program data records the new deployment slot');
  assert.equal(getAddressDecoder().decode(after.subarray(13, 45)), await upgradeAuthority(), 'authority stays with governance');
  assert.equal(await rpc.account(buffer), null, 'the loader consumed the approved buffer');
  assert.equal(await rpc.account(await upgradeProposalAddress(target, buffer)), null, 'the executed proposal is closed');
  note('governed upgrade executed', { target, deployedSlot, upgradedSlot: after.readBigUInt64LE(4) });
  writeFileSync(evidencePath, JSON.stringify(evidence, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
});
