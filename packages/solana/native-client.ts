import { address, getAddressDecoder, getBase64EncodedWireTransaction, getBase64Encoder, getSignatureFromTransaction, getTransactionDecoder, getTransactionEncoder, type Address, type Blockhash, type Instruction, type ReadonlyUint8Array, type Signature } from '@solana/kit';
import type { SolanaTransactionVersion } from '@solana/wallet-standard-features';
import { createLocalNativeRpc } from './local-rpc.ts';
import { chainForGenesis, compileNativeTransaction, signNativeLocalTransaction, supportsNativeWalletVersion } from './native-transaction.ts';
import { HOOK_PROGRAM, VAULT_PROGRAM } from './native-market.ts';
import { programDataPin } from './program-pin.ts';
import type { WalletController } from './wallet-controller.ts';
import { preferNativeReceipt, retainNativeReceiptHistory } from './native-receipt-store.ts';

const UPGRADEABLE_LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');
const PUBLIC_GENESIS = new Set([
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
]);

export interface NativeProgramIdentity {
  address: Address;
  loader: Address;
  /** SHA-256 of the expected executable account bytes. */
  dataSha256: string;
  /**
   * Required for upgradeable programs: the program-data account, its upgrade authority (null when
   * the program is immutable) and the SHA-256 of its code. See `programDataPin` for what is hashed.
   */
  programData?: { address: Address; authority: Address | null; codeSha256: string };
}
export interface NativeLocalConfiguration {
  endpoint: string;
  genesis: Blockhash;
  programs: readonly NativeProgramIdentity[];
  transactionVersions?: readonly SolanaTransactionVersion[];
  /** Recorded target-runtime evidence; this is configuration, not a runtime attestation. */
  v1RuntimeEvidence?: string;
}
export type NativeReceiptStatus = 'submitting' | 'simulation-failed' | 'submitted' | 'submission-unknown' |
  'processed' | 'confirmed' | 'finalized' | 'failed' | 'expired' | 'not-submitted';
export interface NativeReceipt {
  signature: Signature;
  owner: string;
  label: string;
  status: NativeReceiptStatus;
  version: SolanaTransactionVersion;
  wireBytes: number;
  lastValidBlockHeight: string;
  slot?: string;
  createdAt: number;
  checkedAt?: number;
  error?: string;
  persistenceWarning?: string;
  /** Signed wire bytes (base64). Rebroadcast unchanged while unconfirmed; one signature, one effect. */
  wire?: string;
  /** Last time `wire` was broadcast (ms). Rebroadcast waits REBROADCAST_MS after it. */
  broadcastAt?: number;
  configuration: NativeLocalConfiguration;
}
export interface NativeReceiptStore { load(): NativeReceipt[]; save(receipts: readonly NativeReceipt[]): void }

/**
 * Reviewed public deployments. A public genesis is accepted only with exactly these pins:
 * program accounts, and for each program-data account its upgrade authority and code hash.
 * Devnet only (deploy/devnet/programs.json). Mainnet and testnet have no reviewed deployment.
 */
const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111';
/** Devnet: the vault's governance PDA holds both upgrade authorities. */
const GOVERNANCE = address('D1mvtiJj5pGnj1wiZTxf28KAaaKj4gz8LikQSAhSjSck');
export const REVIEWED_PUBLIC_DEPLOYMENTS: Readonly<Record<string, readonly NativeProgramIdentity[]>> = {
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: [
    { address: address('9PrJMajbAuiGUroFEKLp1v7XFWkyt1dTHTqDznSArcgY'), loader: address(UPGRADEABLE),
      dataSha256: '736a549ed1c9c893b85afb5ffe5d57e26675832c59ff2ebb1b67a0ae2737f83e',
      programData: { address: address('5P6HsHMzy1sLWaehWGrAW56S58p5ZAcKBsgSLxrddAH5'), authority: GOVERNANCE, codeSha256: 'a9e9e97bf77c13eaef22fd37c4f8d81b93b1efdbb25a20dcd90488cea3b88bc9' } },
    { address: address('F3uyD8NsH8XQeHb6pgWZBMKHWLDjU761juWQuSZ7tQju'), loader: address(UPGRADEABLE),
      dataSha256: '33229c9a06740d6b6dea111dcd261bb8caade70be7cc4f87553bbb3e1fc408a9',
      programData: { address: address('Ai2EwgtAogbuo8fKPzbFx7zCgxhYLfswiWiBdu1S4LWi'), authority: GOVERNANCE, codeSha256: 'b4c3487ef1a39df788ac3ac8cb5afc0dbfad563542cb37ac571370ab7a49bf20' } },
  ],
};
const pinKey = (p: NativeProgramIdentity) => [p.address, p.loader, p.dataSha256.toLowerCase(), p.programData?.address ?? '', p.programData?.authority ?? '', p.programData?.codeSha256.toLowerCase() ?? ''].join('|');

export function validateNativeConfiguration(configuration: NativeLocalConfiguration) {
  // The RPC constructor accepts only loopback or a reviewed public endpoint for this genesis.
  if (PUBLIC_GENESIS.has(configuration.genesis)) {
    const reviewed = REVIEWED_PUBLIC_DEPLOYMENTS[configuration.genesis];
    const pins = (list: readonly NativeProgramIdentity[]) => list.map(pinKey).sort().join(';');
    if (!reviewed) throw new Error('This public cluster has no reviewed Counterflow deployment. Do not sign.');
    if (pins(configuration.programs) !== pins(reviewed)) throw new Error('Public cluster execution requires the exact reviewed program pins. Do not sign.');
  }
  address(configuration.genesis);
  if (!configuration.programs.length) throw new Error('Pin the local deployment program identities before signing.');
  const unique = new Set<string>();
  for (const identity of configuration.programs) {
    if (!( [VAULT_PROGRAM, HOOK_PROGRAM] as readonly Address[]).includes(identity.address) || unique.has(identity.address) ||
      !/^[a-f0-9]{64}$/i.test(identity.dataSha256) || (identity.programData && !/^[a-f0-9]{64}$/i.test(identity.programData.codeSha256 ?? ''))) {
      throw new Error('Invalid or duplicate Counterflow program identity.');
    }
    address(identity.loader);
    if (identity.programData) { address(identity.programData.address); if (identity.programData.authority !== null) address(identity.programData.authority); }
    if (identity.loader === UPGRADEABLE_LOADER && !identity.programData) throw new Error('Pin the upgradeable program-data account and code hash.');
    unique.add(identity.address);
  }
  if (!unique.has(VAULT_PROGRAM) || !unique.has(HOOK_PROGRAM)) throw new Error('Pin both the native vault and transfer-hook program identities.');
  const versions = configuration.transactionVersions ?? ['legacy', 0];
  if (!versions.length || versions.some(version => !['legacy', 0, 1].includes(version))) throw new Error('Invalid local runtime transaction versions.');
  if (versions.includes(1) && !configuration.v1RuntimeEvidence?.trim()) throw new Error('Record target-runtime v1 evidence before enabling large protected transactions.');
  return createLocalNativeRpc(configuration.endpoint, configuration.genesis, versions);
}
const REBROADCAST_MS = 2_000;
const wireMatches = (wire: string, signature: string) => {
  try { return getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(wire))) === signature; }
  catch { return false; }
};
const hash = async (data: ReadonlyUint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(data))), byte => byte.toString(16).padStart(2, '0')).join('');
async function verifyPrograms(configuration: NativeLocalConfiguration, rpc: ReturnType<typeof createLocalNativeRpc>, signal?: AbortSignal) {
  await Promise.all(configuration.programs.map(async expected => {
    const actual = await rpc.account(expected.address, undefined, signal);
    if (!actual || !actual.executable || actual.programAddress !== expected.loader || await hash(actual.data) !== expected.dataSha256.toLowerCase()) {
      throw new Error('Local program identity does not match the reviewed configuration. Do not sign; verify the deployment.');
    }
    if (expected.loader === UPGRADEABLE_LOADER) {
      const pointer = actual.data.length === 36 && new DataView(actual.data.buffer, actual.data.byteOffset).getUint32(0, true) === 2
        ? getAddressDecoder().decode(actual.data.slice(4)) : null;
      if (pointer !== expected.programData!.address) throw new Error('Upgradeable program-data address does not match the deployment.');
      const code = await rpc.account(expected.programData!.address, actual.slot, signal);
      // Authority and code only: the deployment slot and zero padding change when anyone extends the program.
      const pin = code && !code.executable && code.programAddress === expected.loader ? await programDataPin(code.data) : null;
      if (!pin || pin.authority !== expected.programData!.authority || pin.codeSha256 !== expected.programData!.codeSha256.toLowerCase()) {
        throw new Error('Local program code or upgrade authority changed. Verify the deployment before signing.');
      }
    }
  }));
}

/** Read gate for the configured deployment. This verifies identity, not transaction execution. */
export async function verifyNativeDeployment(configuration: NativeLocalConfiguration, signal?: AbortSignal) {
  const config = structuredClone(configuration);
  const rpc = validateNativeConfiguration(config);
  await verifyPrograms(config, rpc, signal);
  return rpc;
}

/** Wallet approval → exact signed bytes → preflight → send → signature reconciliation. Localnet only. */
export function createNativeWalletClient(controller: WalletController, store?: NativeReceiptStore) {
  let receipts: NativeReceipt[] = [];
  const listeners = new Set<(receipts: readonly NativeReceipt[], busy: boolean) => void>();
  let busy = false;
  const restore = () => {
    const merged = new Map(receipts.map(receipt => [receipt.signature, receipt]));
    for (const receipt of store?.load() ?? []) {
      try {
        validateNativeConfiguration(receipt.configuration);
        if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(receipt.signature) || !/^\d+$/.test(receipt.lastValidBlockHeight) || !Number.isFinite(receipt.createdAt) ||
          (receipt.checkedAt !== undefined && !Number.isFinite(receipt.checkedAt)) ||
          !['submitting', 'simulation-failed', 'submitted', 'submission-unknown', 'processed', 'confirmed', 'finalized', 'failed', 'expired', 'not-submitted'].includes(receipt.status)) continue;
        const restored = { ...receipt, status: receipt.status === 'submitting' ? 'submission-unknown' as const : receipt.status };
        if (restored.wire !== undefined && !wireMatches(restored.wire, restored.signature)) delete restored.wire;
        const previous = merged.get(receipt.signature);
        merged.set(receipt.signature, previous ? preferNativeReceipt(previous, restored) : restored);
      } catch { /* Ignore malformed local history; it is never execution authority. */ }
    }
    receipts = retainNativeReceiptHistory([...merged.values()]);
  };
  try { restore(); } catch { /* A pre-send write is still mandatory below. */ }
  const emit = () => { for (const listener of listeners) listener(receipts, busy); };
  const refresh = () => { try { restore(); } catch { /* Retain in-memory receipts when storage is inaccessible. */ } emit(); };
  const assertNoPending = (owner: string, genesis: string, ownSignature?: Signature) => {
    refresh();
    if (receipts.some(receipt => receipt.signature !== ownSignature && receipt.owner === owner && receipt.configuration.genesis === genesis &&
      ['submitting', 'submitted', 'submission-unknown', 'processed'].includes(receipt.status))) {
      throw new Error('Reconcile the pending native receipt before submitting another operation.');
    }
  };
  const record = (receipt: NativeReceipt, mustPersist = false) => {
    try { restore(); } catch { /* The save below reports persistence failure. */ }
    const previous = receipts.find(item => item.signature === receipt.signature);
    if (previous) receipt = preferNativeReceipt(previous, receipt);
    receipts = retainNativeReceiptHistory([receipt, ...receipts.filter(item => item.signature !== receipt.signature)]);
    try { store?.save(receipts); }
    catch {
      if (mustPersist) {
        receipt.status = 'not-submitted'; receipt.error = 'Receipt storage failed. Allow browser storage and review again; nothing was submitted.';
        emit(); throw new Error(receipt.error);
      }
      receipt.persistenceWarning = 'Receipt could not be saved. Keep this page open and copy its signature before leaving.';
    }
    emit();
    return receipt;
  };
  async function reconcile(signature: Signature, signal?: AbortSignal) {
    refresh();
    const receipt = receipts.find(item => item.signature === signature);
    if (!receipt) throw new Error('No local receipt exists for that signature.');
    if (['simulation-failed', 'not-submitted', 'finalized', 'failed', 'expired'].includes(receipt.status)) return receipt;
    const rpc = validateNativeConfiguration(receipt.configuration);
    try {
      const status = await rpc.status(signature, signal);
      if (status) {
        if (status.err !== null) return record({ ...receipt, status: 'failed', slot: String(status.slot), checkedAt: Date.now(), error: 'The local validator reported transaction failure. Network fees may still apply.' });
        const commitment = status.confirmationStatus;
        return record({ ...receipt, status: commitment === 'finalized' ? 'finalized' : commitment === 'confirmed' ? 'confirmed' : 'processed',
          slot: String(status.slot), checkedAt: Date.now(), error: undefined });
      }
      const height = await rpc.blockHeight(signal);
      // Public RPCs drop packets. While the blockhash is valid, resend the identical signed bytes
      // (same signature: at most one effect), no sooner than REBROADCAST_MS after the last send.
      let broadcastAt = receipt.broadcastAt;
      if (height <= BigInt(receipt.lastValidBlockHeight) && receipt.wire && wireMatches(receipt.wire, signature) &&
        Date.now() - (receipt.broadcastAt ?? receipt.createdAt) >= REBROADCAST_MS) {
        await rpc.rebroadcast(receipt.wire, signal);
        broadcastAt = Date.now();
      }
      // Check status once more after expiry to avoid racing a response that landed between reads.
      if (height > BigInt(receipt.lastValidBlockHeight)) {
        const finalStatus = await rpc.status(signature, signal);
        if (!finalStatus) return record({ ...receipt, status: 'expired', checkedAt: Date.now(), error: 'The blockhash expired without an observed signature. Verify the local ledger before reviewing a new transaction.' });
        return record({ ...receipt, status: finalStatus.err !== null ? 'failed' : finalStatus.confirmationStatus === 'finalized' ? 'finalized' : finalStatus.confirmationStatus === 'confirmed' ? 'confirmed' : 'processed', slot: String(finalStatus.slot), checkedAt: Date.now() });
      }
      return record({ ...receipt, status: 'submission-unknown', checkedAt: Date.now(), broadcastAt, error: 'No signature status is available yet. Check this receipt again before retrying the operation.' });
    } catch (error) {
      return record({ ...receipt, checkedAt: Date.now(), error: 'Confirmation is unavailable. Retry this signature lookup; do not submit a replacement yet.' });
    }
  }
  return {
    get receipts(): readonly NativeReceipt[] { return receipts; },
    get busy() { return busy; },
    subscribe(listener: (receipts: readonly NativeReceipt[], busy: boolean) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    reconcile,
    refresh,
    async sendNativeInstructions(instructions: readonly Instruction[], configuration: NativeLocalConfiguration, label = 'Native operation', signal?: AbortSignal) {
      if (busy) throw new Error('A native wallet operation is already in progress.');
      // Copy mutable inputs before yielding to RPC or a wallet prompt.
      const config = structuredClone(configuration);
      const planned = instructions.map(instruction => ({ ...instruction, data: instruction.data && Uint8Array.from(instruction.data), accounts: instruction.accounts?.map(account => ({ ...account })) }));
      const rpc = validateNativeConfiguration(config);
      if (!planned.length || planned.some(instruction => !config.programs.some(program => program.address === instruction.programAddress))) {
        throw new Error('Every instruction must target a pinned Counterflow deployment program.');
      }
      const captured = controller.capture();
      if (!controller.state.connected?.tracksChanges) throw new Error('This wallet does not report account changes. Use a wallet with Wallet Standard events for native signing.');
      assertNoPending(captured.account.address, config.genesis);
      busy = true; emit();
      let receipt: NativeReceipt | undefined;
      let submissionAttempted = false;
      try {
        await verifyPrograms(config, rpc, signal);
        const lifetime = await rpc.lifetime(signal);
        captured.assertCurrent();
        const versions = config.transactionVersions ?? ['legacy', 0], chain = chainForGenesis(config.genesis);
        let transaction;
        let version: SolanaTransactionVersion | undefined;
        let issue = 'The selected wallet and local runtime have no compatible transaction version.';
        for (const candidate of ['legacy', 0, 1] as const) {
          if (!versions.includes(candidate) || !supportsNativeWalletVersion(captured.wallet, captured.account, candidate, chain)) continue;
          try { transaction = compileNativeTransaction(address(captured.account.address), planned, lifetime, candidate); version = candidate; break; }
          catch (error) { issue = error instanceof Error ? error.message : issue; }
        }
        if (!transaction || version === undefined) throw new Error(issue);
        const signed = await signNativeLocalTransaction(captured.wallet, captured.account, transaction, versions, chain);
        captured.assertCurrent();
        assertNoPending(captured.account.address, config.genesis);
        await verifyPrograms(config, rpc, signal);
        captured.assertCurrent();
        if (await rpc.blockHeight(signal) > lifetime.lastValidBlockHeight) throw new Error('The transaction expired while awaiting wallet approval. Review it again.');
        captured.assertCurrent();
        assertNoPending(captured.account.address, config.genesis);
        receipt = record({ signature: getSignatureFromTransaction(signed), owner: captured.account.address, label, status: 'submitting',
          version, wireBytes: getTransactionEncoder().encode(signed).length, wire: getBase64EncodedWireTransaction(signed), lastValidBlockHeight: String(lifetime.lastValidBlockHeight), createdAt: Date.now(), configuration: config }, true);
        const result = await rpc.submit(signed, signal, () => {
          captured.assertCurrent();
          assertNoPending(captured.account.address, config.genesis, receipt!.signature);
          submissionAttempted = true;
        });
        receipt = record({ ...receipt, status: result.status, error: result.status === 'simulation-failed' ? 'Signed preflight failed. Nothing was submitted; review the instruction and balances.' : undefined });
        return result.status === 'simulation-failed' ? receipt : await reconcile(result.signature, signal);
      } catch (error) {
        if (receipt && submissionAttempted) return record({ ...receipt, status: 'submission-unknown', error: 'Submission may have reached the validator. Reconcile this signature before reviewing another operation.' });
        if (receipt) record({ ...receipt, status: 'not-submitted', error: error instanceof Error ? error.message : 'The native operation was not submitted.' });
        throw error;
      } finally { busy = false; emit(); }
    },
  };
}
