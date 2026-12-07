import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Download, Fingerprint, LockKeyhole, RefreshCw, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { formatAmount, parseAmount } from '../../../packages/protocol/curve.ts';
import type { CredentialBinding } from '../../../packages/solana/local-credential.ts';
import { useApp } from './state.tsx';
import { Address, Dialog, Empty, Notice, PageHeader, Tag } from './ui.tsx';
import { Select, Skeleton } from './effects.tsx';
import { loadRewardConfiguration, type RewardConfiguration } from './rewards-data.ts';
import { enrollNativeProfile, executeNativeFunding, nativeCredentialSession, readNativeProfile, readNativeTradingState, setupNativeTokenAccounts, type NativeFundingReview, type NativeTradingState, type ProfileState } from './native-security.ts';

const message = (error: unknown) => error instanceof Error ? error.message : 'Operation unavailable. Refresh the local deployment and try again.';

export function useNativeCredential(binding: CredentialBinding | undefined, wallet: unknown) {
  const snapshot = useSyncExternalStore(nativeCredentialSession.subscribe, nativeCredentialSession.getSnapshot);
  const [error, setError] = useState('');
  useEffect(() => {
    let mounted = true;
    setError('');
    nativeCredentialSession.configure(binding).catch(issue => { if (mounted) setError(message(issue)); });
    const hide = () => { if (document.visibilityState !== 'visible') nativeCredentialSession.lock(); };
    const leave = () => nativeCredentialSession.lock();
    document.addEventListener('visibilitychange', hide); window.addEventListener('pagehide', leave);
    return () => { mounted = false; nativeCredentialSession.lock(); document.removeEventListener('visibilitychange', hide); window.removeEventListener('pagehide', leave); };
  }, [binding?.owner, binding?.genesis, binding?.profile, wallet]);
  return { snapshot, error };
}

export function CredentialPanel({ binding, profile, disabled = false, compact = false }: { binding?: CredentialBinding; profile?: ProfileState | null; disabled?: boolean; compact?: boolean }) {
  const snapshot = useSyncExternalStore(nativeCredentialSession.subscribe, nativeCredentialSession.getSnapshot);
  const [passphrase, setPassphrase] = useState(''), [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null), pending = useRef(false);
  const existing = !!snapshot.envelope;
  useEffect(() => { setPassphrase(''); setConfirmation(''); setError(''); }, [binding?.owner, binding?.genesis]);
  useEffect(() => { const clear = () => { if (document.visibilityState !== 'visible') { setPassphrase(''); setConfirmation(''); } }; document.addEventListener('visibilitychange', clear); return () => document.removeEventListener('visibilitychange', clear); }, []);
  async function action(kind: 'unlock' | 'create' | 'import', backup?: string) {
    if (pending.current || disabled || !binding) return;
    pending.current = true; setBusy(true); setError('');
    try {
      if (document.visibilityState !== 'visible') throw new Error('Keep this page visible while unlocking a credential.');
      if (kind === 'create') {
        if (passphrase !== confirmation) throw new Error('The passphrases do not match.');
        await nativeCredentialSession.create(passphrase);
      } else if (kind === 'import') await nativeCredentialSession.importBackup(backup!, passphrase, profile?.publicKey);
      else await nativeCredentialSession.unlock(passphrase);
      toast.success(kind === 'create' ? 'Independent credential created' : 'Independent credential unlocked', { description: 'The secret remains in this browser. Save an encrypted backup before enrollment.' });
    } catch (issue) { setError(message(issue)); }
    finally { setPassphrase(''); setConfirmation(''); pending.current = false; setBusy(false); }
  }
  function download() {
    try {
      const url = URL.createObjectURL(new Blob([nativeCredentialSession.exportBackup()], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = 'counterflow-credential-' + binding!.owner.slice(0, 8) + '.json'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.info('Encrypted backup prepared', { description: 'Keep the downloaded file and passphrase separately. Confirm the file is saved before enrolling.' });
    } catch (issue) { setError(message(issue)); }
  }
  return <section className={compact ? '' : 'panel form-panel'}>{!compact && <><div className="region-head"><h2>Independent credential</h2><Fingerprint size={24} aria-hidden="true" /></div>
    <p className="muted">A separate ML-DSA key authorizes protected operations. Its encrypted backup stays on this device; the secret is never sent to your wallet or a server.</p></>}
    <Tag>{snapshot.unlocked ? 'Unlocked on this page' : existing ? 'Locked' : 'Not stored on this device'}</Tag>
    {snapshot.fingerprint && <div><p className="small muted">Credential fingerprint</p><Address value={snapshot.fingerprint} label="credential fingerprint" /></div>}
    {binding && !snapshot.unlocked && <>
      <label className="field"><span>{existing ? 'Credential passphrase' : 'Backup passphrase'}</span><input type="password" autoComplete={existing ? 'current-password' : 'new-password'} value={passphrase} minLength={12} maxLength={1024} disabled={busy || disabled} onChange={event => setPassphrase(event.target.value)} placeholder="At least 12 characters" /></label>
      {!existing && !profile && <label className="field"><span>Confirm passphrase</span><input type="password" autoComplete="new-password" value={confirmation} disabled={busy || disabled} onChange={event => setConfirmation(event.target.value)} /></label>}
      <div className="button-row">{existing ? <button aria-busy={!!busy} className="button button-primary" type="button" disabled={busy || disabled || passphrase.length < 12} onClick={() => action('unlock')}>{busy ? 'Unlocking…' : 'Unlock credential'}</button> : !profile ? <button aria-busy={!!busy} className="button button-primary" type="button" disabled={busy || disabled || passphrase.length < 12 || passphrase !== confirmation} onClick={() => action('create')}>{busy ? 'Encrypting…' : 'Create local credential'}</button> : <p className="muted">This profile is already enrolled. Import its encrypted backup to continue.</p>}
        <button className="button button-secondary" type="button" disabled={busy || disabled || passphrase.length < 12} onClick={() => input.current?.click()}><Upload size={16} />Import encrypted backup</button></div>
    </>}
    <input ref={input} hidden type="file" accept="application/json,.json" aria-label="Import encrypted credential backup" onChange={async event => {
      const file = event.target.files?.[0]; event.target.value = '';
      if (!file) return;
      if (file.size > 16000) { setError('Backup file is too large. Select a Counterflow encrypted credential file.'); return; }
      try { await action('import', await file.text()); } catch (issue) { setError(message(issue)); }
    }} />
    {existing && <div className="button-row"><button className="button button-secondary" type="button" onClick={download} disabled={busy || disabled}><Download size={16} />Export encrypted backup</button>{snapshot.unlocked && <button className="button button-secondary" type="button" onClick={nativeCredentialSession.lock}><LockKeyhole size={16} />Lock credential</button>}</div>}
    {!binding && <p className="muted">A connected wallet and verified local deployment are required.</p>}
    <p className="small muted">{!compact && 'AES-GCM encryption uses PBKDF2-SHA-256 with 600,000 iterations. Use a unique, strong passphrase. Page scripts can access an unlocked credential; this browser is not a hardware wallet. '}Credentials lock when this page is hidden, your wallet changes or you leave.</p>
    {error && <Notice error>{error}</Notice>}
  </section>;
}

export function NativeOperationHistory({ labels, onRefresh }: { labels: string[]; onRefresh: () => void }) {
  const { wallet, nativeReceipts, nativeBusy, reconcileNativeReceipt } = useApp();
  const [checking, setChecking] = useState('');
  const receipts = nativeReceipts.filter(receipt => receipt.owner === wallet?.address && labels.some(label => receipt.label.startsWith(label)));
  return <section className="panel form-panel"><h2>Transactions</h2>{!receipts.length ? <Empty title="No transactions yet">Anything you send from the vault shows up here with its on-chain status.</Empty> : receipts.map(receipt => <div className="reward-distribution" key={receipt.signature}><div className="section-heading"><strong>{receipt.label}</strong><Tag>{receipt.status.replaceAll('-', ' ')}</Tag></div><Address value={receipt.signature} label="transaction signature" />{receipt.slot && <p className="small muted">Local validator · slot {receipt.slot} · {receipt.status === 'finalized' ? 'Finalized' : 'Nonfinal observation'}</p>}{receipt.error && <Notice error>{receipt.error}</Notice>}{receipt.persistenceWarning && <Notice error>{receipt.persistenceWarning}</Notice>}<button className="button button-secondary" type="button" disabled={!!checking || nativeBusy} onClick={async () => { setChecking(receipt.signature); try { await reconcileNativeReceipt(receipt.signature); onRefresh(); } catch (issue) { toast.error(message(issue)); } finally { setChecking(''); } }}>{checking === receipt.signature ? 'Checking…' : 'Check signature status'}</button></div>)}</section>;
}

type VaultReview = { kind: 'enroll' } | { kind: 'setup' } | { kind: 'fund'; funding: NativeFundingReview };
export function NativeVault() {
  const app = useApp(), wallet = app.wallet;
  const [configuration, setConfiguration] = useState<RewardConfiguration>(), [binding, setBinding] = useState<CredentialBinding>();
  const [profile, setProfile] = useState<ProfileState | null>(), [market, setMarket] = useState<NativeTradingState>();
  const [selected, setSelected] = useState(''), [refresh, setRefresh] = useState(0), [loading, setLoading] = useState(true);
  const [error, setError] = useState(''), [progress, setProgress] = useState(''), [busy, setBusy] = useState(false);
  const [asset, setAsset] = useState('quote'), [direction, setDirection] = useState('deposit'), [amount, setAmount] = useState('');
  const [review, setReview] = useState<VaultReview>();
  const generation = useRef(0), pending = useRef(false);
  const session = useNativeCredential(binding?.owner === wallet?.address ? binding : undefined, wallet);
  const config = configuration?.deployment, canProtect = !!(wallet?.protectedNativeReady && config?.transactionVersions?.includes(1) && config.v1RuntimeEvidence);
  const activeMarket = configuration?.markets.find(item => item.baseMint === selected) ?? configuration?.markets[0];
  useEffect(() => {
    const abort = new AbortController(), current = ++generation.current;
    setLoading(true); setError(''); setReview(undefined); setMarket(undefined); setProfile(undefined);
    (async () => {
      try {
        const next = await loadRewardConfiguration(abort.signal);
        if (abort.signal.aborted || current !== generation.current) return;
        setConfiguration(next);
        if (!next.enabled || !next.deployment || !wallet) { setBinding(undefined); return; }
        const read = await readNativeProfile(next.deployment, wallet.address, abort.signal);
        if (abort.signal.aborted || current !== generation.current) return;
        setBinding(read.binding); setProfile(read.profile);
        const chosen = next.markets.find(item => item.baseMint === selected) ?? next.markets[0];
        const trading = chosen ? await readNativeTradingState(next.deployment, wallet.address, chosen.baseMint, chosen.quoteMint, abort.signal) : undefined;
        if (abort.signal.aborted || current !== generation.current) return;
        setMarket(trading);
      } catch (issue) { if (!abort.signal.aborted) setError(message(issue)); }
      finally { if (!abort.signal.aborted) setLoading(false); }
    })();
    return () => { abort.abort(); ++generation.current; };
  }, [wallet, selected, refresh]);
  const refreshData = () => setRefresh(value => value + 1);
  async function submit() {
    if (!review || !config || !wallet || pending.current || busy || app.nativeBusy) return;
    pending.current = true; setBusy(true); setError(''); const current = generation.current;
    try {
      if (review.kind === 'enroll') await enrollNativeProfile(config, wallet.address, app.sendNativeInstructions, setProgress);
      else if (review.kind === 'setup' && market) await setupNativeTokenAccounts(config, market, app.sendNativeInstructions, nativeCredentialSession.lease().signal);
      else if (review.kind === 'fund') await executeNativeFunding(config, review.funding, app.sendNativeInstructions);
      if (current === generation.current) { setReview(undefined); refreshData(); }
    } catch (issue) { if (current === generation.current) setError(message(issue)); }
    finally { pending.current = false; setBusy(false); setProgress(''); }
  }
  function reviewFunding() {
    try {
      if (!market) throw new Error('Refresh the selected native market first.');
      const parsed = parseAmount(amount); if (parsed <= 0n) throw new Error('Enter an amount greater than zero.');
      const withdrawal = direction === 'withdraw', balance = asset === 'base' ? (withdrawal ? market.balances.protectedBase : market.balances.walletBase) : (withdrawal ? market.balances.protectedQuote : market.balances.walletQuote);
      if (balance === null || parsed > balance) throw new Error('The source account has insufficient funds.');
      setError(''); setReview({ kind: 'fund', funding: { state: market, amount: parsed, asset: asset as 'base' | 'quote', withdrawal } });
    } catch (issue) { setError(message(issue)); }
  }
  return <div className="page-wrap"><PageHeader title="Protected vault" description="A second key that has to approve transfers out of your vault." actions={<button className="button button-secondary" type="button" disabled={loading || busy || app.nativeBusy} onClick={refreshData}><RefreshCw size={16} />Refresh</button>} />
    {(error || session.error) && <Notice error>{error || session.error}</Notice>}
    {loading ? <section className="panel form-panel"><Skeleton rows={3} /></section> : !configuration?.enabled ? <section className="panel form-panel"><Empty title="The vault isn’t live yet"><p>Once the vault contract is deployed, you’ll add a second key here and see exactly which balances it protects.</p><a className="button button-secondary" href="/protocol">Check deployment status</a></Empty></section> : !wallet ? <section className="panel form-panel"><Empty title="Connect your wallet">Your wallet finds your vault. The second key stays separate from it.</Empty><button className="button button-primary" type="button" onClick={app.openWallet}>Connect wallet</button></section> : <>
      {!canProtect && <Notice>Enrollment, protected transfers and trades need a localnet wallet with v1 signing and a deployment with recorded v1 runtime evidence. These capabilities are unavailable for this connection.</Notice>}
      <div className="workspace-grid"><CredentialPanel binding={binding} profile={profile} disabled={busy || app.nativeBusy || !canProtect} /><section className="panel form-panel"><div className="region-head"><h2>On-chain enrollment</h2><Tag>{profile?.active ? 'Active · confirmed' : profile ? 'Incomplete' : 'Not enrolled'}</Tag></div>{binding && <Address value={binding.profile} label="protected profile" />}<p className="muted">Enrollment creates a profile, prepares four verifier rows and proves possession of your credential. Each step requests a wallet signature and is re-read from the local validator.</p><p className="small muted">Save the encrypted backup before enrolling. This interface cannot recover a lost passphrase. The deployment identifier is SHA-256 of the decoded local genesis hash.</p>{profile && <dl className="quote-details"><div><dt>Prepared rows</dt><dd>{profile.rows}/4</dd></div><div><dt>Authorization nonce</dt><dd>{String(profile.nonce)}</dd></div><div><dt>Credential epoch</dt><dd>{String(profile.epoch)}</dd></div></dl>}{!profile?.active && <button type="button" className="button button-primary" disabled={!binding || !canProtect || !session.snapshot.unlocked || busy || app.nativeBusy} onClick={() => setReview({ kind: 'enroll' })}>{profile ? 'Review remaining enrollment' : 'Review enrollment'}</button>}{profile?.active && <p className="muted">Coverage applies to operations enforced by this native profile. Wallet assets outside it are not protected by enrollment alone.</p>}</section></div>
      <section className="panel form-panel"><div className="region-head"><h2>Fund protected custody</h2><Tag>Local validator</Tag></div>{configuration.markets.length > 1 && <Select label="Vault token market" value={activeMarket?.baseMint ?? ''} options={configuration.markets.map(item => ({ value: item.baseMint, label: item.symbol + ' / ' + item.quoteSymbol }))} onChange={setSelected} />}
        {!market || !activeMarket ? <Empty title="No configured native market">Verified market mints are required before token accounts can be prepared.</Empty> : <><p className="small muted">Confirmed account reads · slots {String(market.marketSlot)}–{String(market.slot)} · not finalized</p><dl className="quote-details"><div><dt>Wallet {activeMarket.symbol}</dt><dd>{market.balances.walletBase === null ? 'Account missing' : formatAmount(market.balances.walletBase)}</dd></div><div><dt>Protected {activeMarket.symbol}</dt><dd>{market.balances.protectedBase === null ? 'Account missing' : formatAmount(market.balances.protectedBase)}</dd></div><div><dt>Wallet {activeMarket.quoteSymbol}</dt><dd>{market.balances.walletQuote === null ? 'Account missing' : formatAmount(market.balances.walletQuote)}</dd></div><div><dt>Protected {activeMarket.quoteSymbol}</dt><dd>{market.balances.protectedQuote === null ? 'Account missing' : formatAmount(market.balances.protectedQuote)}</dd></div></dl>
          {Object.values(market.balances).some(value => value === null) ? <button className="button button-primary" type="button" disabled={!profile?.active || !session.snapshot.unlocked || !canProtect || busy || app.nativeBusy} onClick={() => setReview({ kind: 'setup' })}>Review token account setup</button> : <><div className="form-grid"><div className="field"><span>Direction</span><Select label="Transfer direction" value={direction} onChange={setDirection} options={[{ value: 'deposit', label: 'Deposit to vault' }, { value: 'withdraw', label: 'Withdraw to wallet' }]} /></div><div className="field"><span>Asset</span><Select label="Vault transfer asset" value={asset} onChange={setAsset} options={[{ value: 'quote', label: activeMarket.quoteSymbol }, { value: 'base', label: activeMarket.symbol }]} /></div><label className="field"><span>Amount</span><input inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} placeholder="0.00" /></label></div><button className="button button-primary" type="button" disabled={!profile?.active || !session.snapshot.unlocked || !canProtect || busy || app.nativeBusy} onClick={reviewFunding}>Review {direction}</button></>}
          <p className="muted">Deposits and withdrawals use only this wallet’s canonical token accounts. Base transfers and withdrawals require independent authorization. Quote deposits use ordinary wallet approval.</p><a className="text-link" href={'/markets/native-' + market.accounts.market}>Open protected trading</a></>}
      </section>
    </>}
    <NativeOperationHistory labels={['Vault ', 'Protected native ']} onRefresh={refreshData} />
    {review && <Dialog title={review.kind === 'enroll' ? 'Review native enrollment' : review.kind === 'setup' ? 'Review token account setup' : 'Review vault transfer'} onClose={() => { if (!busy && !app.nativeBusy) setReview(undefined); }}>
      {review.kind === 'enroll' ? <p>Continue from the profile’s actual stage. Up to six sequential wallet approvals may be needed. Every step uses local SOL for network fees or account rent. Keep this page visible; hiding it locks the credential and pauses setup.</p> : review.kind === 'setup' ? <p>Create any missing canonical token accounts for this wallet and its protected profile. Local SOL pays network fees and rent. This does not mint or deposit tokens.</p> : <><p>{review.funding.withdrawal ? 'Withdraw' : 'Deposit'} {formatAmount(review.funding.amount)} {review.funding.asset === 'base' ? activeMarket?.symbol : activeMarket?.quoteSymbol}</p><p className="small muted">Destination token account</p><Address value={review.funding.asset === 'base' ? (review.funding.withdrawal ? review.funding.state.walletBase : review.funding.state.accounts.baseUser) : (review.funding.withdrawal ? review.funding.state.walletQuote : review.funding.state.accounts.quoteUser)} label="destination token account" /></>}
      <Notice>Local validator only. Signed approval and successful preflight are not settlement. Unknown outcomes must be reconciled before trying again.</Notice>{progress && <p role="status">{progress}</p>}{error && <Notice error>{error}</Notice>}<button className="button button-primary" type="button" disabled={busy || app.nativeBusy || !session.snapshot.unlocked} onClick={submit}>{busy || app.nativeBusy ? 'Awaiting wallet and validator…' : 'Authorize and continue'}</button>
    </Dialog>}
  </div>;
}
