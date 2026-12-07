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
import { UpgradeAction, approveUpgrade, cancelUpgrade, extendProgramData, upgradeShortfall, decodeUpgradeProposal, executeUpgrade, governedBufferHash, programDataAddress, proposeUpgrade, upgradeAuthority, upgradeProposalAddress, upgradeSigningBytes } from '../../packages/solana/native-governance.ts';
import { compileNativeV1 } from '../../packages/solana/native-transaction.ts';
import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';

const endpoint = process.env.COUNTERFLOW_RPC;
// M-of-N: every compiled governor's keypair, in compiled order, and the compiled threshold.
const governorPaths = (process.env.COUNTERFLOW_GOVERNOR_KEYPAIRS ?? process.env.COUNTERFLOW_GOVERNOR_KEYPAIR ?? '').split(',').filter(Boolean);
const threshold = Number(process.env.COUNTERFLOW_UPGRADE_THRESHOLD ?? 1);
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

test('program upgrades need M-of-N governor ML-DSA approvals, wait the timelock, and land only the approved bytes',
  { skip: !(endpoint && governorPaths.length && buffer) && 'governance harness not configured', timeout: 20 * 60_000 }, async t => {
  const genesis = await raw('getGenesisHash', []);
  const rpc = createLocalNativeRpc(endpoint, genesis);
  const evidence = { endpoint, genesis, stages: [], checks: [] };
  const note = (check, detail = {}) => evidence.checks.push({ check, ...detail });
  assert.ok(threshold >= 1 && threshold <= governorPaths.length, 'threshold must fit the governor list');
  const governors = await Promise.all(governorPaths.map(path => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))))));
  const governor = governors[0];
  const outsider = await generateKeyPairSigner();
  const funder = funderPath && await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(funderPath, 'utf8'))));
  if (!funder) for (const who of [...governors, outsider]) {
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
    await stage('fund governors and executor', funder, [...governors, outsider].map(who =>
      getTransferSolInstruction({ source: funder, destination: who.address, amount: who === outsider ? 50_000_000n : 300_000_000n })));
    t.after(async () => {
      for (const who of [...governors, outsider]) {
        try {
          const left = BigInt((await raw('getBalance', [who.address, { commitment: 'confirmed' }])).value) - 5_000n;
          if (left > 0n) await stage('return leftover SOL', who, [getTransferSolInstruction({ source: who, destination: funder.address, amount: left })]);
        } catch (error) { console.error('leftover return failed for', who.address, error.message); }
      }
    });
  }

  // Each governor's own protected profile and ML-DSA-44 credential. Mints are irrelevant to the profile address.
  const identity = identityPath ? (existsSync(identityPath) ? JSON.parse(readFileSync(identityPath, 'utf8')) : { genesis, deployment: hex(randomBytes(32)), seeds: {} }) : null;
  if (identity) assert.equal(identity.genesis, genesis, 'COUNTERFLOW_IDENTITY_STATE belongs to another cluster');
  const deployment = identity ? Uint8Array.from(Buffer.from(identity.deployment, 'hex')) : crypto.getRandomValues(new Uint8Array(32));
  const members = [];
  for (const [index, signer] of governors.entries()) {
    const slot = index === 0 ? 'governor' : `governor${index + 1}`;
    if (identity && !identity.seeds[slot]) {
      identity.seeds[slot] = { owner: signer.address, seed: hex(randomBytes(32)) };
      writeFileSync(identityPath, JSON.stringify(identity, null, 2), { mode: 0o600 });
    }
    if (identity) assert.equal(identity.seeds[slot].owner, signer.address, `identity state belongs to another ${slot}`);
    const accounts = await deriveNativeMarketAccounts(signer.address, HOOK_PROGRAM, VAULT_PROGRAM);
    const credential = identity ? ml_dsa44.keygen(Uint8Array.from(Buffer.from(identity.seeds[slot].seed, 'hex'))) : ml_dsa44.keygen();
    const existing = await rpc.account(accounts.profile);
    if (existing) {
      const active = decodeActiveProfile(accounts, existing);
      assert.deepEqual(active.deployment, deployment, `${slot} profile is bound to another deployment id`);
      assert.deepEqual(Uint8Array.from(existing.data.slice(88, 88 + 1312)), Uint8Array.from(credential.publicKey), `${slot} profile holds a different ML-DSA key`);
      note(`${slot} profile reused`, { profile: accounts.profile });
    } else {
      await stage(`${slot} enrollment`, signer, [enrollProfile(accounts, deployment, credential.publicKey)]);
      for (let row = 0; row < 4; row++) await stage(`${slot} verifier row ${row + 1}`, signer, [prepareProfile(accounts)]);
      await stage(`${slot} activation`, signer, [activateProfile(accounts, ml_dsa44.sign(enrollmentMessage(accounts, deployment, credential.publicKey), credential.secretKey))]);
    }
    members.push({ signer, credential, profile: async () => decodeActiveProfile(accounts, await account(accounts.profile)) });
  }
  const credential = members[0].credential, profile = members[0].profile;

  const target = process.env.COUNTERFLOW_UPGRADE_TARGET === 'vault' ? VAULT_PROGRAM : HOOK_PROGRAM, programData = await programDataAddress(target);
  const before = Buffer.from((await account(programData)).data);
  assert.equal(getAddressDecoder().decode(before.subarray(13, 45)), await upgradeAuthority(), 'the target upgrade authority is the governance PDA');
  const deployedSlot = before.readBigUInt64LE(4);
  const hash = await governedBufferHash(await account(buffer));
  const bufferBytes = Buffer.from((await account(buffer)).data).subarray(37);
  const intentFor = async (action, buf, digest, member = members[0]) => upgradeSigningBytes(member.signer.address, await member.profile(), action, target, buf, digest);

  const intent = await intentFor(UpgradeAction.Upgrade, buffer, hash);
  await rejected('upgrade proposal with a forged ML-DSA proof (valid Ed25519)', governor,
    [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, ml_dsa44.keygen().secretKey))], 6);
  await rejected('upgrade proposal by a non-governor signer', outsider,
    [await proposeUpgrade(outsider.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, credential.secretKey))]);
  const finalizeIntent = await intentFor(UpgradeAction.Finalize, target, new Uint8Array(32));
  await rejected('a finalize proof presented as an upgrade proof', governor,
    [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(finalizeIntent, credential.secretKey))], 6);
  await stage('governed upgrade proposal (ML-DSA)', governor, [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, credential.secretKey))]);
  let proposal = decodeUpgradeProposal(await account(await upgradeProposalAddress(target, buffer)));
  assert.deepEqual(proposal.bufferHash, hash);
  assert.equal(proposal.approvalCount, 1, 'the proposal counts as the proposer approval');
  await rejected('replaying the consumed upgrade proof', governor,
    [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, credential.secretKey))]);

  // Multisig: below the threshold nothing is due, a governor cannot approve twice, and an
  // approval needs that governor's own ML-DSA key.
  if (threshold > 1) {
    assert.equal(proposal.dueSlot, null, 'the timelock waits for the threshold');
    await rejected('execution below the approval threshold', outsider, [await executeUpgrade(outsider.address, governor.address, target, buffer)], 133);
    await rejected('the proposer approving again', governor,
      [await approveUpgrade(governor.address, target, buffer, ml_dsa44.sign(await intentFor(UpgradeAction.Upgrade, buffer, hash), credential.secretKey))], 132);
    const second = members[1];
    await rejected('an approval with a forged ML-DSA proof (valid Ed25519)', second.signer,
      [await approveUpgrade(second.signer.address, target, buffer, ml_dsa44.sign(await intentFor(UpgradeAction.Upgrade, buffer, hash, second), ml_dsa44.keygen().secretKey))], 6);
    await rejected('an approval signed with another governor ML-DSA key', second.signer,
      [await approveUpgrade(second.signer.address, target, buffer, ml_dsa44.sign(await intentFor(UpgradeAction.Upgrade, buffer, hash, second), credential.secretKey))], 6);
    await rejected('an approval by a non-governor signer', outsider,
      [await approveUpgrade(outsider.address, target, buffer, ml_dsa44.sign(await intentFor(UpgradeAction.Upgrade, buffer, hash, second), second.credential.secretKey))]);
    for (const member of members.slice(1, threshold)) {
      const approval = ml_dsa44.sign(await intentFor(UpgradeAction.Upgrade, buffer, hash, member), member.credential.secretKey);
      await stage(`governor approval (ML-DSA, ${member.signer.address.slice(0, 6)})`, member.signer, [await approveUpgrade(member.signer.address, target, buffer, approval)]);
    }
    proposal = decodeUpgradeProposal(await account(await upgradeProposalAddress(target, buffer)));
    assert.equal(proposal.approvalCount, threshold);
    assert.ok(proposal.dueSlot !== null, 'meeting the threshold starts the timelock');
    note('multisig threshold met', { threshold, governors: governors.length, dueSlot: proposal.dueSlot });
  }

  // A finalize proposal, then a cancel: forged cancel rejected, genuine cancel closes it.
  const finalize = await intentFor(UpgradeAction.Finalize, target, new Uint8Array(32));
  await stage('finalize proposal (ML-DSA)', governor, [await proposeUpgrade(governor.address, UpgradeAction.Finalize, target, target, ml_dsa44.sign(finalize, credential.secretKey))]);
  // Any one governor can veto: the last governor cancels a proposal it never approved.
  const vetoer = members[members.length - 1];
  const cancel = await intentFor(UpgradeAction.Cancel, target, new Uint8Array(32), vetoer);
  await rejected('cancel with a forged ML-DSA proof (valid Ed25519)', vetoer.signer,
    [await cancelUpgrade(vetoer.signer.address, target, target, ml_dsa44.sign(cancel, ml_dsa44.keygen().secretKey))], 6);
  await stage('finalize proposal cancelled (ML-DSA veto)', vetoer.signer, [await cancelUpgrade(vetoer.signer.address, target, target, ml_dsa44.sign(cancel, vetoer.credential.secretKey))]);
  assert.equal(await rpc.account(await upgradeProposalAddress(target, target)), null, 'the cancelled proposal is closed');

  await rejected('upgrade execution before the timelock', outsider, [await executeUpgrade(outsider.address, governor.address, target, buffer)], 130);
  note('upgrade proposal recorded', { dueSlot: proposal.dueSlot, bufferHash: hex(hash) });
  while ((await slot()) < proposal.dueSlot) await sleep(1000);
  // A larger ELF: execution never extends the program. Anyone pays for the loader's own
  // ExtendProgram first; the loader then refuses an upgrade until a later slot.
  const shortfall = upgradeShortfall(before.length, (await account(buffer)).data.length);
  if (process.env.COUNTERFLOW_EXPECT_GROWTH) assert.ok(shortfall > 0, 'this run must exercise a growing upgrade');
  if (shortfall > 0) {
    await rejected('executing a larger program before extending it', outsider, [await executeUpgrade(outsider.address, governor.address, target, buffer)], 134);
    await stage('program data extended (permissionless loader instruction)', outsider, [await extendProgramData(outsider.address, target, Math.max(shortfall, 10_240))]);
    const extended = Buffer.from((await account(programData)).data);
    assert.ok(extended.length >= before.length + shortfall, 'program data grew');
    assert.equal(getAddressDecoder().decode(extended.subarray(13, 45)), await upgradeAuthority(), 'extending leaves the upgrade authority with governance');
    const extendedAt = extended.readBigUInt64LE(4);
    while ((await slot()) <= extendedAt) await sleep(400);
    note('program data extended before execution', { shortfall, extendedAt });
  }
  // Permissionless once due: an unrelated account executes, and only the approved bytes can land.
  await stage('governed upgrade execution (permissionless)', outsider, [await executeUpgrade(outsider.address, governor.address, target, buffer)]);
  const after = Buffer.from((await account(programData)).data);
  assert.ok(after.readBigUInt64LE(4) > deployedSlot, 'program data records the new deployment slot');
  assert.deepEqual(after.subarray(45, 45 + bufferBytes.length), bufferBytes, 'the program now holds exactly the approved bytes');
  assert.equal(getAddressDecoder().decode(after.subarray(13, 45)), await upgradeAuthority(), 'authority stays with governance');
  assert.equal(await rpc.account(buffer), null, 'the loader consumed the approved buffer');
  assert.equal(await rpc.account(await upgradeProposalAddress(target, buffer)), null, 'the executed proposal is closed');
  note('governed upgrade executed', { target, deployedSlot, upgradedSlot: after.readBigUInt64LE(4) });
  writeFileSync(evidencePath, JSON.stringify(evidence, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
});
