import { address, getAddressDecoder, type Address, type Transaction } from '@solana/kit';
import type { SolanaTransactionVersion } from '@solana/wallet-standard-features';
import { extension, getMintDecoder, getMintSize, getTokenDecoder, getTokenSize } from '@solana-program/token-2022';
import { buildNativeLaunch } from '../../../packages/solana/native-launch.ts';
import { decodeNativeMarket, HOOK_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../../../packages/solana/native-market.ts';
import { verifyNativeDeployment, validateNativeConfiguration, type NativeLocalConfiguration, type NativeReceipt } from '../../../packages/solana/native-client.ts';
import { compileNativeTransaction } from '../../../packages/solana/native-transaction.ts';

export interface LaunchDraft { owner: string; quoteMint: string; name: string; symbol: string; uri: string }
export interface LaunchAttempt { version: 1; nonce: string; draft: LaunchDraft; configuration: NativeLocalConfiguration; createdAt: number; submitted: boolean; signature?: string }
export type LaunchStorage = Pick<Storage, 'getItem' | 'setItem'>;
type BuiltLaunch = Awaited<ReturnType<typeof buildNativeLaunch>>;
type Rpc = Awaited<ReturnType<typeof verifyNativeDeployment>>;
export type LaunchCost = { networkFee: bigint; rent: bigint; total: bigint; balance: bigint; slot: bigint; quotedAt: number; version: SolanaTransactionVersion; accounts: { label: string; bytes: number; topUp: bigint }[] };
export type LaunchPlan = BuiltLaunch & { attempt: LaunchAttempt; receipt?: NativeReceipt; observation: 'absent' | 'confirmed' | 'finalized'; observedSlot?: bigint; cost?: LaunchCost; recoveryRequired: boolean; manualRecovery?: boolean };
export type LaunchRecoveryApproval = { acknowledged: boolean; getReceipts: () => readonly NativeReceipt[] };
const hex = (bytes: Uint8Array) => [...bytes].map(n => n.toString(16).padStart(2, '0')).join('');
const nonceBytes = (nonce: string) => Uint8Array.from(nonce.match(/../g)!, pair => parseInt(pair, 16));
const scope = (draft: LaunchDraft, config: NativeLocalConfiguration) => 'counterflow.launch-attempt.v1.' + draft.owner + '.' + config.genesis;
const attemptKey = (attempt: LaunchAttempt) => scope(attempt.draft, attempt.configuration) + '.' + attempt.nonce;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function immutable<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) immutable(child); Object.freeze(value); }
  return value;
}
function checkSignal(signal?: AbortSignal) { signal?.throwIfAborted(); }
export const launchReceiptLabel = (plan: BuiltLaunch) => 'Native launch ' + plan.accounts.baseMint;
export const launchRetryAllowed = (receipt?: NativeReceipt) => !!receipt && ['failed', 'simulation-failed', 'expired', 'not-submitted'].includes(receipt.status);
export const launchPending = (receipt?: NativeReceipt) => !!receipt && ['submitting', 'submitted', 'submission-unknown', 'processed', 'confirmed'].includes(receipt.status);

/** Invalidates asynchronous reviews immediately; callers also compare their current rendered inputs. */
export class LaunchReviewGate {
  private revision = 0;
  private abort?: AbortController;
  invalidate() { ++this.revision; this.abort?.abort(); this.abort = undefined; }
  begin() {
    this.invalidate(); const revision = this.revision, abort = new AbortController(); this.abort = abort;
    return { signal: abort.signal, assertCurrent: () => { abort.signal.throwIfAborted(); if (revision !== this.revision) throw new Error('Launch details changed. Review them again.'); } };
  }
}
export function saveLaunchAttempt(storage: LaunchStorage, attempt: LaunchAttempt) {
  const encoded = JSON.stringify(attempt), key = attemptKey(attempt), pointer = scope(attempt.draft, attempt.configuration);
  storage.setItem(key, encoded);
  if (storage.getItem(key) !== encoded) throw new Error('Launch identity could not be saved. Allow local storage before approval.');
  storage.setItem(pointer, attempt.nonce);
  if (storage.getItem(pointer) !== attempt.nonce) throw new Error('Launch identity pointer could not be saved. Do not approve a launch.');
}
function unchangedLaunchAttempt(storage: LaunchStorage, expected: LaunchAttempt) {
  return storage.getItem(scope(expected.draft, expected.configuration)) === expected.nonce &&
    storage.getItem(attemptKey(expected)) === JSON.stringify(expected);
}
function replaceUnchangedLaunchAttempt(storage: LaunchStorage, expected: LaunchAttempt, next: LaunchAttempt) {
  // No async gap: compare the whole record and active pointer before replacing this tab's snapshot.
  if (!unchangedLaunchAttempt(storage, expected)) return false;
  saveLaunchAttempt(storage, next); return true;
}
export async function readLaunchAttempt(storage: LaunchStorage, draft: LaunchDraft, config: NativeLocalConfiguration) {
  const pointer = storage.getItem(scope(draft, config));
  if (!pointer) return undefined;
  if (!/^[a-f\d]{64}$/.test(pointer)) throw new Error('Saved launch identity is invalid. Recover the previous mint before creating another.');
  const encoded = storage.getItem(scope(draft, config) + '.' + pointer);
  if (!encoded || encoded.length > 20000) throw new Error('Saved launch details are unavailable. Recover the previous attempt before creating another.');
  const value = JSON.parse(encoded) as LaunchAttempt;
  if (value?.version !== 1 || value.nonce !== pointer || value.draft?.owner !== draft.owner || value.configuration?.genesis !== config.genesis || typeof value.submitted !== 'boolean' || !Number.isFinite(value.createdAt)) throw new Error('Saved launch context does not match this wallet and deployment.');
  validateNativeConfiguration(value.configuration);
  if (!same(value.configuration, config)) throw new Error('The deployment configuration changed since this launch was saved. Reconcile the original deployment before continuing.');
  await buildAttempt(value);
  return immutable(value);
}
async function buildAttempt(attempt: LaunchAttempt) {
  return buildNativeLaunch({ creator: address(attempt.draft.owner), quoteMint: address(attempt.draft.quoteMint), nonce: nonceBytes(attempt.nonce),
    name: attempt.draft.name, symbol: attempt.draft.symbol, uri: attempt.draft.uri });
}
function receiptFor(attempt: LaunchAttempt, built: BuiltLaunch, receipts: readonly NativeReceipt[]) {
  const matching = receipts.filter(receipt => receipt.owner === attempt.draft.owner && receipt.configuration.genesis === attempt.configuration.genesis &&
    (receipt.label === launchReceiptLabel(built) || receipt.signature === attempt.signature)).sort((a, b) => b.createdAt - a.createdAt);
  const linked = matching.find(receipt => receipt.signature === attempt.signature);
  // A failed duplicate must never hide an earlier unresolved transaction for the same mint.
  const pending = matching.filter(launchPending);
  if (pending.length) return pending.find(receipt => receipt.signature === attempt.signature) ?? pending[0];
  // A saved signature without its receipt still needs reconciliation, not a fallback to a failed duplicate.
  if (attempt.signature && !linked) return undefined;
  return matching.find(receipt => receipt.status === 'finalized') ?? linked ?? matching[0];
}
function validateCreatedMarket(attempt: LaunchAttempt, built: BuiltLaunch, account: NonNullable<Awaited<ReturnType<Rpc['account']>>>) {
  decodeNativeMarket(built.accounts, account);
  if (getAddressDecoder().decode(account.data.slice(200, 232)) !== attempt.draft.owner) throw new Error('Existing market records a different creator. Do not retry this launch.');
}
function validateCreatedMint(attempt: LaunchAttempt, built: BuiltLaunch, account: Awaited<ReturnType<Rpc['account']>>) {
  if (!account || account.programAddress !== TOKEN_2022_PROGRAM) throw new Error('The created market has no matching native mint. Investigate the deployment.');
  const mint = getMintDecoder().decode(account.data), extensions = mint.extensions.__option === 'Some' ? mint.extensions.value : [];
  const hook = extensions.find(item => item.__kind === 'TransferHook'), pointer = extensions.find(item => item.__kind === 'MetadataPointer'), metadata = extensions.find(item => item.__kind === 'TokenMetadata');
  // A revoked mint authority prevents inflation; ordinary token holders may legitimately burn supply.
  if (!mint.isInitialized || mint.decimals !== 6 || mint.supply > 1_000_000_000_000_000n || mint.mintAuthority.__option !== 'None' || mint.freezeAuthority.__option !== 'None' || extensions.length !== 3 ||
    !hook || hook.authority !== SYSTEM_PROGRAM || hook.programId !== HOOK_PROGRAM || !pointer || pointer.authority.__option !== 'None' || pointer.metadataAddress.__option !== 'Some' || pointer.metadataAddress.value !== built.accounts.baseMint ||
    !metadata || metadata.updateAuthority.__option !== 'None' || metadata.mint !== built.accounts.baseMint || metadata.name !== attempt.draft.name || metadata.symbol !== attempt.draft.symbol || metadata.uri !== attempt.draft.uri || metadata.additionalMetadata.size !== 0) throw new Error('The mint does not match the saved immutable launch details. Do not create a replacement.');
}
export async function observeLaunch(attempt: LaunchAttempt, built: BuiltLaunch, rpc: Rpc, signal?: AbortSignal, receipt?: NativeReceipt) {
  for (const commitment of ['finalized', 'confirmed'] as const) {
    const minimumSlot = receipt?.status === 'finalized' && receipt.slot ? BigInt(receipt.slot) : undefined;
    const market = await rpc.account(built.accounts.market, minimumSlot, signal, commitment);
    checkSignal(signal);
    if (market) {
      validateCreatedMarket(attempt, built, market);
      const mint = await rpc.account(built.accounts.baseMint, market.slot, signal, commitment);
      validateCreatedMint(attempt, built, mint); checkSignal(signal);
      return { observation: commitment, observedSlot: mint!.slot > market.slot ? mint!.slot : market.slot };
    }
    if (receipt?.status === 'finalized') throw new Error('Finalized launch receipt has no matching finalized market. Investigate the deployment before any retry.');
  }
  const mint = await rpc.account(built.accounts.baseMint, undefined, signal);
  if (mint && (mint.programAddress !== SYSTEM_PROGRAM || mint.data.length !== 0)) throw new Error('The launch mint exists without its expected market. Reconcile this identity before proceeding.');
  checkSignal(signal); return { observation: 'absent' as const };
}

/** Sizes mirror native launch.rs, hook's 3 ExtraAccountMeta entries, and v3 market state. */
export function launchAccountSizes(attempt: LaunchAttempt, built: BuiltLaunch) {
  const metadata = extension('TokenMetadata', { updateAuthority: null, mint: built.accounts.baseMint, name: attempt.draft.name,
    symbol: attempt.draft.symbol, uri: attempt.draft.uri, additionalMetadata: new Map() });
  return [
    { label: 'Mint and immutable metadata', address: built.accounts.baseMint, bytes: getMintSize([extension('TransferHook', { authority: SYSTEM_PROGRAM, programId: HOOK_PROGRAM }), extension('MetadataPointer', { authority: null, metadataAddress: built.accounts.baseMint }), metadata]) },
    { label: 'Native market', address: built.accounts.market, bytes: 288 },
    { label: 'Hook policy', address: built.accounts.policy, bytes: 40 },
    { label: 'Hook account list', address: built.accounts.extra, bytes: 8 + 4 + 4 + 3 * 35 },
    { label: 'Base reserve account', address: built.accounts.baseVault, bytes: getTokenSize([extension('ImmutableOwner', {}), extension('TransferHookAccount', { transferring: false })]), mint: built.accounts.baseMint, program: TOKEN_2022_PROGRAM },
    { label: 'Quote reserve account', address: built.accounts.quoteVault, bytes: 165, mint: built.accounts.quoteMint, program: TOKEN_PROGRAM },
  ];
}
export async function quoteLaunchCost(attempt: LaunchAttempt, built: BuiltLaunch, rpc: Rpc, walletVersions: readonly SolanaTransactionVersion[], signal?: AbortSignal): Promise<LaunchCost> {
  const quoteAccount = await rpc.account(built.accounts.quoteMint, undefined, signal);
  if (!quoteAccount || quoteAccount.programAddress !== TOKEN_PROGRAM || quoteAccount.data.length !== 82) throw new Error('The quote mint must be an existing plain SPL token on this local validator.');
  const quote = getMintDecoder().decode(quoteAccount.data);
  if (!quote.isInitialized || quote.decimals !== 6 || quote.freezeAuthority.__option !== 'None') throw new Error('The quote mint must use six decimals and have no freeze authority.');
  const lifetime = await rpc.lifetime(signal), configured = attempt.configuration.transactionVersions ?? ['legacy', 0];
  let transaction: Transaction | undefined, version: SolanaTransactionVersion | undefined;
  for (const candidate of ['legacy', 0, 1] as const) {
    if (!walletVersions.includes(candidate) || !configured.includes(candidate)) continue;
    try { transaction = compileNativeTransaction(address(attempt.draft.owner), [built.instruction], lifetime, candidate); version = candidate; break; } catch { /* Try another explicitly supported envelope. */ }
  }
  if (!transaction || version === undefined) throw new Error('The configured runtime and wallet cannot fit this launch transaction.');
  const [fee, balance, accounts] = await Promise.all([
    rpc.feeForTransaction(transaction, signal), rpc.balance(address(attempt.draft.owner), signal),
    Promise.all(launchAccountSizes(attempt, built).map(async expected => {
      const [minimum, existing] = await Promise.all([rpc.rentExemption(expected.bytes, signal), rpc.account(expected.address, quoteAccount.slot, signal)]);
      let topUp: bigint;
      if (minimum < 0n) throw new Error('Local RPC returned an invalid rent estimate.');
      if (!existing || (existing.programAddress === SYSTEM_PROGRAM && existing.data.length === 0 && !existing.executable)) topUp = minimum > (existing?.lamports ?? 0n) ? minimum - (existing?.lamports ?? 0n) : 0n;
      else if (expected.mint && existing.programAddress === expected.program) {
        const token = getTokenDecoder().decode(existing.data);
        if (token.mint !== expected.mint || token.owner !== built.accounts.market || token.state !== 1) throw new Error('Existing reserve token account has a different identity.');
        topUp = 0n;
      } else throw new Error('A launch account is already initialized. Reconcile the saved identity before approving.');
      return { label: expected.label, bytes: expected.bytes, topUp };
    })),
  ]);
  checkSignal(signal);
  if (fee.value === null) throw new Error('The validator could not quote the network fee. Refresh the launch review; no zero fee is assumed.');
  if (fee.value < 0n || balance.value < 0n) throw new Error('The validator returned an invalid fee or balance.');
  const rent = accounts.reduce((total, account) => total + account.topUp, 0n), total = fee.value + rent;
  return { networkFee: fee.value, rent, total, balance: balance.value, slot: fee.context.slot > balance.context.slot ? fee.context.slot : balance.context.slot, quotedAt: Date.now(), version, accounts };
}

export async function prepareLaunchReview(draft: LaunchDraft, configuration: NativeLocalConfiguration, walletVersions: readonly SolanaTransactionVersion[], storage: LaunchStorage, receipts: readonly NativeReceipt[], signal?: AbortSignal): Promise<LaunchPlan> {
  const requested = structuredClone(draft), config = structuredClone(configuration);
  requested.owner = address(requested.owner); requested.quoteMint = address(requested.quoteMint); requested.name = requested.name.trim();
  const rpc = await verifyNativeDeployment(config, signal); checkSignal(signal);
  let attempt = await readLaunchAttempt(storage, requested, config);
  if (attempt) {
    const built = await buildAttempt(attempt), receipt = receiptFor(attempt, built, receipts), observation = await observeLaunch(attempt, built, rpc, signal, receipt);
    if (observation.observation !== 'absent' || attempt.submitted) {
      const cost = observation.observation === 'absent' && launchRetryAllowed(receipt) ? await quoteLaunchCost(attempt, built, rpc, walletVersions, signal) : undefined;
      checkSignal(signal); return { ...built, attempt, receipt, ...observation, cost, recoveryRequired: attempt.submitted && !receipt && observation.observation === 'absent' };
    }
  }
  const legacyNonce = storage.getItem('counterflow.launch-nonce.' + requested.owner + '.' + config.genesis);
  if (legacyNonce && !/^[a-f\d]{64}$/.test(legacyNonce)) throw new Error('The saved legacy launch nonce is invalid. Recover it before starting a new identity.');
  attempt = immutable({ version: 1, nonce: attempt?.nonce ?? legacyNonce ?? hex(crypto.getRandomValues(new Uint8Array(32))), draft: requested, configuration: config, createdAt: attempt?.createdAt ?? Date.now(), submitted: false });
  const built = await buildAttempt(attempt), observation = await observeLaunch(attempt, built, rpc, signal);
  const cost = observation.observation === 'absent' ? await quoteLaunchCost(attempt, built, rpc, walletVersions, signal) : undefined;
  checkSignal(signal); saveLaunchAttempt(storage, attempt);
  return { ...built, attempt, ...observation, cost, recoveryRequired: false };
}
async function interruptedAttempt(plan: LaunchPlan, storage: LaunchStorage, getReceipts: () => readonly NativeReceipt[]) {
  const stored = await readLaunchAttempt(storage, plan.attempt.draft, plan.attempt.configuration);
  if (!stored || !stored.submitted || stored.signature || plan.receipt || !same(stored, plan.attempt)) throw new Error('Recovery requires the exact saved interrupted attempt with no recorded signature. Reconcile its receipt instead.');
  const built = await buildAttempt(stored);
  if (built.accounts.baseMint !== plan.accounts.baseMint || !same(built.instruction.accounts, plan.instruction.accounts) ||
    built.instruction.programAddress !== plan.instruction.programAddress || !same([...built.instruction.data!], [...plan.instruction.data!])) throw new Error('Recovery cannot change the mint, metadata, creator or deployment.');
  if (receiptFor(stored, built, getReceipts())) throw new Error('A known launch receipt must be reconciled. Missing-receipt recovery cannot bypass it.');
  return { attempt: stored, built };
}
async function requireAbsentRecoveryIdentity(attempt: LaunchAttempt, built: BuiltLaunch, rpc: Rpc, signal?: AbortSignal) {
  const observed = await observeLaunch(attempt, built, rpc, signal);
  if (observed.observation !== 'absent') throw new Error('The saved market already exists. Reconcile it instead of recovering the launch.');
  // A zero-data system donation is ordinarily valid at creation, but this exceptional recovery
  // path requires the entire mint identity to be absent at both commitments.
  for (const commitment of ['finalized', 'confirmed'] as const) {
    if (await rpc.account(built.accounts.baseMint, undefined, signal, commitment)) throw new Error('The saved mint account is present. Investigate it before recovering this launch.');
  }
  checkSignal(signal);
}
/** Read-only, explicitly requested recovery review. Never resets the nonce or approval history. */
export async function prepareInterruptedLaunchRecovery(plan: LaunchPlan, walletVersions: readonly SolanaTransactionVersion[], storage: LaunchStorage,
  getReceipts: () => readonly NativeReceipt[], signal?: AbortSignal): Promise<LaunchPlan> {
  if (!plan.recoveryRequired || plan.observation !== 'absent') throw new Error('Only an interrupted launch without a receipt can use this recovery review.');
  const { attempt, built } = await interruptedAttempt(plan, storage, getReceipts);
  const rpc = await verifyNativeDeployment(attempt.configuration, signal);
  await requireAbsentRecoveryIdentity(attempt, built, rpc, signal);
  const cost = await quoteLaunchCost(attempt, built, rpc, walletVersions, signal);
  await interruptedAttempt(plan, storage, getReceipts); checkSignal(signal);
  return { ...built, attempt, observation: 'absent', cost, recoveryRequired: true, manualRecovery: true };
}
export async function submitLaunchPlan(plan: LaunchPlan, walletVersions: readonly SolanaTransactionVersion[], storage: LaunchStorage,
  sender: (instructions: readonly BuiltLaunch['instruction'][], config: NativeLocalConfiguration, label: string, signal?: AbortSignal) => Promise<NativeReceipt>, signal?: AbortSignal, recovery?: LaunchRecoveryApproval) {
  const recovering = plan.recoveryRequired && plan.manualRecovery === true;
  if (recovering && recovery?.acknowledged !== true) throw new Error('Confirm that the earlier outcome is unknown and a recovery attempt may incur another network fee.');
  if (!plan.cost || plan.observation !== 'absent' || (plan.recoveryRequired && !recovering) || (plan.attempt.submitted && !launchRetryAllowed(plan.receipt) && !recovering)) throw new Error('This launch must be reconciled before another approval.');
  if (recovering) await interruptedAttempt(plan, storage, recovery!.getReceipts);
  if (Date.now() - plan.cost.quotedAt > 60_000) throw new Error('The launch cost estimate expired. Refresh the review before approval.');
  const rpc = await verifyNativeDeployment(plan.attempt.configuration, signal), observed = await observeLaunch(plan.attempt, plan, rpc, signal);
  if (observed.observation !== 'absent') throw new Error('The saved market already exists. Reconcile this launch instead of submitting it again.');
  if (recovering) await requireAbsentRecoveryIdentity(plan.attempt, plan, rpc, signal);
  const fresh = await quoteLaunchCost(plan.attempt, plan, rpc, walletVersions, signal);
  if (fresh.total > plan.cost.total || fresh.version !== plan.cost.version) throw new Error('The estimated launch cost or transaction envelope changed. Refresh and review it again.');
  if (fresh.balance < fresh.total) throw new Error('Local SOL balance is below the quoted network fee and account rent. Fund the local wallet, then review again.');
  if (recovering) await interruptedAttempt(plan, storage, recovery!.getReceipts);
  checkSignal(signal);
  const submitting = { ...plan.attempt, submitted: true };
  if (!unchangedLaunchAttempt(storage, plan.attempt)) throw new Error('The saved launch changed in another tab. Refresh its receipt before approval.');
  if (!recovering) saveLaunchAttempt(storage, submitting);
  let receipt: NativeReceipt;
  try { receipt = await sender([plan.instruction], { ...plan.attempt.configuration, transactionVersions: [plan.cost.version] }, launchReceiptLabel(plan), signal); }
  catch (error) {
    // The shared native client throws only before a network send; uncertain sends return a receipt.
    // Recovery never resets the original unknown attempt. Ordinary rejection may undo only
    // this tab's exact submitting snapshot, preserving any signature that arrived meanwhile.
    if (!recovering) replaceUnchangedLaunchAttempt(storage, submitting, plan.attempt);
    throw error;
  }
  try {
    if (!replaceUnchangedLaunchAttempt(storage, submitting, { ...submitting, signature: receipt.signature })) {
      receipt = { ...receipt, persistenceWarning: [receipt.persistenceWarning, 'Another tab updated the saved launch. Its receipt link was preserved; keep this signature and reconcile both receipts before retrying.'].filter(Boolean).join(' ') };
    }
  }
  catch { receipt = { ...receipt, persistenceWarning: 'The launch receipt link could not be saved. Its native receipt and mint identity remain available; keep this signature.' }; }
  return receipt;
}
export async function startAnotherLaunch(plan: LaunchPlan, storage: LaunchStorage, signal?: AbortSignal) {
  const rpc = await verifyNativeDeployment(plan.attempt.configuration, signal), observation = await observeLaunch(plan.attempt, plan, rpc, signal, plan.receipt);
  if (observation.observation !== 'finalized' || launchPending(plan.receipt)) throw new Error('Finalize and reconcile the current launch before starting another token.');
  checkSignal(signal);
  const attempt: LaunchAttempt = { ...structuredClone(plan.attempt), nonce: hex(crypto.getRandomValues(new Uint8Array(32))), createdAt: Date.now(), submitted: false, signature: undefined };
  saveLaunchAttempt(storage, attempt); return attempt;
}
