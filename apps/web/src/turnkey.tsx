import { useEffect, useMemo, useRef, useState } from 'react';
import { deploymentChain } from './deployment-chain.ts';
import { AuthState, ClientState, TurnkeyProvider, WalletSource, useTurnkey, type TurnkeyProviderConfig } from '@turnkey/react-wallet-kit';
import { getWallets } from '@wallet-standard/app';
import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import { toast } from 'sonner';
import { TurnkeyWallet } from '../../../packages/solana/turnkey-wallet.ts';
import { useApp } from './state.tsx';
import { Address, Dialog, Notice } from './ui.tsx';
import { Skeleton } from './effects.tsx';
import '@turnkey/react-wallet-kit/styles.css';

const issue = (error: unknown) => error instanceof Error ? error.message : 'Try again after checking your connection.';
type PublicConfig = { version: 1; enabled: boolean; organizationId: string; authProxyConfigId: string };
export default function TurnkeyIntegration({ request }: { request: number }) {
  const { theme } = useApp();
  const [config, setConfig] = useState<PublicConfig>();
  const [error, setError] = useState('');
  const [dismissed, setDismissed] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    fetch('/turnkey-config.json', { signal: abort.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' }).then(async response => {
      if (!response.ok) throw new Error('Turnkey configuration could not load. Refresh to retry.');
      const value = await response.json();
      if (value?.version !== 1 || typeof value.enabled !== 'boolean') throw new Error('Invalid Turnkey configuration.');
      if (!value.enabled) throw new Error('Turnkey is integrated but this local site has no Organization ID or Auth Proxy Config ID yet. Add the public IDs to turnkey-config.json to enable sign-in. An installed wallet can still be connected.');
      if (![value.organizationId, value.authProxyConfigId].every(id => typeof id === 'string' && /^[a-f\d-]{36}$/i.test(id))) throw new Error('Turnkey requires valid public Organization and Auth Proxy configuration IDs.');
      setConfig(value);
    }).catch(error => { if (!abort.signal.aborted) setError(issue(error)); });
    return () => abort.abort();
  }, [request]);
  const provider = useMemo<TurnkeyProviderConfig | undefined>(() => config ? { organizationId: config.organizationId, authProxyConfigId: config.authProxyConfigId,
    auth: { autoRefreshSession: false, verifyWalletOnSignup: true },
    ui: { darkMode: theme === 'dark', borderRadius: 14, backgroundBlur: 16,
      logoDark: '/favicon.png', logoLight: '/favicon.png',
      colors: { dark: { primary: '#8cd1c5', primaryText: '#071413', button: '#8cd1c5', modalBackground: '#101c20', modalText: '#f1f0e7', iconBackground: '#1c3032', iconText: '#8cd1c5' }, light: { primary: '#24594f', primaryText: '#ffffff' } } } } : undefined, [config, theme]);
  if (!provider) return dismissed === request ? null : <Dialog title="Connect with Turnkey" onClose={() => setDismissed(request)}>{error ? <Notice error>{error}</Notice> : <Skeleton rows={3} />}<p className="small muted">Your embedded Solana wallet and your independent Counterflow credential have separate keys.</p></Dialog>;
  return <TurnkeyProvider config={provider} callbacks={{ onError: () => toast.error('Turnkey request failed', { description: 'Check your session and connection, then retry. No transaction is assumed complete.' }) }}><EmbeddedWallet request={request} /></TurnkeyProvider>;
}

type Approval = { owner: string; bytes: number; version: string; programs: string[]; digest: string; resolve: () => void; reject: (error: Error) => void };
function EmbeddedWallet({ request }: { request: number }) {
  const turnkey = useTurnkey(), latest = useRef(turnkey); latest.current = turnkey;
  const { connectWallet, selectWalletAccount } = useApp();
  const [open, setOpen] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [approval, setApproval] = useState<Approval>();
  const pending = useRef<Approval | undefined>(undefined);
  const [bridge] = useState(() => new TurnkeyWallet({
    sign: async (owner, unsignedHex) => {
      const current = latest.current;
      if (current.authState !== AuthState.Authenticated) throw new Error('Turnkey session expired. Sign in again.');
      const account = current.wallets.flatMap(wallet => wallet.accounts).find(account => account.source === WalletSource.Embedded && account.address === owner && account.addressFormat === 'ADDRESS_FORMAT_SOLANA');
      if (!account) throw new Error('The selected Turnkey account is no longer available.');
      return current.signTransaction({ walletAccount: account, unsignedTransaction: unsignedHex, transactionType: 'TRANSACTION_TYPE_SOLANA' });
    },
    logout: () => latest.current.logout(),
    approve: async (bytes, owner) => {
      if (pending.current) throw new Error('A signature is already awaiting your approval.');
      const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(bytes).messageBytes);
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes))), n => n.toString(16).padStart(2, '0')).join('');
      return new Promise<void>((resolve, reject) => {
        const programIndices = message.version === 1 ? message.instructionHeaders.map(instruction => instruction.programAccountIndex) : message.instructions.map(instruction => instruction.programAddressIndex);
        const value = { owner, bytes: bytes.length, version: String(message.version), programs: [...new Set(programIndices.map(index => message.staticAccounts[index]))], digest, resolve, reject };
        pending.current = value; setApproval(value);
      });
    },
  }));
  const accounts = turnkey.authState === AuthState.Authenticated ? turnkey.wallets.flatMap(wallet => wallet.accounts.filter(account => account.source === WalletSource.Embedded && account.addressFormat === 'ADDRESS_FORMAT_SOLANA').map(account => ({ address: account.address, label: wallet.walletName }))) : [];
  const identity = JSON.stringify(accounts);
  const signingIn = useRef(false);
  useEffect(() => { setOpen(true); setError(''); }, [request]);
  useEffect(() => {
    if (signingIn.current && turnkey.authState === AuthState.Authenticated) {
      signingIn.current = false;
      setOpen(true);
      toast.success('Signed in with Turnkey');
    }
  }, [turnkey.authState]);
  useEffect(() => { void deploymentChain().then(chain => bridge.setChain(chain)); }, [bridge]);
  useEffect(() => { const unregister = getWallets().register(bridge); return () => { pending.current?.reject(new Error('Turnkey wallet closed. Review the operation again.')); bridge.setAccounts([]); unregister(); }; }, [bridge]);
  useEffect(() => {
    pending.current?.reject(new Error('Turnkey account changed. Review the operation again.')); pending.current = undefined; setApproval(undefined);
    bridge.setAccounts(JSON.parse(identity));
  }, [bridge, identity]);
  const cancelApproval = () => { pending.current?.reject(new Error('Signature cancelled. Nothing was submitted.')); pending.current = undefined; setApproval(undefined); };
  async function act(action: () => Promise<unknown>) {
    if (busy) return; setBusy(true); setError('');
    try { await action(); } catch (error) { setError(issue(error)); toast.error('Turnkey action failed', { description: issue(error) }); } finally { setBusy(false); }
  }
  return <>
    {open && !approval && <Dialog title="Your Counterflow wallet" onClose={() => setOpen(false)}>
      {turnkey.clientState === ClientState.Loading ? <Skeleton rows={3} /> : turnkey.clientState === ClientState.Error ? <Notice error>Turnkey could not initialize. Check the public configuration and allowed origin, then reload.</Notice> : turnkey.authState !== AuthState.Authenticated ? <><p>Sign in with the methods enabled for Counterflow. Your Solana wallet is secured by Turnkey.</p><button type="button" className="button button-primary" disabled={busy} onClick={() => void act(async () => { setOpen(false); signingIn.current = true; try { await turnkey.handleLogin({ title: 'Sign in to Counterflow' }); } catch (error) { signingIn.current = false; setOpen(true); throw error; } })}>Sign in with Turnkey</button></> : <>
        {accounts.length ? <><p>Select the embedded Solana wallet to connect.</p>{accounts.map(account => <button type="button" className="wallet-option" key={account.address} disabled={busy} onClick={() => void act(async () => { await connectWallet(bridge); selectWalletAccount(account.address); setOpen(false); })}>{account.label}<span className="mono">{account.address.slice(0, 4)}…{account.address.slice(-4)}</span></button>)}</> : <><p>No Solana account is available in this Turnkey session.</p><button type="button" className="button button-primary" disabled={busy} onClick={() => void act(async () => { await turnkey.createWallet({ walletName: 'Counterflow', accounts: ['ADDRESS_FORMAT_SOLANA'] }); await turnkey.refreshWallets(); toast.success('Solana wallet created'); })}>{busy ? 'Creating wallet…' : 'Create Solana wallet'}</button></>}
        <button type="button" className="button button-secondary" disabled={busy} onClick={() => void act(() => turnkey.logout())}>Sign out of Turnkey</button>
      </>}
      {error && <Notice error>{error}</Notice>}
      <p className="small muted">Turnkey signs only after your review. Counterflow submits to the verified local validator and checks the resulting receipt.</p>
    </Dialog>}
    {approval && <Dialog title="Approve local signature" onClose={cancelApproval}>
      <p>Confirm the operation you just reviewed. Turnkey will sign these exact transaction bytes.</p>
      <dl className="quote-details"><div><dt>Network</dt><dd>Verified local validator</dd></div><div><dt>Wallet</dt><dd><Address value={approval.owner} /></dd></div><div><dt>Envelope</dt><dd>v{approval.version} · {approval.bytes} bytes</dd></div></dl>
      <details><summary>Transaction details</summary><p className="small">Program addresses</p>{approval.programs.map(program => <div key={program}><Address value={program} /></div>)}<p className="small">SHA-256</p><Address value={approval.digest} label="transaction digest" /></details>
      <div className="button-row"><button type="button" className="button button-secondary" onClick={cancelApproval}>Cancel</button><button type="button" className="button button-primary" onClick={() => { const value = pending.current; pending.current = undefined; setApproval(undefined); value?.resolve(); }}>Approve signature</button></div>
    </Dialog>}
  </>;
}
