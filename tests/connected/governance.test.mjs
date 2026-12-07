// Governed program upgrade on a real validator. Runs after the indexer check: an upgrade changes the
// program code, and the indexer correctly refuses to project one archive across two code versions.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { createKeyPairSignerFromBytes, generateKeyPairSigner, getAddressDecoder, getCompiledTransactionMessageDecoder, signTransaction } from '@solana/kit';
import { HOOK_PROGRAM, VAULT_PROGRAM, activateProfile, decodeActiveProfile, enrollProfile, enrollmentMessage, prepareProfile, deriveNativeMarketAccounts } from '../../packages/solana/native-market.ts';
import { UpgradeAction, cancelUpgrade, decodeUpgradeProposal, executeUpgrade, governedBufferHash, programDataAddress, proposeUpgrade, upgradeAuthority, upgradeProposalAddress, upgradeSigningBytes } from '../../packages/solana/native-governance.ts';
import { compileNativeV1 } from '../../packages/solana/native-transaction.ts';
import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';

const endpoint = process.env.COUNTERFLOW_RPC;
const governorPath = process.env.COUNTERFLOW_GOVERNOR_KEYPAIR;
const buffer = process.env.COUNTERFLOW_UPGRADE_BUFFER;
const evidencePath = process.env.COUNTERFLOW_GOVERNANCE_EVIDENCE ?? 'target/connected/governance.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hex = bytes => Buffer.from(bytes).toString('hex');
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);

async function raw(method, params) {
  const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

test('program upgrades need the governor ML-DSA proof, wait the timelock, and land only the approved bytes',
  { skip: !(endpoint && governorPath && buffer) && 'governance harness not configured', timeout: 10 * 60_000 }, async () => {
  const genesis = await raw('getGenesisHash', []);
  const rpc = createLocalNativeRpc(endpoint, genesis);
  const evidence = { endpoint, genesis, stages: [], checks: [] };
  const note = (check, detail = {}) => evidence.checks.push({ check, ...detail });
  const governor = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(governorPath, 'utf8'))));
  const outsider = await generateKeyPairSigner();
  for (const who of [governor, outsider]) {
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
    for (let i = 0; i < 120; i++) {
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

  // The governor's own protected profile and ML-DSA-44 credential. Mints are irrelevant to the profile address.
  const a = await deriveNativeMarketAccounts(governor.address, HOOK_PROGRAM, VAULT_PROGRAM);
  const deployment = crypto.getRandomValues(new Uint8Array(32)), credential = ml_dsa44.keygen();
  await stage('governor enrollment', governor, [enrollProfile(a, deployment, credential.publicKey)]);
  for (let row = 0; row < 4; row++) await stage(`governor verifier row ${row + 1}`, governor, [prepareProfile(a)]);
  await stage('governor activation', governor, [activateProfile(a, ml_dsa44.sign(enrollmentMessage(a, deployment, credential.publicKey), credential.secretKey))]);
  const profile = async () => decodeActiveProfile(a, await account(a.profile));

  const target = HOOK_PROGRAM, programData = await programDataAddress(target);
  const before = Buffer.from((await account(programData)).data);
  assert.equal(getAddressDecoder().decode(before.subarray(13, 45)), await upgradeAuthority(), 'the hook upgrade authority is the governance PDA');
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
