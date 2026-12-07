import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { deploymentChain } from './deployment-chain.ts';
import { getWallets } from '@wallet-standard/app';
import { toast } from 'sonner';
import type { Instruction, Signature } from '@solana/kit';
import { WalletController, type ConnectedWallet } from '../../../packages/solana/wallet-controller.ts';
import { createNativeWalletClient, type NativeLocalConfiguration, type NativeReceipt } from '../../../packages/solana/native-client.ts';
import { createBrowserNativeReceiptStore, LEGACY_RECEIPTS_KEY, NATIVE_RECEIPT_PREFIX } from '../../../packages/solana/native-receipt-store.ts';
import type { Intent, Lab, Receipt } from '../../../packages/protocol/lab.ts';

const routeEvent = 'counterflow:navigate';
export function navigate(path: string) {
  if (path === '/markets' || path.startsWith('/markets?')) path = '/discover' + path.slice('/markets'.length);
  if (location.pathname + location.search !== path) {
    history.pushState(null, '', path);
    window.dispatchEvent(new Event(routeEvent));
    window.scrollTo(0, 0);
  }
}

export function useRoute() {
  const [route, setRoute] = useState(() => location.pathname + location.search);
  useEffect(() => {
    const change = () => setRoute(location.pathname + location.search);
    addEventListener('popstate', change);
    addEventListener(routeEvent, change);
    return () => { removeEventListener('popstate', change); removeEventListener(routeEvent, change); };
  }, []);
  return route;
}

function initialValue<T>(key: string, fallback: T): T {
  try {
    const item = localStorage.getItem('counterflow.' + key);
    return item === null ? fallback : JSON.parse(item) as T;
  } catch { return fallback; }
}

export function useStored<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(() => initialValue(key, fallback));
  useEffect(() => {
    try { localStorage.setItem('counterflow.' + key, JSON.stringify(value)); } catch {
      toast.error('Preference could not be saved', { id: 'storage-' + key, description: 'Allow site storage, then change this setting again. It remains active for this visit.' });
    }
  }, [key, value]);
  return [value, setValue] as const;
}

type LabSnapshot = ReturnType<Lab['snapshot']>;
type WalletEntry = ReturnType<ReturnType<typeof getWallets>['get']>[number];

interface AppState {
  simulationEnabled: boolean;
  setSimulationEnabled: (value: boolean) => void;
  openWallet: () => void;
  lab: Lab | null;
  snapshot: LabSnapshot | null;
  labError: string;
  startLab: () => Promise<Lab>;
  enroll: () => Promise<void>;
  addSession: (limit: bigint, maximum: bigint) => Promise<void>;
  revokeSession: () => void;
  execute: (intent: Intent) => Promise<Receipt>;
  favorites: string[];
  toggleFavorite: (id: string) => void;
  theme: 'dark' | 'light';
  setTheme: (value: 'dark' | 'light') => void;
  wallets: readonly WalletEntry[];
  wallet: ConnectedWallet | null;
  walletBusy: boolean;
  walletError: string;
  selectWalletAccount: (address: string) => void;
  nativeReceipts: readonly NativeReceipt[];
  nativeBusy: boolean;
  sendNativeInstructions: (instructions: readonly Instruction[], configuration: NativeLocalConfiguration, label?: string, signal?: AbortSignal) => Promise<NativeReceipt>;
  reconcileNativeReceipt: (signature: Signature) => Promise<NativeReceipt>;
  connectWallet: (entry: WalletEntry) => Promise<void>;
  disconnectWallet: () => Promise<void>;
}

const Context = createContext<AppState | null>(null);

export function StateProvider({ children }: { children: ReactNode }) {
  const [simulationEnabled, storeSimulationEnabled] = useStored<boolean>('simulation-enabled', false);
  const [lab, setLab] = useState<Lab | null>(null);
  const [snapshot, setSnapshot] = useState<LabSnapshot | null>(null);
  const [labError, setLabError] = useState('');
  const [favorites, setFavorites] = useStored<string[]>('watchlist', []);
  const [theme, setTheme] = useStored<'dark' | 'light'>('theme', 'dark');
  const [walletController] = useState(() => new WalletController(getWallets()));
  const [walletState, setWalletState] = useState(walletController.state);
  const [nativeClient] = useState(() => createNativeWalletClient(walletController, createBrowserNativeReceiptStore({
    get length() { return localStorage.length; }, key: index => localStorage.key(index),
    getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value), removeItem: key => localStorage.removeItem(key),
  })));
  const [nativeReceipts, setNativeReceipts] = useState(nativeClient.receipts);
  const [nativeBusy, setNativeBusy] = useState(false);
  const connecting = useRef<Promise<Lab> | null>(null);
  const credential = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const simulationAllowed = useRef(simulationEnabled);
  const executionPending = useRef(false);

  function setSimulationEnabled(value: boolean) {
    simulationAllowed.current = value;
    storeSimulationEnabled(value);
    if (!value) {
      credential.current?.fill(0);
      credential.current = null;
      connecting.current = null;
      setLab(null); setSnapshot(null); setLabError('');
    }
    toast.info(value ? 'Simulation enabled' : 'Simulation disabled', { description: value ? 'Sample balances and markets are separate from your wallet. No funds are used.' : 'Sample balances and receipts have been cleared.' });
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const offWallet = walletController.subscribe(setWalletState);
    const offReceipts = nativeClient.subscribe((receipts, busy) => { setNativeReceipts(receipts); setNativeBusy(busy); });
    const refreshReceipts = (event: StorageEvent) => {
      if (event.key === null || event.key === LEGACY_RECEIPTS_KEY || event.key.startsWith(NATIVE_RECEIPT_PREFIX)) nativeClient.refresh();
    };
    addEventListener('storage', refreshReceipts);
    walletController.start();
    setWalletState(walletController.state);
    void deploymentChain().then(chain => walletController.setTargetChain(chain));
    return () => { removeEventListener('storage', refreshReceipts); offWallet(); offReceipts(); walletController.stop(); credential.current?.fill(0); };
  }, [walletController, nativeClient]);

  async function startLab() {
    if (!simulationAllowed.current) throw new Error('Enable local simulation in Settings before using sample funds.');
    if (lab) return lab;
    if (!connecting.current) {
      connecting.current = import('../../../packages/protocol/lab.ts').then(module => module.createLab()).then(instance => {
        if (!simulationAllowed.current) throw new Error('Simulation was disabled. Enable it in Settings to retry.');
        setLab(instance);
        setSnapshot(instance.snapshot());
        return instance;
      }).catch(error => {
        connecting.current = null;
        setLabError('The local sample wallet requires a browser with secure Ed25519 support.');
        throw error;
      });
    }
    return connecting.current;
  }

  useEffect(() => {
    if (simulationEnabled) {
      void startLab().catch(() => {
        toast.error('Sample data could not load', { description: 'Turn Mock data off and on to retry. Use a browser with secure Ed25519 support.' });
      });
    }
  }, [simulationEnabled]);

  async function enroll() {
    const active = await startLab();
    credential.current = await active.enroll();
    setSnapshot(active.snapshot());
  }

  async function execute(intent: Intent) {
    if (executionPending.current) throw new Error('A sample operation is already in progress. Wait for its result.');
    executionPending.current = true;
    try {
      const active = await startLab();
      const { signature, proof } = await active.authorize(intent, intent.mode === 'Protected' ? credential.current ?? undefined : undefined);
      if (!simulationAllowed.current) throw new Error('Simulation was disabled. Enable it in Settings to retry.');
      const result = await active.execute(intent, signature, proof);
      setSnapshot(active.snapshot());
      toast.success('Sample ' + result.action + ' completed', { description: 'Confirmed in the local model only. No on-chain transaction was sent.' });
      return result;
    } catch (error) {
      toast.error('Sample operation failed', { description: error instanceof Error ? error.message : 'Review the amount and authorization mode, then retry.' });
      throw error;
    } finally { executionPending.current = false; }
  }

  async function addSession(limit: bigint, maximum: bigint) {
    if (!credential.current) throw new Error('Enroll an independent credential first.');
    const active = await startLab();
    await active.openSession(credential.current, limit, maximum);
    setSnapshot(active.snapshot());
  }

  function revokeSession() {
    lab?.revokeSession();
    if (lab) setSnapshot(lab.snapshot());
  }

  async function connectWallet(entry: WalletEntry) {
    try {
      await walletController.connect(entry);
      toast.success('Wallet connected', { description: 'Protected operations need a wallet that signs version 1 transactions on the configured network.' });
    } catch (error) {
      toast.error('Wallet connection failed', { description: error instanceof Error ? error.message : 'Unlock your wallet and approve the connection, then retry.' });
      throw error;
    }
  }

  async function disconnectWallet() {
    try {
      await walletController.disconnect();
      toast.success('Wallet disconnected');
    } catch {
      toast.error('Could not disconnect wallet', { description: 'Retry or remove this site in your wallet settings.' });
    }
  }

  async function sendNativeInstructions(instructions: readonly Instruction[], configuration: NativeLocalConfiguration, label?: string, signal?: AbortSignal) {
    try {
      let receipt = await nativeClient.sendNativeInstructions(instructions, configuration, label, signal);
      // A public cluster needs a few slots to confirm. Keep checking the same signature (the client
      // only ever resends the identical signed bytes) until it settles, for at most about 90 seconds.
      for (let poll = 0; poll < 60 && ['submitted', 'submission-unknown', 'processed'].includes(receipt.status) && !signal?.aborted; poll++) {
        await new Promise(resolve => setTimeout(resolve, 1_500));
        receipt = await nativeClient.reconcile(receipt.signature, signal);
      }
      if (receipt.status === 'confirmed' || receipt.status === 'finalized') toast.success('Transaction ' + receipt.status, { description: 'Observed on the configured network. Check the receipt and resulting account state.' });
      else if (receipt.status === 'simulation-failed' || receipt.status === 'failed') toast.error('Transaction failed', { description: receipt.error });
      else toast.info('Transaction outcome pending', { description: 'Keep the signature and check its status before trying again.' });
      return receipt;
    } catch (error) {
      toast.error('Native transaction was not submitted', { description: error instanceof Error ? error.message : 'Review the connection and deployment configuration, then retry.' });
      throw error;
    }
  }

  return <Context.Provider value={{
    simulationEnabled, setSimulationEnabled, openWallet: () => window.dispatchEvent(new Event('counterflow:wallet')),
    lab: simulationEnabled ? lab : null, snapshot: simulationEnabled ? snapshot : null, labError, startLab, enroll, addSession, revokeSession, execute,
    favorites, theme, setTheme, wallets: walletState.wallets, wallet: walletState.connected, walletBusy: walletState.busy,
    walletError: walletState.error, connectWallet, disconnectWallet,
    selectWalletAccount: address => walletController.selectAccount(address),
    nativeReceipts, nativeBusy, sendNativeInstructions, reconcileNativeReceipt: signature => nativeClient.reconcile(signature),
    toggleFavorite: id => setFavorites(items => items.includes(id) ? items.filter(item => item !== id) : [...items, id]),
  }}>{children}</Context.Provider>;
}

export function useApp() {
  const value = useContext(Context);
  if (!value) throw new Error('Counterflow state is unavailable.');
  return value;
}
