import { getAddressDecoder, getProgramDerivedAddress, type Address, type Instruction } from '@solana/kit';
import { SYSTEM_PROGRAM, VAULT_PROGRAM } from './native-market.ts';
import { integerBytes, ix, join, publicKey, ro, rw, signer, utf8 } from './native-wire.ts';

type VaultIdentity = { owner: Address; profile: Address };
type Addresses = VaultIdentity & { policy: Address };
type Profile = { deployment: Uint8Array; epoch: bigint };
type Pending = { candidate: Address; eligibleAt: bigint; expiresAt: bigint; epoch: bigint };

export type RecoveryPolicy = {
  backup: Address;
  backupDigest: Uint8Array;
  revision: bigint;
  sequence: bigint;
  pending: Pending | null;
};

export async function deriveRecoveryAccounts(a: VaultIdentity): Promise<Addresses> {
  const [policy] = await getProgramDerivedAddress({
    programAddress: VAULT_PROGRAM, seeds: [utf8('cf-recovery'), publicKey(a.profile)],
  });
  return { ...a, policy };
}

export function decodeRecoveryPolicy(a: Addresses, account: {
  address: Address; programAddress: Address; data: Readonly<Uint8Array>;
}): RecoveryPolicy {
  const { address, programAddress, data } = account;
  const addressAt = (offset: number) => getAddressDecoder().decode(Uint8Array.from(data.slice(offset, offset + 32)));
  if (address !== a.policy || programAddress !== VAULT_PROGRAM || data.length !== 176 ||
      new TextDecoder().decode(data.slice(0, 8)) !== 'CFRECO01' || addressAt(8) !== a.profile) {
    throw new Error('The recovery policy account does not match the selected vault.');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const candidate = addressAt(120);
  return {
    backup: addressAt(40), backupDigest: Uint8Array.from(data.slice(72, 104)),
    revision: view.getBigUint64(104, true), sequence: view.getBigUint64(112, true),
    pending: candidate === SYSTEM_PROGRAM ? null : {
      candidate, eligibleAt: view.getBigUint64(152, true), expiresAt: view.getBigUint64(160, true),
      epoch: BigInt(view.getUint32(168, true)),
    },
  };
}

const ACTIONS = {
  configure: { code: 1, tag: 'CFRCCFG1' },
  request: { code: 2, tag: 'CFRCREQ1' },
  finish: { code: 3, tag: 'CFRCEND1' },
  veto: { code: 4, tag: 'CFRCVTO1' },
} as const;

function authorization(
  action: keyof typeof ACTIONS, a: Addresses, profile: Profile, policy: RecoveryPolicy | null,
  terms: Pick<Pending, 'candidate' | 'eligibleAt' | 'expiresAt'> & { approvalExpiry: bigint },
  accounts: NonNullable<Instruction['accounts']>,
) {
  if (profile.deployment.length !== 32 || !profile.deployment.some(Boolean)) throw new Error('Invalid deployment identifier.');
  const backup = policy?.backup ?? SYSTEM_PROGRAM;
  const revision = policy?.revision ?? 0n;
  const sequence = (policy?.sequence ?? 0n) + (action === 'request' ? 1n : 0n);
  const payload = integerBytes(terms.approvalExpiry, 8);
  const intent = join(
    utf8('counterflow.recovery'), Uint8Array.of(1, ACTIONS[action].code),
    profile.deployment, publicKey(VAULT_PROGRAM), publicKey(a.owner), publicKey(a.profile),
    publicKey(a.policy), publicKey(backup), publicKey(terms.candidate),
    integerBytes(profile.epoch, 8), integerBytes(revision, 8), integerBytes(sequence, 8), payload,
    integerBytes(terms.expiresAt, 8), integerBytes(terms.eligibleAt, 8),
  );
  return { intent, instruction(proof: Uint8Array) {
    if (proof.length !== 2420) throw new Error('Invalid ML-DSA-44 proof length.');
    const args = action === 'request' ? join(payload, integerBytes(terms.expiresAt, 8), proof) : join(payload, proof);
    return ix(VAULT_PROGRAM, ACTIONS[action].tag, accounts, args);
  } };
}

export function configureRecovery(a: Addresses, profile: Profile, policy: RecoveryPolicy | null, candidate: Address, approvalExpiry: bigint) {
  const accounts = [signer(a.owner), rw(a.profile), rw(a.policy), rw(candidate), ro(SYSTEM_PROGRAM)];
  if (policy) accounts.push(rw(policy.backup));
  return authorization('configure', a, profile, policy, { candidate, eligibleAt: 0n, expiresAt: 0n, approvalExpiry }, accounts);
}

export function requestRecovery(a: Addresses, profile: Profile, policy: RecoveryPolicy, candidate: Address, expiresAt: bigint, approvalExpiry: bigint) {
  return authorization('request', a, profile, policy, { candidate, eligibleAt: 0n, expiresAt, approvalExpiry },
    [signer(a.owner), ro(a.profile), rw(a.policy), ro(policy.backup), ro(candidate)]);
}

function currentRequest(profile: Profile, policy: RecoveryPolicy) {
  if (policy.pending?.epoch !== profile.epoch) throw new Error('There is no recovery request for this credential epoch.');
  return policy.pending;
}

export function finishRecovery(a: Addresses, profile: Profile, policy: RecoveryPolicy, approvalExpiry: bigint) {
  const pending = currentRequest(profile, policy);
  return authorization('finish', a, profile, policy, { ...pending, approvalExpiry },
    [signer(a.owner), rw(a.profile), rw(a.policy), ro(policy.backup), rw(pending.candidate)]);
}

export function vetoRecovery(a: Addresses, profile: Profile, policy: RecoveryPolicy, approvalExpiry: bigint) {
  return authorization('veto', a, profile, policy, { ...currentRequest(profile, policy), approvalExpiry },
    [ro(a.profile), rw(a.policy)]);
}

export function clearStaleRecovery(a: Addresses) {
  return ix(VAULT_PROGRAM, 'CFRCCLR1', [ro(a.profile), rw(a.policy)]);
}
