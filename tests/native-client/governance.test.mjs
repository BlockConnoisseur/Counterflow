import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSigner, getAddressEncoder } from '@solana/kit';
import { HOOK_PROGRAM, VAULT_PROGRAM } from '../../packages/solana/native-market.ts';
import { LOADER_V3, UpgradeAction, executeUpgrade, governedBufferHash, proposeUpgrade, upgradeAuthority, upgradeSigningBytes } from '../../packages/solana/native-governance.ts';

const enc = getAddressEncoder();
test('upgrade intent bytes follow the Rust UpgradeIntent layout exactly', async () => {
  const governor = (await generateKeyPairSigner()).address, buffer = (await generateKeyPairSigner()).address;
  const deployment = new Uint8Array(32).fill(9), hash = new Uint8Array(32).fill(7);
  const bytes = await upgradeSigningBytes(governor, { deployment, epoch: 3n, nonce: 258n }, UpgradeAction.Upgrade, HOOK_PROGRAM, buffer, hash);
  const domain = 'counterflow.upgrade'.length;
  assert.equal(bytes.length, domain + 2 + 7 * 32 + 4 + 8);
  assert.equal(new TextDecoder().decode(bytes.slice(0, domain)), 'counterflow.upgrade');
  assert.deepEqual([...bytes.slice(domain, domain + 2)], [1, 1]);
  const ids = domain + 2;
  assert.deepEqual(bytes.slice(ids, ids + 32), deployment);
  assert.deepEqual(bytes.slice(ids + 32, ids + 64), Uint8Array.from(enc.encode(VAULT_PROGRAM)));
  assert.deepEqual(bytes.slice(ids + 64, ids + 96), Uint8Array.from(enc.encode(governor)));
  assert.deepEqual(bytes.slice(ids + 128, ids + 160), Uint8Array.from(enc.encode(HOOK_PROGRAM)));
  assert.deepEqual(bytes.slice(ids + 160, ids + 192), Uint8Array.from(enc.encode(buffer)));
  assert.deepEqual(bytes.slice(ids + 192, ids + 224), hash);
  assert.deepEqual([...bytes.slice(ids + 224)], [3, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0]);
});

test('governance refuses foreign targets, wrong proofs and buffers not owned by the governance PDA', async () => {
  const someone = (await generateKeyPairSigner()).address;
  await assert.rejects(upgradeSigningBytes(someone, { deployment: new Uint8Array(32), epoch: 0n, nonce: 0n }, UpgradeAction.Upgrade, someone, someone, new Uint8Array(32)), /only upgrade/);
  await assert.rejects(proposeUpgrade(someone, UpgradeAction.Upgrade, VAULT_PROGRAM, someone, new Uint8Array(64)), /ML-DSA-44/);
  await assert.rejects(proposeUpgrade(someone, UpgradeAction.Finalize, VAULT_PROGRAM, someone, new Uint8Array(2420)), /target as its buffer/);
  await assert.rejects(executeUpgrade(someone, someone, someone, someone), /only upgrade/);
  const header = (authority) => Uint8Array.from([1, 0, 0, 0, 1, ...enc.encode(authority), 0xaa]);
  await assert.rejects(governedBufferHash({ address: someone, programAddress: LOADER_V3, data: header(someone) }), /governance PDA/);
  const hash = await governedBufferHash({ address: someone, programAddress: LOADER_V3, data: header(await upgradeAuthority()) });
  assert.equal(hash.length, 32);
});

test('multisig approvals carry the buffer, and proposals decode their approval state', async () => {
  const { approveUpgrade, decodeUpgradeProposal, extendProgramData, programDataAddress, upgradeProposalAddress, upgradeShortfall } = await import('../../packages/solana/native-governance.ts');
  const governor = (await generateKeyPairSigner()).address, buffer = (await generateKeyPairSigner()).address;
  await assert.rejects(approveUpgrade(governor, HOOK_PROGRAM, buffer, new Uint8Array(64)), /ML-DSA-44/);
  await assert.rejects(approveUpgrade(governor, governor, buffer, new Uint8Array(2420)), /only upgrade/);
  const approval = await approveUpgrade(governor, HOOK_PROGRAM, buffer, new Uint8Array(2420));
  assert.equal(new TextDecoder().decode(approval.data.slice(0, 8)), 'CFUPGA01');
  assert.deepEqual(approval.accounts.map(a => a.address), [governor, approval.accounts[1].address, await upgradeProposalAddress(HOOK_PROGRAM, buffer), buffer]);
  const data = new Uint8Array(123);
  data.set(new TextEncoder().encode('CFUPG002')); data[8] = 1;
  data.set(enc.encode(HOOK_PROGRAM), 9); data.set(enc.encode(buffer), 41);
  new DataView(data.buffer).setBigUint64(105, 2n ** 64n - 1n, true); data[113] = 0; data[114] = 0b001;
  new DataView(data.buffer).setBigUint64(115, 777n, true);
  const pending = decodeUpgradeProposal({ address: buffer, programAddress: VAULT_PROGRAM, data });
  assert.equal(pending.dueSlot, null); assert.equal(pending.approvalCount, 1); assert.equal(pending.openedSlot, 777n);
  new DataView(data.buffer).setBigUint64(105, 900n, true); data[114] = 0b101;
  const due = decodeUpgradeProposal({ address: buffer, programAddress: VAULT_PROGRAM, data });
  assert.equal(due.dueSlot, 900n); assert.equal(due.approvalCount, 2);
  assert.throws(() => decodeUpgradeProposal({ address: buffer, programAddress: VAULT_PROGRAM, data: data.slice(0, 115) }), /Not a Counterflow/);
  // Growing a program is a separate top-level loader instruction (index 6), never part of execution.
  assert.equal(upgradeShortfall(1045, 1037), 0); assert.equal(upgradeShortfall(1045, 1038), 1);
  await assert.rejects(extendProgramData(governor, HOOK_PROGRAM, 100), /at least 10,240/);
  await assert.rejects(extendProgramData(governor, governor, 10_240), /only upgrade/);
  const extend = await extendProgramData(governor, HOOK_PROGRAM, 20_480);
  assert.equal(extend.programAddress, LOADER_V3);
  assert.deepEqual([...extend.data], [6, 0, 0, 0, 0, 0x50, 0, 0]);
  assert.deepEqual(extend.accounts.map(a => a.address).slice(0, 2), [await programDataAddress(HOOK_PROGRAM), HOOK_PROGRAM]);
  assert.equal(extend.accounts[3].address, governor);
});
