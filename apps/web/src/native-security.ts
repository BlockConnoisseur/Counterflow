import { address, getAddressDecoder, type Address, type Instruction } from '@solana/kit';
import { getMintDecoder, getTokenDecoder } from '@solana-program/token-2022';
import { activateProfile, associatedToken, buildNativeOrder, buildNativeTransfer, decodeNativeMarket, deriveNativeMarketAccounts, enrollmentMessage, enrollProfile, graduateMarket, HOOK_PROGRAM, prepareProfile, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_PROGRAM } from '../../../packages/solana/native-market.ts';
import { verifyNativeDeployment, type NativeLocalConfiguration, type NativeReceipt } from '../../../packages/solana/native-client.ts';
import { createLocalCredential, credentialBinding, credentialDeployment, credentialFingerprint, credentialPublicKey, parseEncryptedCredential, unlockLocalCredential, type CredentialBinding, type EncryptedCredential, type LocalCredential } from '../../../packages/solana/local-credential.ts';
import { minimumOutput, swap, type Quote } from '../../../packages/protocol/curve.ts';
import { buildNativeQuoteWithdrawal, depositNativeQuote, prepareVaultTokenAccounts } from '../../../packages/solana/native-funding.ts';

export type NativeSender = (instructions: readonly Instruction[], configuration: NativeLocalConfiguration, label?: string, signal?: AbortSignal) => Promise<NativeReceipt>;
type Rpc = Awaited<ReturnType<typeof verifyNativeDeployment>>;
type ChainAccount = NonNullable<Awaited<ReturnType<Rpc['account']>>>;
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((n, i) => n === b[i]);
const keyAt = (data: ChainAccount['data'], start: number) => getAddressDecoder().decode(data.slice(start, start + 32));
export type ProfileState = { rows: number; active: boolean; nonce: bigint; epoch: bigint; publicKey: Uint8Array; deployment: Uint8Array; slot: bigint };
export function decodeEnrollmentProfile(binding: CredentialBinding, deployment: Uint8Array, account: ChainAccount | null): ProfileState | null {
  if (!account) return null;
  const { data } = account, rows = data[80];
  if (account.address !== binding.profile || account.programAddress !== VAULT_PROGRAM || new TextDecoder().decode(data.slice(0, 8)) !== 'CFVLT002' ||
    keyAt(data, 8) !== binding.owner || rows > 4 || data.length !== 1400 + rows * 5120 + (rows === 4 ? 64 : 0) ||
    (data[81] !== 0 && data[81] !== 1) || (data[81] === 1 && rows !== 4) || !equal(Uint8Array.from(data.slice(40, 72)), deployment)) {
    throw new Error('The on-chain profile does not match this wallet and genesis-derived deployment. Do not enroll or sign.');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { rows, active: data[81] === 1, nonce: view.getBigUint64(72, true), epoch: BigInt(view.getUint32(82, true)),
    deployment, publicKey: Uint8Array.from(data.slice(88, 1400)), slot: account.slot };
}
export async function readNativeProfile(config: NativeLocalConfiguration, owner: string, signal?: AbortSignal, minSlot?: bigint) {
  const rpc = await verifyNativeDeployment(config, signal), binding = await credentialBinding(owner, config.genesis);
  const deployment = await credentialDeployment(config.genesis);
  const profile = decodeEnrollmentProfile(binding, deployment, await rpc.account(binding.profile, minSlot, signal));
  return { rpc, binding, deployment, profile };
}

type StoredCredential = { binding?: CredentialBinding; envelope?: EncryptedCredential; fingerprint?: string; unlocked: boolean };
/** The unencrypted key never enters React state, storage, Turnkey or a network request. */
export class NativeCredentialSession {
  private storage: Pick<Storage, 'getItem' | 'setItem'>;
  private value: StoredCredential = { unlocked: false };
  private credential?: LocalCredential;
  private generation = 0;
  private abort = new AbortController();
  private listeners = new Set<() => void>();
  constructor(storage: Pick<Storage, 'getItem' | 'setItem'>) { this.storage = storage; }
  getSnapshot = () => this.value;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(patch: Partial<StoredCredential>) { this.value = { ...this.value, ...patch }; for (const listener of this.listeners) listener(); }
  private storageKey(binding: CredentialBinding) { return 'counterflow.credential.v1.' + binding.genesis + '.' + binding.owner; }
  lock = () => { ++this.generation; this.abort.abort(); this.abort = new AbortController(); this.credential?.lock(); this.credential = undefined; this.publish({ unlocked: false }); };
  async configure(binding?: CredentialBinding) {
    this.lock(); const generation = this.generation;
    this.value = { binding, unlocked: false }; this.publish({});
    if (!binding) return;
    const saved = this.storage.getItem(this.storageKey(binding));
    if (!saved) return;
    const envelope = await parseEncryptedCredential(saved, binding), fingerprint = await credentialFingerprint(credentialPublicKey(envelope));
    if (generation !== this.generation) return;
    this.publish({ envelope, fingerprint });
  }
  private async install(envelope: EncryptedCredential, credential: LocalCredential, generation: number) {
    try {
      const fingerprint = await credentialFingerprint(credential.publicKey);
      if (generation !== this.generation) throw new Error('The credential was locked while approval was pending. Unlock it again.');
      const encoded = JSON.stringify(envelope), key = this.storageKey(credential.binding);
      this.storage.setItem(key, encoded);
      if (this.storage.getItem(key) !== encoded) throw new Error('Encrypted credential could not be saved. Allow local storage before enrollment.');
      this.credential?.lock(); this.credential = credential;
      this.publish({ envelope, fingerprint, unlocked: true });
    } catch (error) { credential.lock(); throw error; }
  }
  async create(passphrase: string) {
    if (!this.value.binding || this.value.envelope) throw new Error('Use the existing credential or import its encrypted backup.');
    const generation = this.generation, { envelope, credential } = await createLocalCredential(this.value.binding, passphrase);
    await this.install(envelope, credential, generation);
  }
  async unlock(passphrase: string) {
    if (!this.value.binding || !this.value.envelope) throw new Error('Import your encrypted credential backup first.');
    const generation = this.generation, credential = await unlockLocalCredential(this.value.envelope, this.value.binding, passphrase);
    await this.install(this.value.envelope, credential, generation);
  }
  async importBackup(text: string, passphrase: string, publicKey?: Uint8Array) {
    if (!this.value.binding) throw new Error('Connect a configured local wallet first.');
    const generation = this.generation, envelope = await parseEncryptedCredential(text, this.value.binding);
    if (publicKey && !equal(credentialPublicKey(envelope), publicKey)) throw new Error('This backup does not match the on-chain credential.');
    const credential = await unlockLocalCredential(envelope, this.value.binding, passphrase);
    await this.install(envelope, credential, generation);
  }
  exportBackup() {
    if (!this.value.envelope) throw new Error('No encrypted credential is stored for this wallet.');
    return JSON.stringify(this.value.envelope, null, 2);
  }
  lease() {
    const credential = this.credential, generation = this.generation, signal = this.abort.signal;
    if (!credential || credential.locked) throw new Error('Unlock the independent credential first.');
    const assert = () => { if (generation !== this.generation || credential !== this.credential || credential.locked || signal.aborted) throw new Error('The independent credential is locked. Review the operation again.'); };
    return { credential, signal, assert };
  }
}
export const nativeCredentialSession = new NativeCredentialSession({ getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) });

function matchesCredential(profile: ProfileState | null, credential: LocalCredential) {
  if (profile && !equal(profile.publicKey, credential.publicKey)) throw new Error('Unlock the credential enrolled on this profile. This local key does not match.');
}
function matchesBinding(binding: CredentialBinding, credential: LocalCredential) {
  if (binding.owner !== credential.binding.owner || binding.genesis !== credential.binding.genesis || binding.profile !== credential.binding.profile) throw new Error('Credential is bound to a different wallet or deployment. Unlock the correct backup.');
}
export function nextEnrollmentInstruction(binding: CredentialBinding, deployment: Uint8Array, profile: ProfileState | null, credential: LocalCredential) {
  if (credential.binding.owner !== binding.owner || credential.binding.genesis !== binding.genesis || credential.binding.profile !== binding.profile) throw new Error('Credential binding changed.');
  matchesCredential(profile, credential);
  if (!profile) return { label: 'Create protected profile', instruction: enrollProfile(binding, deployment, credential.publicKey) };
  if (profile.active) return null;
  if (profile.rows < 4) return { label: `Prepare credential ${profile.rows + 1}/4`, instruction: prepareProfile(binding) };
  return { label: 'Activate protected profile', instruction: activateProfile(binding, credential.sign(enrollmentMessage(binding, deployment, credential.publicKey))) };
}
export async function enrollNativeProfile(config: NativeLocalConfiguration, owner: string, sender: NativeSender, progress: (message: string) => void, session = nativeCredentialSession) {
  const lease = session.lease();
  let minSlot: bigint | undefined;
  for (let step = 0; step < 7; step++) {
    lease.assert();
    const state = await readNativeProfile(config, owner, lease.signal, minSlot);
    lease.assert();
    const next = nextEnrollmentInstruction(state.binding, state.deployment, state.profile, lease.credential);
    if (!next) { progress('Active profile observed at confirmed commitment.'); return state; }
    progress(next.label);
    const receipt = await sender([next.instruction], config, 'Vault enrollment · ' + next.label, lease.signal);
    lease.assert();
    if (!['confirmed', 'finalized'].includes(receipt.status) || !receipt.slot) throw new Error('Enrollment paused. Check the saved signature before continuing; no later step was sent.');
    minSlot = BigInt(receipt.slot);
  }
  throw new Error('Enrollment did not reach an active profile. Refresh its on-chain state before continuing.');
}

export function checkedNativeMint(account: ChainAccount | null, mint: Address, program: Address) {
  if (!account || account.address !== mint || account.programAddress !== program) throw new Error('Configured token mint is unavailable or has the wrong owner.');
  const state = getMintDecoder().decode(account.data);
  const extensions = state.extensions.__option === 'Some' ? state.extensions.value : [];
  if (!state.isInitialized || state.decimals !== 6 || state.freezeAuthority.__option !== 'None') throw new Error('This native market requires initialized six-decimal mints without freeze authority.');
  if (program === TOKEN_2022_PROGRAM) {
    const kinds = extensions.map(item => item.__kind), hook = extensions.find(item => item.__kind === 'TransferHook');
    const pointer = extensions.find(item => item.__kind === 'MetadataPointer'), metadata = extensions.find(item => item.__kind === 'TokenMetadata');
    if (state.mintAuthority.__option !== 'None' || new Set(kinds).size !== kinds.length || kinds.some(kind => !['TransferHook', 'MetadataPointer', 'TokenMetadata'].includes(kind)) ||
      !hook || hook.programId !== HOOK_PROGRAM || hook.authority !== SYSTEM_PROGRAM ||
      (!!pointer !== !!metadata) || (pointer && (pointer.authority.__option !== 'None' || pointer.metadataAddress.__option !== 'Some' || pointer.metadataAddress.value !== mint)) ||
      (metadata && (metadata.updateAuthority.__option !== 'None' || metadata.mint !== mint))) throw new Error('Base mint does not have the expected immutable native hook and metadata configuration.');
  }
  if (program === TOKEN_PROGRAM && (account.data.length !== 82 || extensions.length)) throw new Error('Quote mint is not a plain SPL token.');
}
export function checkedTokenBalance(account: ChainAccount | null, tokenAddress: Address, mint: Address, owner: Address, program: Address): bigint | null {
  if (!account) return null;
  if (account.address !== tokenAddress || account.programAddress !== program) throw new Error('Token account ownership does not match the configured market.');
  const state = getTokenDecoder().decode(account.data);
  const extensions = state.extensions.__option === 'Some' ? state.extensions.value : [];
  const kinds = extensions.map(item => item.__kind), hook = extensions.find(item => item.__kind === 'TransferHookAccount');
  if (state.mint !== mint || state.owner !== owner || state.state !== 1 || state.delegate.__option !== 'None' || state.closeAuthority.__option !== 'None' || state.isNative.__option !== 'None' ||
    new Set(kinds).size !== kinds.length || (program === TOKEN_PROGRAM && (account.data.length !== 165 || extensions.length)) ||
    (program === TOKEN_2022_PROGRAM && (!hook || hook.transferring || kinds.some(kind => !['ImmutableOwner', 'TransferHookAccount'].includes(kind))))) throw new Error('Token account identity, state, extensions or authority does not match protected custody.');
  return state.amount;
}
export async function readNativeTradingState(config: NativeLocalConfiguration, owner: string, baseMint: string, quoteMint: string, signal?: AbortSignal) {
  const rpc = await verifyNativeDeployment(config, signal), accounts = await deriveNativeMarketAccounts(address(owner), address(baseMint), address(quoteMint));
  const market = await rpc.account(accounts.market, undefined, signal);
  if (!market) throw new Error('No native market exists for these configured mints.');
  const state = decodeNativeMarket(accounts, market), binding = await credentialBinding(owner, config.genesis), deployment = await credentialDeployment(config.genesis);
  const profileAccount = await rpc.account(accounts.profile, market.slot, signal), profile = decodeEnrollmentProfile(binding, deployment, profileAccount);
  const slot = profileAccount?.slot ?? market.slot;
  const [walletBase, walletQuote] = await Promise.all([associatedToken(accounts.owner, accounts.baseMint, TOKEN_2022_PROGRAM), associatedToken(accounts.owner, accounts.quoteMint, TOKEN_PROGRAM)]);
  const definitions = [
    { key: 'protectedBase', address: accounts.baseUser, mint: accounts.baseMint, owner: accounts.profile, program: TOKEN_2022_PROGRAM },
    { key: 'protectedQuote', address: accounts.quoteUser, mint: accounts.quoteMint, owner: accounts.profile, program: TOKEN_PROGRAM },
    { key: 'walletBase', address: walletBase, mint: accounts.baseMint, owner: accounts.owner, program: TOKEN_2022_PROGRAM },
    { key: 'walletQuote', address: walletQuote, mint: accounts.quoteMint, owner: accounts.owner, program: TOKEN_PROGRAM },
  ] as const;
  const [base, quote, ...tokens] = await Promise.all([accounts.baseMint, accounts.quoteMint, ...definitions.map(item => item.address)].map(key => rpc.account(key, slot, signal)));
  checkedNativeMint(base, accounts.baseMint, TOKEN_2022_PROGRAM); checkedNativeMint(quote, accounts.quoteMint, TOKEN_PROGRAM);
  const balances = Object.fromEntries(definitions.map((definition, i) => [definition.key, checkedTokenBalance(tokens[i], definition.address, definition.mint, definition.owner, definition.program)])) as Record<typeof definitions[number]['key'], bigint | null>;
  const latestSlot = [market, profileAccount, base, quote, ...tokens].reduce((latest, account) => account && account.slot > latest ? account.slot : latest, slot);
  return { accounts, binding, profile, deployment, state, slot: latestSlot, marketSlot: market.slot, readAt: Date.now(), balances, walletBase, walletQuote };
}
export type NativeTradingState = Awaited<ReturnType<typeof readNativeTradingState>>;
export type NativeTradeReview = { state: NativeTradingState; side: 'buy' | 'sell'; amount: bigint; quote: Quote; minimum: bigint; slippageBps: number };
export function reviewNativeTrade(state: NativeTradingState, side: 'buy' | 'sell', amount: bigint, slippageBps: number): NativeTradeReview {
  if (!state.profile?.active) throw new Error('Enroll and activate the protected profile before trading.');
  const quote = swap(state.state, side, amount), balance = side === 'buy' ? state.balances.protectedQuote : state.balances.protectedBase;
  if (state.balances.protectedBase === null || state.balances.protectedQuote === null) throw new Error('Set up protected token accounts in your vault first.');
  if (balance === null || balance < quote.input) throw new Error('The protected balance is insufficient. Deposit funds in your vault first.');
  const minimum = minimumOutput(quote.output, slippageBps);
  if (minimum <= 0n) throw new Error('Minimum output must be positive. Increase the trade amount.');
  return { state, side, amount, quote, minimum, slippageBps };
}
export async function executeNativeTrade(config: NativeLocalConfiguration, review: NativeTradeReview, sender: NativeSender, session = nativeCredentialSession) {
  const lease = session.lease(), previous = review.state;
  const current = await readNativeTradingState(config, previous.accounts.owner, previous.accounts.baseMint, previous.accounts.quoteMint, lease.signal);
  lease.assert(); matchesBinding(current.binding, lease.credential); matchesCredential(current.profile, lease.credential);
  if (Date.now() - previous.readAt > 60_000 || !current.profile?.active || current.profile.nonce !== previous.profile?.nonce || current.profile.epoch !== previous.profile?.epoch || current.state.phase !== previous.state.phase) throw new Error('The reviewed quote or authorization state changed. Refresh and review the trade again.');
  const latest = reviewNativeTrade(current, review.side, review.amount, review.slippageBps);
  if (latest.quote.output < review.minimum || latest.quote.fee > review.quote.fee || latest.quote.input > review.amount) throw new Error('The market moved beyond the reviewed bounds. Refresh the quote before signing.');
  const order = buildNativeOrder(current.accounts, { deployment: current.deployment, epoch: current.profile.epoch, nonce: current.profile.nonce,
    expirySlot: current.slot + 100n, phase: current.state.phase as 'curve' | 'amm', side: review.side, maxInput: review.amount, minOutput: review.minimum, maxFee: review.quote.fee });
  const proof = lease.credential.sign(order.intent); lease.assert();
  return sender([order.instruction(proof)], config, 'Protected native ' + review.side, lease.signal);
}
export async function baseFundingInstruction(state: NativeTradingState, amount: bigint, withdrawal: boolean, session = nativeCredentialSession) {
  const lease = session.lease(); matchesBinding(state.binding, lease.credential); matchesCredential(state.profile, lease.credential);
  if (!state.profile?.active || amount <= 0n) throw new Error('An active profile and positive amount are required.');
  const source = withdrawal ? state.accounts.baseUser : state.walletBase, destination = withdrawal ? state.walletBase : state.accounts.baseUser;
  const balance = withdrawal ? state.balances.protectedBase : state.balances.walletBase;
  if (balance === null || balance < amount) throw new Error('The source token account has insufficient funds.');
  const transfer = await buildNativeTransfer(state.accounts, { deployment: state.deployment, epoch: state.profile.epoch, nonce: state.profile.nonce,
    expirySlot: state.slot + 100n, operation: withdrawal ? 'withdraw' : 'transfer', source, destination, amount });
  lease.assert(); return { instruction: transfer.instruction(lease.credential.sign(transfer.intent)), signal: lease.signal };
}
export type NativeFundingReview = { state: NativeTradingState; asset: 'base' | 'quote'; amount: bigint; withdrawal: boolean };
export async function executeNativeFunding(config: NativeLocalConfiguration, review: NativeFundingReview, sender: NativeSender, session = nativeCredentialSession) {
  const lease = session.lease(), prior = review.state;
  const state = await readNativeTradingState(config, prior.accounts.owner, prior.accounts.baseMint, prior.accounts.quoteMint, lease.signal);
  lease.assert(); matchesBinding(state.binding, lease.credential); matchesCredential(state.profile, lease.credential);
  if (!state.profile?.active || state.profile.nonce !== prior.profile?.nonce || state.profile.epoch !== prior.profile?.epoch) throw new Error('Authorization state changed. Review this transfer again.');
  if (Object.values(state.balances).some(value => value === null)) throw new Error('Set up all token accounts before transferring.');
  let instruction: Instruction;
  if (review.asset === 'base') instruction = (await baseFundingInstruction(state, review.amount, review.withdrawal, session)).instruction;
  else {
    const balance = review.withdrawal ? state.balances.protectedQuote : state.balances.walletQuote;
    if (review.amount <= 0n || balance === null || balance < review.amount) throw new Error('The source account has insufficient quote tokens.');
    if (review.withdrawal) {
      const transfer = await buildNativeQuoteWithdrawal(state.accounts, { deployment: state.deployment, nonce: state.profile.nonce, epoch: state.profile.epoch, expirySlot: state.slot + 100n, amount: review.amount });
      instruction = transfer.instruction(lease.credential.sign(transfer.intent));
    } else instruction = await depositNativeQuote(state.accounts, review.amount);
  }
  lease.assert();
  return sender([instruction], config, 'Vault ' + (review.withdrawal ? 'withdrawal' : 'deposit'), lease.signal);
}
export async function setupNativeTokenAccounts(config: NativeLocalConfiguration, state: NativeTradingState, sender: NativeSender, signal: AbortSignal) {
  if (!state.profile?.active) throw new Error('Activate the protected profile before creating its token accounts.');
  return sender([await prepareVaultTokenAccounts(state.accounts)], config, 'Vault token account setup', signal);
}
export async function graduateNativeMarket(config: NativeLocalConfiguration, reviewed: NativeTradingState, sender: NativeSender) {
  const state = await readNativeTradingState(config, reviewed.accounts.owner, reviewed.accounts.baseMint, reviewed.accounts.quoteMint);
  if (state.state.phase !== 'ready' || state.state.sold !== reviewed.state.sold || state.state.reserve !== reviewed.state.reserve) throw new Error('The market is no longer at the reviewed graduation state. Refresh it before signing.');
  return sender([graduateMarket(state.accounts)], config, 'Graduate native market');
}
