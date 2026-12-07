import { getAddressEncoder } from '@solana/kit';
import type { Wallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { SolanaSignTransaction, type SolanaSignTransactionFeature, type SolanaTransactionVersion } from '@solana/wallet-standard-features';
import { LOCAL_CHAIN, type SolanaChain } from './native-transaction.ts';

type ConnectFeature = { connect(): Promise<{ accounts: readonly WalletAccount[] }> };
type EventsFeature = { on(event: 'change', callback: (change: Partial<Pick<Wallet, 'accounts' | 'chains' | 'features'>>) => void): () => void };
type DisconnectFeature = { disconnect(): Promise<void> };

export interface ConnectedWallet {
  name: string;
  address: string;
  accounts: readonly { address: string; label?: string; chains: readonly string[] }[];
  /** Supported chains, not an inferred active wallet network. */
  chains: readonly string[];
  supportedTransactionVersions: readonly SolanaTransactionVersion[];
  canSignTransaction: boolean;
  tracksChanges: boolean;
  nativeLocalReady: boolean;
  protectedNativeReady: boolean;
}

export interface WalletState {
  wallets: readonly Wallet[];
  connected: ConnectedWallet | null;
  busy: boolean;
  error: string;
  revision: number;
}

function validAccount(account: WalletAccount, wallet: Wallet) {
  try {
    const bytes = getAddressEncoder().encode(account.address as Parameters<ReturnType<typeof getAddressEncoder>['encode']>[0]);
    return bytes.length === 32 && account.publicKey.length === 32 && bytes.every((byte, i) => byte === account.publicKey[i]) &&
      account.chains.some(chain => chain.startsWith('solana:') && wallet.chains.includes(chain));
  } catch { return false; }
}

/** Owns Wallet Standard subscriptions. Never persists a claimed connection or private material. */
export class WalletController {
  private registry: Pick<Wallets, 'get' | 'on'>;
  private current: Wallet | null = null;
  private selected: WalletAccount | null = null;
  private offWallet?: () => void;
  private offRegistry: Array<() => void> = [];
  private listeners = new Set<(state: WalletState) => void>();
  private generation = 0;
  private target: SolanaChain = LOCAL_CHAIN;
  private snapshot: WalletState = { wallets: [], connected: null, busy: false, error: '', revision: 0 };

  constructor(registry: Pick<Wallets, 'get' | 'on'>) { this.registry = registry; }
  get state() { return this.snapshot; }
  /** The chain the pinned deployment's genesis requires (see chainForGenesis). Readiness is reported for it only. */
  setTargetChain(chain: SolanaChain) {
    if (!chain.startsWith('solana:')) throw new Error('Invalid Solana chain.');
    if (chain === this.target) return;
    this.target = chain;
    this.refreshAccounts();
  }
  subscribe(listener: (state: WalletState) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private publish(patch: Partial<WalletState>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener(this.snapshot);
  }
  start() {
    if (this.offRegistry.length) return;
    const refresh = () => {
      const wallets = this.registry.get().filter(wallet => wallet.chains.some(chain => chain.startsWith('solana:')));
      if (this.current && !wallets.includes(this.current)) this.clear('The connected wallet is no longer available. Reconnect to continue.');
      this.publish({ wallets });
    };
    this.offRegistry = [this.registry.on('register', refresh), this.registry.on('unregister', refresh)];
    refresh();
  }
  stop() {
    for (const off of this.offRegistry) off();
    this.offRegistry = [];
    this.clear();
  }
  private clear(error = '') {
    this.generation++;
    this.offWallet?.(); this.offWallet = undefined;
    this.current = null; this.selected = null;
    this.publish({ connected: null, busy: false, error, revision: this.snapshot.revision + 1 });
  }
  private refreshAccounts(accounts: readonly WalletAccount[] = this.current?.accounts ?? []) {
    const wallet = this.current;
    if (!wallet) return;
    const valid = accounts.filter(account => wallet.accounts.includes(account) && validAccount(account, wallet));
    this.selected = valid.find(account => account.address === this.selected?.address) ?? valid[0] ?? null;
    if (!this.selected) { this.clear('The wallet has no authorized Solana account. Reconnect to continue.'); return; }
    const account = this.selected;
    const feature = (wallet.features as Partial<SolanaSignTransactionFeature>)[SolanaSignTransaction];
    const canSignTransaction = account.features.includes(SolanaSignTransaction) && typeof feature?.signTransaction === 'function';
    const versions = canSignTransaction && Array.isArray(feature?.supportedTransactionVersions) ? [...feature.supportedTransactionVersions].filter(version => version === 'legacy' || version === 0 || version === 1) : [];
    const tracksChanges = typeof (wallet.features['standard:events'] as EventsFeature | undefined)?.on === 'function';
    const chains = account.chains.filter(chain => chain.startsWith('solana:') && wallet.chains.includes(chain));
    this.publish({ connected: {
      name: wallet.name, address: account.address, accounts: valid.map(item => ({ address: item.address, label: item.label, chains: [...item.chains] })),
      chains, supportedTransactionVersions: versions, canSignTransaction, tracksChanges,
      nativeLocalReady: tracksChanges && canSignTransaction && chains.includes(this.target) && versions.length > 0,
      protectedNativeReady: tracksChanges && canSignTransaction && chains.includes(this.target) && versions.includes(1),
    }, error: '', revision: this.snapshot.revision + 1 });
  }
  async connect(wallet: Wallet) {
    if (this.snapshot.busy) throw new Error('A wallet request is already in progress.');
    if (!this.registry.get().includes(wallet)) throw new Error('This wallet is no longer registered. Choose an installed wallet.');
    this.clear();
    const request = this.generation;
    this.current = wallet;
    this.publish({ busy: true, error: '' });
    try {
      const events = wallet.features['standard:events'] as EventsFeature | undefined;
      if (typeof events?.on === 'function') {
        this.offWallet = events.on('change', change => {
          if (this.current !== wallet) return;
          // Any wallet change invalidates an approval captured under the prior state.
          this.refreshAccounts(change.accounts ?? wallet.accounts);
        });
      }
      const feature = wallet.features['standard:connect'] as ConnectFeature | undefined;
      if (typeof feature?.connect !== 'function') throw new Error('This wallet does not support Wallet Standard connection.');
      const result = await feature.connect();
      if (request !== this.generation || this.current !== wallet) throw new Error('Wallet connection changed while approval was pending. Reconnect to continue.');
      this.refreshAccounts(result.accounts);
      if (!this.selected) throw new Error('The wallet did not share a valid Solana account.');
    } catch (error) {
      if (request === this.generation) this.clear(error instanceof Error ? error.message : 'Wallet connection failed. Unlock the wallet and retry.');
      throw error;
    } finally { if (request === this.generation) this.publish({ busy: false }); }
  }
  selectAccount(address: string) {
    if (this.snapshot.busy) throw new Error('Wait for the wallet request to finish before selecting an account.');
    const account = this.current?.accounts.find(item => item.address === address);
    if (!account || !this.current || !validAccount(account, this.current)) throw new Error('That Solana account is not authorized by the wallet.');
    this.selected = account;
    this.refreshAccounts();
  }
  async disconnect() {
    const wallet = this.current;
    if (!wallet) return;
    // Cancel an outstanding connect/sign approval locally even if the extension is slow.
    this.generation++;
    const request = this.generation;
    this.publish({ busy: true, revision: this.snapshot.revision + 1 });
    try {
      const feature = wallet.features['standard:disconnect'] as DisconnectFeature | undefined;
      if (typeof feature?.disconnect === 'function') await feature.disconnect();
      if (this.current === wallet) this.clear();
    } catch (error) {
      if (this.current === wallet) this.publish({ busy: false, error: 'The wallet could not disconnect. Retry or remove this site in your wallet settings.' });
      throw error;
    } finally { if (request === this.generation) this.publish({ busy: false }); }
  }
  /** Capture authorization before an async operation; assertCurrent must run again before sending. */
  capture() {
    if (!this.current || !this.selected || this.snapshot.busy) throw new Error('Connect an available Solana wallet first.');
    const wallet = this.current;
    const account = this.selected;
    const revision = this.snapshot.revision;
    const assertCurrent = () => {
      if (wallet !== this.current || revision !== this.snapshot.revision || account !== this.selected ||
          !wallet.accounts.includes(account) || !validAccount(account, wallet)) {
        throw new Error('Wallet account, network support or capabilities changed. Review the operation again.');
      }
    };
    assertCurrent();
    return { wallet, account, revision, assertCurrent };
  }
}
