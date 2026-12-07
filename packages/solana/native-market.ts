import { AccountRole, address, getAddressDecoder, getProgramDerivedAddress, type Address, type ReadonlyUint8Array } from '@solana/kit';
import { GRADUATION_RESERVE, type CurveState } from '../protocol/curve.ts';
import { allocateFees } from '../protocol/fees.ts';
import { encodeNativeIntent, type NativeIntent } from '../protocol/native-intent.ts';
import { integerBytes, ix, join, publicKey, ro, rw, signer, utf8 } from './native-wire.ts';
import { VAULT_PROGRAM_ID, HOOK_PROGRAM_ID } from './program-identities.ts';

export const VAULT_PROGRAM = address(VAULT_PROGRAM_ID);
export const HOOK_PROGRAM = address(HOOK_PROGRAM_ID);
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const TOKEN_2022_PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const ASSOCIATED_TOKEN = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

async function derive(programAddress: Address, domain: string, ...accounts: Address[]) {
  const [derived] = await getProgramDerivedAddress({ programAddress, seeds: [utf8(domain), ...accounts.map(publicKey)] });
  return derived;
}

export async function associatedToken(owner: Address, mint: Address, tokenProgram: Address) {
  const [account] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN, seeds: [owner, tokenProgram, mint].map(publicKey),
  });
  return account;
}

export async function deriveNativeMarketAccounts(owner: Address, baseMint: Address, quoteMint: Address) {
  const [profile, market, extra, policy] = await Promise.all([
    derive(VAULT_PROGRAM, 'cf-profile', owner),
    derive(VAULT_PROGRAM, 'cf-market', baseMint, quoteMint),
    derive(HOOK_PROGRAM, 'extra-account-metas', baseMint),
    derive(HOOK_PROGRAM, 'mint-policy', baseMint),
  ]);
  const [baseUser, quoteUser, baseVault, quoteVault] = await Promise.all([
    associatedToken(profile, baseMint, TOKEN_2022_PROGRAM),
    associatedToken(profile, quoteMint, TOKEN_PROGRAM),
    associatedToken(market, baseMint, TOKEN_2022_PROGRAM),
    associatedToken(market, quoteMint, TOKEN_PROGRAM),
  ]);
  const [buyPermit, sellPermit] = await Promise.all([
    derive(VAULT_PROGRAM, 'transfer-permit', baseVault, baseUser),
    derive(VAULT_PROGRAM, 'transfer-permit', baseUser, baseVault),
  ]);
  return { owner, baseMint, quoteMint, profile, market, extra, policy, baseUser, quoteUser, baseVault, quoteVault, buyPermit, sellPermit };
}

export type NativeMarketAccounts = Awaited<ReturnType<typeof deriveNativeMarketAccounts>>;

type EnrollmentAccounts = Pick<NativeMarketAccounts, 'owner' | 'profile'>;
type RotationAccounts = EnrollmentAccounts & { candidate: Address };

function checkEnrollmentMaterial(deployment: Uint8Array, key: Uint8Array) {
  if (deployment.length !== 32 || !deployment.some(Boolean) || key.length !== 1312) {
    throw new Error('Invalid ML-DSA-44 enrollment material.');
  }
}

export function enrollmentMessage(a: EnrollmentAccounts, deployment: Uint8Array, key: Uint8Array) {
  checkEnrollmentMaterial(deployment, key);
  return join(utf8('counterflow.enroll'), Uint8Array.of(1), deployment, publicKey(VAULT_PROGRAM), publicKey(a.owner), publicKey(a.profile), key);
}

export function enrollProfile(a: EnrollmentAccounts, deployment: Uint8Array, key: Uint8Array) {
  checkEnrollmentMaterial(deployment, key);
  return ix(VAULT_PROGRAM, 'CFENR002', [signer(a.owner), rw(a.profile), ro(SYSTEM_PROGRAM)], join(deployment, key));
}

export function prepareProfile(a: EnrollmentAccounts) {
  return ix(VAULT_PROGRAM, 'CFPRE002', [signer(a.owner), rw(a.profile), ro(SYSTEM_PROGRAM)]);
}

export function activateProfile(a: EnrollmentAccounts, proof: Uint8Array) {
  if (proof.length !== 2420) throw new Error('Invalid ML-DSA-44 proof length.');
  return ix(VAULT_PROGRAM, 'CFACT002', [{ address: a.owner, role: AccountRole.READONLY_SIGNER }, rw(a.profile)], proof);
}

export async function deriveRotationCandidate(a: EnrollmentAccounts, key: Uint8Array, epoch: bigint, expiresAt: bigint) {
  if (key.length !== 1312) throw new Error('Invalid ML-DSA-44 public key length.');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(key)));
  const [candidate] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [
    utf8('cf-credential'), publicKey(a.profile), digest, integerBytes(epoch, 4), integerBytes(expiresAt, 8),
  ] });
  return { ...a, candidate };
}

export function openRotationCandidate(a: RotationAccounts, key: Uint8Array, expiresAt: bigint) {
  if (key.length !== 1312) throw new Error('Invalid ML-DSA-44 public key length.');
  return ix(VAULT_PROGRAM, 'CFKEYOP1', [signer(a.owner), ro(a.profile), rw(a.candidate), ro(SYSTEM_PROGRAM)],
    join(integerBytes(expiresAt, 8), key));
}

export function prepareRotationCandidate(a: RotationAccounts) {
  return ix(VAULT_PROGRAM, 'CFKEYPR1', [signer(a.owner), ro(a.profile), rw(a.candidate), ro(SYSTEM_PROGRAM)]);
}

export function candidatePossessionMessage(a: RotationAccounts, deployment: Uint8Array, key: Uint8Array) {
  return enrollmentMessage({ owner: a.owner, profile: a.candidate }, deployment, key);
}

export function proveRotationCandidate(a: RotationAccounts, proof: Uint8Array) {
  if (proof.length !== 2420) throw new Error('Invalid ML-DSA-44 proof length.');
  return ix(VAULT_PROGRAM, 'CFKEYPF1', [signer(a.owner), ro(a.profile), rw(a.candidate)], proof);
}

export function closeRotationCandidate(a: RotationAccounts) {
  return ix(VAULT_PROGRAM, 'CFKEYCL1', [signer(a.owner), ro(a.profile), rw(a.candidate)]);
}

export function buildCredentialRotation(a: RotationAccounts, terms: Pick<NativeIntent, 'deployment' | 'epoch' | 'nonce' | 'expirySlot'>, recoveryPolicy?: Address) {
  if (terms.deployment.length !== 32 || !terms.deployment.some(Boolean)) throw new Error('Invalid deployment identifier.');
  const executionTerms = join(integerBytes(terms.nonce, 8), integerBytes(terms.expirySlot, 8));
  const intent = join(utf8('counterflow.rotate'), Uint8Array.of(1), terms.deployment, publicKey(VAULT_PROGRAM), publicKey(a.owner),
    publicKey(a.profile), publicKey(a.candidate), integerBytes(terms.epoch, 8), executionTerms);
  const accounts = [signer(a.owner), rw(a.profile), rw(a.candidate)];
  if (recoveryPolicy) accounts.push(ro(recoveryPolicy));
  return { intent, instruction(proof: Uint8Array) {
    if (proof.length !== 2420) throw new Error('Invalid ML-DSA-44 proof length.');
    return ix(VAULT_PROGRAM, 'CFKEYRT1', accounts, join(executionTerms, proof));
  } };
}

export function initializeHook(a: NativeMarketAccounts) {
  return ix(HOOK_PROGRAM, 'CFHINIT1', [signer(a.owner), ro(a.baseMint), rw(a.extra), rw(a.policy), ro(VAULT_PROGRAM), ro(SYSTEM_PROGRAM)]);
}

export function initializeMarket(a: NativeMarketAccounts) {
  return ix(VAULT_PROGRAM, 'CFMKINI3', [signer(a.owner), rw(a.market), rw(a.baseMint), ro(a.quoteMint), ro(a.baseVault), ro(a.quoteVault), ro(TOKEN_2022_PROGRAM), ro(SYSTEM_PROGRAM)]);
}

export function graduateMarket(a: NativeMarketAccounts) {
  return ix(VAULT_PROGRAM, 'CFMKGRA1', [rw(a.market), ro(a.baseMint), ro(a.baseVault), ro(a.quoteVault)]);
}

export type NativeOrder = Pick<NativeIntent, 'deployment' | 'epoch' | 'nonce' | 'expirySlot' | 'maxInput' | 'minOutput' | 'maxFee'> & {
  phase: 'curve' | 'amm';
  side: 'buy' | 'sell';
};

export function buildNativeOrder(a: NativeMarketAccounts, order: NativeOrder) {
  const isBuy = order.side === 'buy';
  const operation = order.phase === 'curve' ? (isBuy ? 'curveBuy' : 'curveSell') : (isBuy ? 'ammBuy' : 'ammSell');
  const intent = encodeNativeIntent({
    ...order, operation, program: publicKey(VAULT_PROGRAM), owner: publicKey(a.owner),
    profile: publicKey(a.profile), source: publicKey(isBuy ? a.quoteUser : a.baseUser),
    destination: publicKey(isBuy ? a.baseUser : a.quoteUser),
    inputMint: publicKey(isBuy ? a.quoteMint : a.baseMint), outputMint: publicKey(isBuy ? a.baseMint : a.quoteMint),
    market: publicKey(a.market),
  });
  const terms = new Uint8Array(41);
  terms[0] = isBuy ? 0 : 1;
  const view = new DataView(terms.buffer);
  [order.maxInput, order.minOutput, order.maxFee, order.nonce, order.expirySlot]
    .forEach((field, index) => view.setBigUint64(1 + index * 8, field, true));
  const accounts = [
    signer(a.owner), rw(a.profile), rw(a.market), ro(a.baseMint), ro(a.quoteMint),
    rw(a.baseUser), rw(a.quoteUser), rw(a.baseVault), rw(a.quoteVault), rw(isBuy ? a.buyPermit : a.sellPermit),
    ro(a.extra), ro(a.policy), ro(HOOK_PROGRAM), ro(VAULT_PROGRAM), ro(TOKEN_2022_PROGRAM), ro(TOKEN_PROGRAM), ro(SYSTEM_PROGRAM),
  ];
  return { intent, instruction(proof: Uint8Array) {
    if (proof.length !== 2420) throw new Error('Invalid ML-DSA-44 proof length.');
    return ix(VAULT_PROGRAM, 'CFMKSWP1', accounts, join(terms, proof));
  } };
}

export async function buildNativeTransfer(
  a: Pick<NativeMarketAccounts, 'owner' | 'profile' | 'baseMint' | 'extra' | 'policy'>,
  transfer: Pick<NativeIntent, 'deployment' | 'epoch' | 'nonce' | 'expirySlot'> & {
    operation: 'transfer' | 'withdraw';
    source: Address;
    destination: Address;
    amount: bigint;
    /**
     * Required when the destination belongs to someone else: that owner's profile account. The vault
     * refuses to send tokens to an owner without an active profile (error 136), because a wallet that
     * never enrolled has no post-quantum protection.
     */
    recipientProfile?: Address;
  },
) {
  const permit = await derive(VAULT_PROGRAM, 'transfer-permit', transfer.source, transfer.destination);
  const intent = encodeNativeIntent({
    ...transfer, program: publicKey(VAULT_PROGRAM), owner: publicKey(a.owner), profile: publicKey(a.profile),
    source: publicKey(transfer.source), destination: publicKey(transfer.destination),
    inputMint: publicKey(a.baseMint), outputMint: publicKey(a.baseMint), market: new Uint8Array(32),
    maxInput: transfer.amount, minOutput: transfer.amount, maxFee: 0n,
  });
  const accounts = [
    signer(a.owner), rw(a.profile), rw(transfer.source), ro(a.baseMint), rw(transfer.destination),
    rw(permit), ro(a.extra), ro(a.policy), ro(HOOK_PROGRAM), ro(VAULT_PROGRAM), ro(TOKEN_2022_PROGRAM), ro(SYSTEM_PROGRAM),
    ...(transfer.recipientProfile ? [ro(transfer.recipientProfile)] : []),
  ];
  const terms = join(integerBytes(transfer.amount, 8), integerBytes(transfer.nonce, 8), integerBytes(transfer.expirySlot, 8));
  return { intent, instruction(proof: Uint8Array) {
    if (proof.length !== 2420) throw new Error('Invalid ML-DSA-44 proof length.');
    return ix(VAULT_PROGRAM, 'CFXFR001', accounts, join(terms, proof));
  } };
}

type NativeAccount = { address: Address; programAddress: Address; data: ReadonlyUint8Array };
const text = new TextDecoder();
const keyAt = (data: NativeAccount['data'], offset: number) => getAddressDecoder().decode(Uint8Array.from(data.slice(offset, offset + 32)));

export function decodeActiveProfile(a: EnrollmentAccounts, { address, programAddress, data }: NativeAccount) {
  if (address !== a.profile || programAddress !== VAULT_PROGRAM || data.length !== 21944 || text.decode(data.slice(0, 8)) !== 'CFVLT002' ||
    keyAt(data, 8) !== a.owner || data[80] !== 4 || data[81] !== 1 || (data[86] !== 0 && data[86] !== 1)) {
    throw new Error('The requested security profile is not active.');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { deployment: Uint8Array.from(data.slice(40, 72)), nonce: view.getBigUint64(72, true),
    epoch: BigInt(view.getUint32(82, true)), recoveryEnabled: data[86] === 1 };
}

export function decodeNativeMarket(a: NativeMarketAccounts, { address, programAddress, data }: NativeAccount): CurveState {
  if (address !== a.market || programAddress !== VAULT_PROGRAM || data.length !== 304 || text.decode(data.slice(0, 8)) !== 'CFMKT004' ||
      [a.baseMint, a.quoteMint, a.baseVault, a.quoteVault].some((key, index) => keyAt(data, 8 + index * 32) !== key)) {
    throw new Error('The requested native market does not match the account configuration.');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const field = (offset: number) => view.getBigUint64(offset, true);
  const phaseCode = field(136);
  const reserve = field(152);
  if (phaseCode !== 0n && phaseCode !== 1n) throw new Error('Unrecognized market phase.');
  return { phase: phaseCode === 1n ? 'amm' : reserve === GRADUATION_RESERVE ? 'ready' : 'curve',
    sold: field(144), reserve, ammBase: field(160), ammQuote: field(168), fees: field(176),
    baseFees: field(184), unallocatedBase: field(192), policy: 'counterflow-v1' };
}

/** Escrow allocations by denomination; no beneficiary or claimability is inferred. */
export function nativeFeeAllocations(state: Pick<CurveState, 'fees' | 'baseFees'>) {
  return { quote: allocateFees(state.fees), base: allocateFees(state.baseFees) };
}
