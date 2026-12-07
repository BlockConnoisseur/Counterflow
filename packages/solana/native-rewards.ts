import { address, getAddressDecoder, getProgramDerivedAddress, type Address, type ReadonlyUint8Array } from '@solana/kit';
import { allocateFees } from '../protocol/fees.ts';
import { decodeNativeMarket, HOOK_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_PROGRAM, type NativeMarketAccounts } from './native-market.ts';
import { integerBytes, ix, join, publicKey, ro, rw, signer, utf8 } from './native-wire.ts';

export const REWARD_PUBLISHER = address('92CudvFbL7Tyw2RkWC7NU1ehdNBSjy8FEG1TsJaN8wgz');
/** Local fixture treasury ([73; 32]); release deployments configure their own (`deployment.protocolTreasury`). */
export const PROTOCOL_TREASURY = address('5w5aSyzkAmgYBcG3qop5EuLgpbMhAe7rnneuFkGjYKYc');
type Account = { address: Address; programAddress: Address; data: ReadonlyUint8Array };
const keyAt = (data: Account['data'], offset: number) => getAddressDecoder().decode(Uint8Array.from(data.slice(offset, offset + 32)));
const u64 = (data: Account['data'], offset: number) => new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);

export function decodeNativeRewards(a: NativeMarketAccounts, account: Account) {
  const state = decodeNativeMarket(a, account);
  const data = account.data;
  const creator = keyAt(data, 200);
  const creatorPaid = { quote: u64(data, 232), base: u64(data, 240) };
  const holderPaid = { quote: u64(data, 248), base: u64(data, 256) };
  const reserved = { quote: u64(data, 264), base: u64(data, 272) };
  const protocolPaid = { quote: u64(data, 288), base: u64(data, 296) };
  const allocation = { quote: allocateFees(state.fees), base: allocateFees(state.baseFees) };
  for (const asset of ['quote', 'base'] as const) {
    if (creatorPaid[asset] > allocation[asset].creator || holderPaid[asset] + reserved[asset] > allocation[asset].holders ||
      protocolPaid[asset] > allocation[asset].protocol) {
      throw new Error('Reward counters exceed collected fees. Claims are unavailable.');
    }
  }
  return { creator, creatorPaid, holderPaid, reserved, protocolPaid, allocation, epochEnd: u64(data, 280),
    creatorClaimable: { quote: allocation.quote.creator - creatorPaid.quote, base: allocation.base.creator - creatorPaid.base },
    protocolClaimable: { quote: allocation.quote.protocol - protocolPaid.quote, base: allocation.base.protocol - protocolPaid.base }, state };
}

function payoutAccounts(a: NativeMarketAccounts) {
  return [signer(a.owner), rw(a.profile), rw(a.market), ro(a.baseMint), ro(a.quoteMint), rw(a.baseUser), rw(a.quoteUser),
    rw(a.baseVault), rw(a.quoteVault), rw(a.buyPermit), ro(a.extra), ro(a.policy), ro(HOOK_PROGRAM), ro(VAULT_PROGRAM),
    ro(TOKEN_2022_PROGRAM), ro(TOKEN_PROGRAM), ro(SYSTEM_PROGRAM), ro(address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))];
}

export function claimCreatorRewards(a: NativeMarketAccounts, paid: { quote: bigint; base: bigint }) {
  return ix(VAULT_PROGRAM, 'CFCREAT1', payoutAccounts(a), join(integerBytes(paid.quote, 8), integerBytes(paid.base, 8)));
}

/** Protocol share to the treasury's own protected profile; `a` is derived for the treasury owner. */
export function claimProtocolFees(a: NativeMarketAccounts, paid: { quote: bigint; base: bigint }) {
  return ix(VAULT_PROGRAM, 'CFPROT01', payoutAccounts(a), join(integerBytes(paid.quote, 8), integerBytes(paid.base, 8)));
}

export async function deriveRewardEpoch(market: Address, endSlot: bigint) {
  return (await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-reward-epoch'), publicKey(market), integerBytes(endSlot, 8)] }))[0];
}
export async function deriveHolderClaim(epoch: Address, owner: Address) {
  return (await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-holder-claim'), publicKey(epoch), publicKey(owner)] }))[0];
}
export function decodeRewardEpoch(market: Address, epoch: Address, endSlot: bigint, account: Account) {
  const { data } = account;
  if (account.address !== epoch || account.programAddress !== VAULT_PROGRAM || data.length !== 152 ||
      new TextDecoder().decode(data.slice(0, 8)) !== 'CFEPOCH1' || keyAt(data, 8) !== market || u64(data, 80) !== endSlot) {
    throw new Error('Reward distribution does not match the configured market and epoch.');
  }
  const totals = { quote: u64(data, 88), base: u64(data, 96) }, paid = { quote: u64(data, 104), base: u64(data, 112) };
  if (u64(data, 72) >= endSlot || paid.quote > totals.quote || paid.base > totals.base) throw new Error('Invalid reward distribution counters.');
  return { startSlot: u64(data, 72), endSlot, root: Uint8Array.from(data.slice(40, 72)), sourceHash: Uint8Array.from(data.slice(120, 152)), totals, paid };
}
export function decodeHolderClaim(epoch: Address, owner: Address, receipt: Address, account: Account) {
  const { data } = account;
  if (account.address !== receipt || account.programAddress !== VAULT_PROGRAM || data.length !== 88 ||
      new TextDecoder().decode(data.slice(0, 8)) !== 'CFCLAIM1' || keyAt(data, 8) !== epoch || keyAt(data, 40) !== owner) throw new Error('Invalid holder claim receipt.');
  return { quote: u64(data, 72), base: u64(data, 80) };
}
export async function holderRewardLeaf(market: Address, endSlot: bigint, owner: Address, quote: bigint, base: bigint) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(join(utf8('counterflow.holder.leaf.v1'), publicKey(market), integerBytes(endSlot, 8), publicKey(owner), integerBytes(quote, 8), integerBytes(base, 8)))));
}
export async function rewardNode(left: Uint8Array, right: Uint8Array) {
  if (left.length !== 32 || right.length !== 32) throw new Error('Invalid reward proof node.');
  const comparison = left.findIndex((n, i) => n !== right[i]);
  const ordered = comparison < 0 || left[comparison] < right[comparison] ? [left, right] : [right, left];
  return new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(join(utf8('counterflow.holder.node.v1'), ...ordered))));
}
export async function verifyHolderProof(market: Address, endSlot: bigint, owner: Address, quote: bigint, base: bigint, proof: Uint8Array[], root: Uint8Array) {
  if (proof.length > 20 || root.length !== 32) return false;
  let node = await holderRewardLeaf(market, endSlot, owner, quote, base);
  for (const sibling of proof) node = await rewardNode(node, sibling);
  return node.every((n, i) => n === root[i]);
}
export async function claimHolderRewards(a: NativeMarketAccounts, endSlot: bigint, quote: bigint, base: bigint, proof: Uint8Array[]) {
  if (proof.length > 20 || proof.some(p => p.length !== 32) || (quote === 0n && base === 0n)) throw new Error('Invalid holder reward proof or amounts.');
  const epoch = await deriveRewardEpoch(a.market, endSlot), receipt = await deriveHolderClaim(epoch, a.owner);
  return ix(VAULT_PROGRAM, 'CFHOLD01', [...payoutAccounts(a), rw(epoch), rw(receipt)],
    join(integerBytes(endSlot, 8), integerBytes(quote, 8), integerBytes(base, 8), ...proof));
}
/** The 96-byte epoch terms: start, end, quote, base (u64 LE), holder root, source digest. */
export function rewardEpochTerms(start: bigint, end: bigint, quote: bigint, base: bigint, root: Uint8Array, sourceHash: Uint8Array) {
  if (root.length !== 32 || sourceHash.length !== 32) throw new Error('Invalid root or source digest.');
  return join(integerBytes(start, 8), integerBytes(end, 8), integerBytes(quote, 8), integerBytes(base, 8), root, sourceHash);
}
/**
 * Exact bytes the publisher's ML-DSA key signs (`counterflow.epoch`, schema 1). `deployment` and
 * `keyEpoch` come from the publisher's active profile (decodeActiveProfile).
 */
export async function rewardEpochSigningBytes(publisher: Address, market: Address, profile: { deployment: Uint8Array; epoch: bigint }, terms: Uint8Array) {
  if (terms.length !== 96 || profile.deployment.length !== 32) throw new Error('Invalid reward epoch terms.');
  const [publisherProfile] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-profile'), publicKey(publisher)] });
  return join(utf8('counterflow.epoch'), Uint8Array.of(1), profile.deployment, publicKey(VAULT_PROGRAM), publicKey(publisher),
    publicKey(publisherProfile), publicKey(market), integerBytes(profile.epoch, 4), terms);
}
export async function publishRewardEpoch(publisher: Address, market: Address, start: bigint, end: bigint, quote: bigint, base: bigint, root: Uint8Array, sourceHash: Uint8Array, mlDsaSignature: Uint8Array) {
  if (mlDsaSignature.length !== 2420) throw new Error('Reward publication requires the publisher ML-DSA-44 signature.');
  const [publisherProfile] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-profile'), publicKey(publisher)] });
  return ix(VAULT_PROGRAM, 'CFEPOCH1', [signer(publisher), ro(publisherProfile), rw(market), rw(await deriveRewardEpoch(market, end)), ro(SYSTEM_PROGRAM)],
    join(rewardEpochTerms(start, end, quote, base, root, sourceHash), mlDsaSignature));
}
