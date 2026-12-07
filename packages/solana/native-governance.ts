import { address, getAddressDecoder, getProgramDerivedAddress, type Address, type ReadonlyUint8Array } from '@solana/kit';
import { HOOK_PROGRAM, SYSTEM_PROGRAM, VAULT_PROGRAM } from './native-market.ts';
import { integerBytes, ix, join, publicKey, ro, rw, signer, utf8 } from './native-wire.ts';

/**
 * Program governance (vault `governance.rs`). Both programs' upgrade authority is a vault PDA.
 * One compiled governor proposes with its ML-DSA key; other governors approve the same intent with
 * theirs. Once the compiled threshold is met, a timelock starts. A due proposal can be executed by
 * anyone, and only to the exact buffer bytes that were approved. Any one governor can cancel.
 * A proposal lapses after its lifetime. Execution never grows the program: when the approved ELF
 * needs more room, send `extendProgramData` first and execute in a later slot.
 */
export const LOADER_V3 = address('BPFLoaderUpgradeab1e11111111111111111111111');
export const RENT_SYSVAR = address('SysvarRent111111111111111111111111111111111');
export const CLOCK_SYSVAR = address('SysvarC1ock11111111111111111111111111111111');
export const UpgradeAction = { Upgrade: 1, Cancel: 2, Finalize: 3 } as const;
export type UpgradeAction = typeof UpgradeAction[keyof typeof UpgradeAction];
type Account = { address: Address; programAddress: Address; data: ReadonlyUint8Array };

const profileOf = async (owner: Address) => (await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-profile'), publicKey(owner)] }))[0];
export const upgradeAuthority = async () => (await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-upgrade-authority')] }))[0];
export const programDataAddress = async (program: Address) => (await getProgramDerivedAddress({ programAddress: LOADER_V3, seeds: [publicKey(program)] }))[0];
export const upgradeProposalAddress = async (target: Address, buffer: Address) =>
  (await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-upgrade'), publicKey(target), publicKey(buffer)] }))[0];

const checkTarget = (target: Address) => {
  if (target !== VAULT_PROGRAM && target !== HOOK_PROGRAM) throw new Error('Governance can only upgrade the Counterflow vault or transfer hook.');
};

/** SHA-256 of the full buffer account data, checked to name the governance PDA as its authority. */
export async function governedBufferHash(buffer: Account) {
  const authority = await upgradeAuthority(), d = buffer.data;
  if (buffer.programAddress !== LOADER_V3 || d.length <= 37 || d[0] !== 1 || d[1] || d[2] || d[3] || d[4] !== 1 ||
    getAddressDecoder().decode(Uint8Array.from(d.slice(5, 37))) !== authority) {
    throw new Error('The buffer must be a loader buffer whose authority is the governance PDA.');
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(d)));
}

/** Bytes the governor's ML-DSA-44 key signs (`counterflow.upgrade`). */
export async function upgradeSigningBytes(governor: Address, profile: { deployment: Uint8Array; epoch: bigint; nonce: bigint },
  action: UpgradeAction, target: Address, buffer: Address, bufferHash: Uint8Array) {
  checkTarget(target);
  if (profile.deployment.length !== 32 || bufferHash.length !== 32) throw new Error('Invalid upgrade intent.');
  return join(utf8('counterflow.upgrade'), Uint8Array.of(1, action), profile.deployment, publicKey(VAULT_PROGRAM), publicKey(governor),
    publicKey(await profileOf(governor)), publicKey(target), publicKey(buffer), bufferHash, integerBytes(profile.epoch, 4), integerBytes(profile.nonce, 8));
}

/** Upgrade: `buffer` is the loader buffer. Finalize (make immutable): pass the target as the buffer. */
export async function proposeUpgrade(governor: Address, action: typeof UpgradeAction.Upgrade | typeof UpgradeAction.Finalize, target: Address, buffer: Address, proof: Uint8Array) {
  checkTarget(target);
  if (proof.length !== 2420) throw new Error('Governance requires the governor ML-DSA-44 signature.');
  if (action === UpgradeAction.Finalize && buffer !== target) throw new Error('A finalize proposal names the target as its buffer.');
  return ix(VAULT_PROGRAM, 'CFUPGP01', [signer(governor), rw(await profileOf(governor)), ro(target), ro(buffer),
    rw(await upgradeProposalAddress(target, buffer)), ro(SYSTEM_PROGRAM)], join(Uint8Array.of(action), proof));
}

/** A second (or later) governor approves an open proposal. It signs the same intent as the proposer. */
export async function approveUpgrade(governor: Address, target: Address, buffer: Address, proof: Uint8Array) {
  checkTarget(target);
  if (proof.length !== 2420) throw new Error('Governance requires the governor ML-DSA-44 signature.');
  return ix(VAULT_PROGRAM, 'CFUPGA01', [signer(governor), rw(await profileOf(governor)), rw(await upgradeProposalAddress(target, buffer)), ro(buffer)], proof);
}

export async function cancelUpgrade(governor: Address, target: Address, buffer: Address, proof: Uint8Array) {
  if (proof.length !== 2420) throw new Error('Governance requires the governor ML-DSA-44 signature.');
  return ix(VAULT_PROGRAM, 'CFUPGC01', [signer(governor), rw(await profileOf(governor)), rw(await upgradeProposalAddress(target, buffer))], proof);
}

/** `proposer` is the governor that opened the proposal; it receives the buffer and proposal rent. */
export async function executeUpgrade(executor: Address, proposer: Address, target: Address, buffer: Address) {
  checkTarget(target);
  return ix(VAULT_PROGRAM, 'CFUPGX01', [signer(executor), rw(proposer), rw(await upgradeProposalAddress(target, buffer)),
    ro(await upgradeAuthority()), rw(await programDataAddress(target)), rw(target), rw(buffer),
    ro(RENT_SYSVAR), ro(CLOCK_SYSVAR), ro(SYSTEM_PROGRAM), ro(LOADER_V3)]);
}

/**
 * The loader's own top-level `ExtendProgram` (anyone may pay for it). The loader refuses an upgrade
 * in the slot of an extension, and programs cannot call this instruction, so it is a separate
 * transaction before `executeUpgrade`. Extensions are at least 10,240 bytes.
 */
export async function extendProgramData(payer: Address, target: Address, additionalBytes: number) {
  checkTarget(target);
  if (!Number.isInteger(additionalBytes) || additionalBytes < 10_240) throw new Error('The loader extends a program by at least 10,240 bytes.');
  const data = new Uint8Array(8), view = new DataView(data.buffer);
  view.setUint32(0, 6, true); view.setUint32(4, additionalBytes, true);
  return { programAddress: LOADER_V3, data, accounts: [rw(await programDataAddress(target)), rw(target), ro(SYSTEM_PROGRAM), signer(payer)] };
}

/** Bytes the program-data account still lacks for this buffer (0 when it already fits). */
export const upgradeShortfall = (programDataLength: number, bufferLength: number) => Math.max(0, bufferLength - 37 + 45 - programDataLength);

export function decodeUpgradeProposal(account: Account) {
  const d = account.data;
  if (account.programAddress !== VAULT_PROGRAM || d.length !== 123 || new TextDecoder().decode(d.slice(0, 8)) !== 'CFUPG002') {
    throw new Error('Not a Counterflow upgrade proposal.');
  }
  const key = (offset: number) => getAddressDecoder().decode(Uint8Array.from(d.slice(offset, offset + 32)));
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength), due = view.getBigUint64(105, true);
  const approvals = d[114];
  return { action: d[8] as UpgradeAction, target: key(9), buffer: key(41), bufferHash: Uint8Array.from(d.slice(73, 105)),
    // null until the threshold is met: the timelock has not started.
    dueSlot: due === 2n ** 64n - 1n ? null : due, proposerIndex: d[113], approvals, openedSlot: view.getBigUint64(115, true),
    approvalCount: [...approvals.toString(2)].filter(bit => bit === '1').length };
}
