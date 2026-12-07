import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, Download, Fingerprint, LockKeyhole, RefreshCw, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { formatAmount } from '../../../packages/protocol/curve.ts';
import { networkLabel } from '../../../packages/solana/native-transaction.ts';
import { AssetPicker, FlipButton, MoveButton, MovePane, readAmount, type MoveDirection, type MovePhase, type VaultAsset } from './vault-move.tsx';
import type { CredentialBinding } from '../../../packages/solana/local-credential.ts';
import { useApp } from './state.tsx';
import { Address, Dialog, Empty, Notice, PageHeader, Tag } from './ui.tsx';
import { Select, Skeleton } from './effects.tsx';
import { loadRewardConfiguration, type RewardConfiguration } from './rewards-data.ts';
import { enrollNativeProfile, executeNativeFunding, nativeCredentialSession, readNativeProfile, readNativeTradingState, setupNativeTokenAccounts, type NativeFundingReview, type NativeTradingState, type ProfileState } from './native-security.ts';

const message = (error: unknown) => error instanceof Error ? error.message : 'Operation unavailable. Refresh the page and try again.';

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
      toast.success(kind === 'create' ? 'Key created' : 'Key unlocked', { description: kind === 'create' ? 'It stays in this browser. Export the encrypted backup next.' : 'It locks again when you leave or hide this page.' });
    } catch (issue) { setError(message(issue)); }
    finally { setPassphrase(''); setConfirmation(''); pending.current = false; setBusy(false); }
  }
  function download() {
    try {
      const url = URL.createObjectURL(new Blob([nativeCredentialSession.exportBackup()], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = 'counterflow-credential-' + binding!.owner.slice(0, 8) + '.json'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      localStorage.setItem('cf-backup-exported:' + binding!.owner, '1'); window.dispatchEvent(new Event('counterflow:backup-exported'));
      toast.info('Encrypted backup prepared', { description: 'Keep the downloaded file and passphrase separately. Confirm the file is saved before enrolling.' });
    } catch (issue) { setError(message(issue)); }
  }
  return <section className={compact ? '' : 'panel form-panel'}>{!compact && <><div className="region-head"><h2>Independent credential</h2><Fingerprint size={22} aria-hidden="true" /></div>
    <p className="muted">A separate ML-DSA key authorizes protected operations. Its encrypted backup stays on this device; the secret is never sent to your wallet or a server.</p></>}
    <Tag>{snapshot.unlocked ? 'Unlocked on this page' : existing ? 'Locked' : 'Not stored on this device'}</Tag>
    {snapshot.fingerprint && <div><p className="small muted">Credential fingerprint</p><Address value={snapshot.fingerprint} label="credential fingerprint" /></div>}
    {binding && !snapshot.unlocked && <>
      <label className="field"><span>{existing ? 'Credential passphrase' : 'Backup passphrase'}</span><input type="password" autoComplete={existing ? 'current-password' : 'new-password'} value={passphrase} minLength={12} maxLength={1024} disabled={busy || disabled} onChange={event => setPassphrase(event.target.value)} placeholder="At least 12 characters"
        onKeyDown={event => { if (event.key !== 'Enter' || busy || disabled || passphrase.length < 12) return; if (existing) void action('unlock'); else if (!profile && passphrase === confirmation) void action('create'); }} /></label>
      {!existing && !profile && <label className="field"><span>Confirm passphrase</span><input type="password" autoComplete="new-password" value={confirmation} disabled={busy || disabled} onChange={event => setConfirmation(event.target.value)} /></label>}
      <div className="button-row">{existing ? <button className="button button-primary" type="button" disabled={busy || disabled || passphrase.length < 12} onClick={() => action('unlock')}>{busy ? 'Unlocking…' : 'Unlock credential'}</button> : !profile ? <button className="button button-primary" type="button" disabled={busy || disabled || passphrase.length < 12 || passphrase !== confirmation} onClick={() => action('create')}>{busy ? 'Encrypting…' : 'Create key'}</button> : <p className="muted">This profile is already enrolled. Import its encrypted backup to continue.</p>}
        <button className="button button-secondary" type="button" disabled={busy || disabled || passphrase.length < 12} onClick={() => input.current?.click()}><Upload size={16} />Import encrypted backup</button></div>
    </>}
    <input ref={input} hidden type="file" accept="application/json,.json" aria-label="Import encrypted credential backup" onChange={async event => {
      const file = event.target.files?.[0]; event.target.value = '';
      if (!file) return;
      if (file.size > 16000) { setError('Backup file is too large. Select a Counterflow encrypted credential file.'); return; }
      try { await action('import', await file.text()); } catch (issue) { setError(message(issue)); }
    }} />
    {existing && <div className="button-row"><button className="button button-secondary" type="button" onClick={download} disabled={busy || disabled}><Download size={16} />Export encrypted backup</button>{snapshot.unlocked && <button className="button button-secondary" type="button" onClick={nativeCredentialSession.lock}><LockKeyhole size={16} />Lock credential</button>}</div>}
    {!binding && <p className="muted">A connected wallet and a verified deployment are required.</p>}
    <p className="small muted">{!compact && 'AES-GCM encryption uses PBKDF2-SHA-256 with 600,000 iterations. Use a unique, strong passphrase. Page scripts can access an unlocked credential; this browser is not a hardware wallet. '}Credentials lock when this page is hidden, your wallet changes or you leave.</p>
    {error && <Notice error>{error}</Notice>}
  </section>;
}

export function NativeOperationHistory({ labels, onRefresh }: { labels: string[]; onRefresh: () => void }) {
  const { wallet, nativeReceipts, nativeBusy, reconcileNativeReceipt } = useApp();
  const [checking, setChecking] = useState('');
  const receipts = nativeReceipts.filter(receipt => receipt.owner === wallet?.address && labels.some(label => receipt.label.startsWith(label)));
  // Look up signatures left pending by an earlier visit once, so an old receipt does not block the next action.
  // This only reads status (and may resend the identical signed bytes); it never asks for a new approval.
  const autoChecked = useRef('');
  useEffect(() => {
    if (!wallet || nativeBusy || autoChecked.current === wallet.address) return;
    autoChecked.current = wallet.address;
    const pending = receipts.filter(receipt => ['submitting', 'submitted', 'submission-unknown', 'processed'].includes(receipt.status));
    if (!pending.length) return;
    (async () => { for (const receipt of pending) { try { await reconcileNativeReceipt(receipt.signature); } catch { /* the manual check stays available */ } } onRefresh(); })();
  }, [wallet, nativeBusy, receipts.length]);
  return <section className="panel form-panel"><h2>Activity</h2>{!receipts.length ? <Empty title="No transactions yet">Wallet approval and preflight do not establish settlement. Submitted signatures appear here for reconciliation.</Empty> : receipts.map(receipt => <div className="reward-distribution" key={receipt.signature}><div className="section-heading"><strong>{receipt.label}</strong><Tag>{receipt.status.replaceAll('-', ' ')}</Tag></div><Address value={receipt.signature} label="transaction signature" />{receipt.slot && <p className="small muted">Slot {receipt.slot} · {receipt.status === 'finalized' ? 'Finalized' : 'Nonfinal observation'}</p>}{receipt.error && <Notice error>{receipt.error}</Notice>}{receipt.persistenceWarning && <Notice error>{receipt.persistenceWarning}</Notice>}<button className="button button-secondary" type="button" disabled={!!checking || nativeBusy} onClick={async () => { setChecking(receipt.signature); try { await reconcileNativeReceipt(receipt.signature); onRefresh(); } catch (issue) { toast.error(message(issue)); } finally { setChecking(''); } }}>{checking === receipt.signature ? 'Checking…' : 'Check signature status'}</button></div>)}</section>;
}

const backupKey = (owner: string) => 'cf-backup-saved:' + owner;
const assetName = (symbol: string, quote: boolean) => quote ? (/^t?USDC$/i.test(symbol) ? 'Test USD Coin' : 'Quote token') : 'Launch token';

export function NativeVault() {
  const app = useApp(), wallet = app.wallet;
  const [configuration, setConfiguration] = useState<RewardConfiguration>(), [binding, setBinding] = useState<CredentialBinding>();
  const [profile, setProfile] = useState<ProfileState | null>(), [market, setMarket] = useState<NativeTradingState>();
  const [selected, setSelected] = useState(''), [refresh, setRefresh] = useState(0), [loading, setLoading] = useState(true);
  const [error, setError] = useState(''), [progress, setProgress] = useState(''), [busy, setBusy] = useState(false);
  const [assetId, setAssetId] = useState<VaultAsset['id']>('quote'), [direction, setDirection] = useState<MoveDirection>('deposit'), [amount, setAmount] = useState('');
  const [phase, setPhase] = useState<MovePhase>('idle'), [doneText, setDoneText] = useState(''), [startedAt, setStartedAt] = useState(0);
  const [setupOpen, setSetupOpen] = useState(false), [backupSaved, setBackupSaved] = useState(false), [exported, setExported] = useState(false);
  const unlockOnly = useRef(false);
  const generation = useRef(0), pending = useRef(false);
  const session = useNativeCredential(binding?.owner === wallet?.address ? binding : undefined, wallet);
  const config = configuration?.deployment, canProtect = !!(wallet?.protectedNativeReady && config?.transactionVersions?.includes(1) && config.v1RuntimeEvidence);
  const network = config ? networkLabel(config.genesis) : 'Solana';
  const activeMarket = configuration?.markets.find(item => item.baseMint === selected) ?? configuration?.markets[0];
  useEffect(() => { setBackupSaved(!!wallet && localStorage.getItem(backupKey(wallet.address)) === '1'); }, [wallet]);
  // The acknowledgement unlocks only after the backup file was actually exported on this device.
  useEffect(() => {
    const read = () => setExported(!!wallet && localStorage.getItem('cf-backup-exported:' + wallet.address) === '1');
    read(); window.addEventListener('counterflow:backup-exported', read); return () => window.removeEventListener('counterflow:backup-exported', read);
  }, [wallet]);
  useEffect(() => {
    const abort = new AbortController(), current = ++generation.current;
    setLoading(value => value || !market); setError('');
    (async () => {
      try {
        // Vault balances are read from the chain; the archive only lists extra markets, so it is optional here.
        const next = await loadRewardConfiguration(abort.signal, { requireArchive: false });
        if (abort.signal.aborted || current !== generation.current) return;
        setConfiguration(next);
        if (!next.enabled || !next.deployment || !wallet) { setBinding(undefined); setProfile(undefined); setMarket(undefined); return; }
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
  // The wallet approved once a receipt for this transfer exists: the network is now confirming it.
  useEffect(() => {
    if (phase === 'signing' && app.nativeReceipts.some(receipt => receipt.createdAt >= startedAt && receipt.label.startsWith('Vault ') && receipt.owner === wallet?.address)) setPhase('confirming');
  }, [app.nativeReceipts, phase, startedAt, wallet]);
  const refreshData = () => setRefresh(value => value + 1);

  const hasKey = !!session.snapshot.envelope, unlocked = session.snapshot.unlocked, active = !!profile?.active;
  const accountsReady = !!market && Object.values(market.balances).every(value => value !== null);
  const steps = [
    { title: 'Create your key', detail: 'A post-quantum key that only this browser holds', done: hasKey || active },
    { title: 'Save the backup', detail: 'An encrypted file and your passphrase', done: backupSaved || active },
    { title: 'Turn on protection', detail: 'Registers your key on ' + network, done: active },
    { title: 'Open vault accounts', detail: 'One token account per asset', done: accountsReady },
  ];
  const current = steps.findIndex(step => !step.done);
  const ready = current === -1;
  // Before a wallet connects the assets still show, without balances.
  const assets: VaultAsset[] = activeMarket ? [
    { id: 'quote', symbol: activeMarket.quoteSymbol, name: assetName(activeMarket.quoteSymbol, true), wallet: market?.balances.walletQuote ?? null, vault: market?.balances.protectedQuote ?? null },
    { id: 'base', symbol: activeMarket.symbol, name: assetName(activeMarket.symbol, false), wallet: market?.balances.walletBase ?? null, vault: market?.balances.protectedBase ?? null },
  ] : [];
  const asset = assets.find(item => item.id === assetId) ?? assets[0];
  const parsed = readAmount(amount);
  const source = asset ? (direction === 'deposit' ? asset.wallet : asset.vault) : null, destination = asset ? (direction === 'deposit' ? asset.vault : asset.wallet) : null;

  function change(next: () => void) { if (phase === 'done' || phase === 'sent') setPhase('idle'); next(); }
  async function move() {
    if (!config || !market || !asset || parsed === null || pending.current) return;
    pending.current = true; setBusy(true); setError(''); setStartedAt(Date.now()); setPhase('signing');
    const verb = direction === 'deposit' ? 'Deposited' : 'Withdrew', shown = formatAmount(parsed, 4) + ' ' + asset.symbol;
    try {
      const receipt = await executeNativeFunding(config, { state: market, amount: parsed, asset: asset.id, withdrawal: direction === 'withdraw' } satisfies NativeFundingReview, app.sendNativeInstructions);
      const confirmed = ['processed', 'confirmed', 'finalized'].includes(receipt.status);
      setDoneText(verb + ' ' + shown); setPhase(confirmed ? 'done' : 'sent'); setAmount(''); refreshData();
      if (confirmed) toast.success(verb + ' ' + shown, { description: 'Confirmed on ' + network + '. Final after the network finalizes it.' });
      else toast.info('Transfer sent', { description: 'The network has not confirmed it yet. Check Activity before trying again.' });
      setTimeout(() => setPhase(value => value === 'done' || value === 'sent' ? 'idle' : value), confirmed ? 2600 : 5000);
    } catch (issue) { setError(message(issue)); setPhase('idle'); }
    finally { pending.current = false; setBusy(false); }
  }
  async function runStep(kind: 'enroll' | 'accounts') {
    if (!config || !wallet || pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try {
      if (kind === 'enroll') await enrollNativeProfile(config, wallet.address, app.sendNativeInstructions, setProgress);
      else if (market) await setupNativeTokenAccounts(config, market, app.sendNativeInstructions, nativeCredentialSession.lease().signal);
      refreshData();
    } catch (issue) { setError(message(issue)); }
    finally { pending.current = false; setBusy(false); setProgress(''); }
  }

  // The card's one button: what the person needs to do next.
  let button: { label: string; blocked?: string; press: () => void };
  if (!wallet) button = { label: 'Connect wallet', press: app.openWallet };
  else if (loading && (profile === undefined || !market)) button = { label: '', blocked: 'Reading your vault…', press: () => {} };
  else if (!canProtect) button = { label: '', blocked: 'This wallet cannot sign protected transfers', press: () => {} };
  else if (!ready) button = { label: current === 0 && hasKey ? 'Unlock your key' : 'Set up protection', press: () => { unlockOnly.current = false; setSetupOpen(true); } };
  else if (!unlocked) button = { label: 'Unlock your key', press: () => { unlockOnly.current = true; setSetupOpen(true); } };
  else if (parsed === null || parsed === 0n) button = { label: '', blocked: 'Enter an amount', press: () => {} };
  else if (source === null || parsed > source) button = { label: '', blocked: 'Not enough ' + asset!.symbol + (direction === 'deposit' ? ' in your wallet' : ' in the vault'), press: () => {} };
  else button = { label: (direction === 'deposit' ? 'Deposit ' : 'Withdraw ') + formatAmount(parsed, 4) + ' ' + asset!.symbol, press: () => void move() };
  const locked = busy || app.nativeBusy || phase === 'signing' || phase === 'confirming';
  const balancesKnown = !!wallet && !(loading && !market);
  // Opened only to unlock: close as soon as the key is unlocked, so the next press moves tokens.
  useEffect(() => { if (setupOpen && unlockOnly.current && ready && unlocked) { unlockOnly.current = false; setSetupOpen(false); } }, [setupOpen, ready, unlocked]);

  return <div className="page-wrap vault-page"><PageHeader title="Vault" description="Keep tokens where only your post-quantum key can move them." actions={<button className="button button-secondary" type="button" disabled={loading || locked} onClick={refreshData}><RefreshCw size={16} />Refresh</button>} />
    {(error || session.error) && <Notice error>{error || session.error}</Notice>}
    {loading && !configuration ? <Skeleton page /> : !configuration?.enabled ? <section className="panel form-panel"><Empty title="The vault is not connected to a network">No balance or protection status is shown until the site is configured with a reviewed deployment.</Empty><a className="button button-secondary" href="/protocol">Review deployment status</a></section> : <>
      <div className="vault-layout">
        <div className="vault-main"><section className="panel move-card" aria-label="Move tokens between your wallet and vault">
          <div className="move-head">
            <div className="move-tabs" role="tablist" aria-label="Direction" data-direction={direction}><span className="tab-thumb" aria-hidden="true" />
              {(['deposit', 'withdraw'] as const).map(value => <button key={value} type="button" role="tab" aria-selected={direction === value} disabled={locked} onClick={() => change(() => setDirection(value))}>{value === 'deposit' ? 'Deposit' : 'Withdraw'}</button>)}
            </div>
            <span className="move-network">{network}</span>
          </div>
          {!asset ? <Empty title="No vault assets on this network">A reviewed market is needed before tokens can be deposited.</Empty> : <>
            <div className="move-stack">
              <MovePane editable={!!wallet} label="From" place={direction === 'deposit' ? 'Wallet' : 'Vault'} amount={amount} onAmount={value => change(() => setAmount(value))} asset={asset} balance={source} connected={balancesKnown}
                picker={<AssetPicker assets={assets} value={asset.id} direction={direction} disabled={locked} connected={!!wallet} onChange={id => change(() => setAssetId(id))} />} />
              <FlipButton direction={direction} disabled={locked} onFlip={() => change(() => setDirection(value => value === 'deposit' ? 'withdraw' : 'deposit'))} />
              <MovePane label="To" place={direction === 'deposit' ? 'Vault' : 'Wallet'} amount={amount} asset={asset} balance={destination} connected={balancesKnown}
                after={parsed !== null && destination !== null ? destination + parsed : undefined} />
            </div>
            <dl className="move-facts">
              <div><dt>Rate</dt><dd>1 : 1. This is a transfer, not a trade</dd></div>
              <div><dt>Approval</dt><dd>Your post-quantum key, then your wallet</dd></div>
              <div><dt>Network fee</dt><dd>Paid in SOL by your wallet</dd></div>
            </dl>
          </>}
          <MoveButton phase={phase} label={button.label} blocked={button.blocked} doneLabel={doneText} onPress={button.press} />
          {phase === 'confirming' && <p className="move-hint" role="status">Confirmed is not final. Activity shows when it finalizes.</p>}
          {wallet && !canProtect && <p className="move-hint">Use a wallet that supports version 1 transactions on {network}. Ledger and other hardware wallets cannot sign them.</p>}
          {!wallet && <p className="move-hint">Your wallet pays network fees. Your post-quantum key, kept in this browser, is what moves tokens out of the vault.</p>}
        </section>
        {wallet && <NativeOperationHistory labels={['Vault ', 'Protected native ']} onRefresh={refreshData} />}</div>

        {wallet && <section className="panel protect-card" aria-label="Protection status">
          <div className="region-head"><h2>Protection</h2><Tag tone={ready ? 'good' : 'neutral'}>{ready ? (unlocked ? 'On · key unlocked' : 'On · key locked') : 'Not set up'}</Tag></div>
          <ol className="protect-steps">{steps.map((step, index) => <li key={step.title} className={step.done ? 'done' : index === current ? 'current' : ''}>
            <span className="step-dot" aria-hidden="true">{step.done ? <Check size={13} /> : index + 1}</span>
            <span className="step-text"><strong>{step.title}</strong><span>{step.detail}</span></span>
            <span className="sr-only">{step.done ? 'Done' : index === current ? 'Next' : 'Not started'}</span>
          </li>)}</ol>
          {!ready && <button className="button button-primary" type="button" disabled={!canProtect || locked} onClick={() => setSetupOpen(true)}>{current === 0 && !hasKey ? 'Start setup' : 'Continue setup'}</button>}
          {ready && unlocked && <button className="button button-secondary" type="button" onClick={nativeCredentialSession.lock}><LockKeyhole size={16} />Lock key</button>}
          {configuration.markets.length > 1 && <Select label="Market" value={activeMarket?.baseMint ?? ''} options={configuration.markets.map(item => ({ value: item.baseMint, label: item.symbol + ' / ' + item.quoteSymbol }))} onChange={value => change(() => setSelected(value))} />}
          <details><summary>Details</summary><dl>
            {binding && <div><dt>Protected profile</dt><dd><Address value={binding.profile} label="protected profile" /></dd></div>}
            {session.snapshot.fingerprint && <div><dt>Key fingerprint</dt><dd><Address value={session.snapshot.fingerprint} label="key fingerprint" /></dd></div>}
            {profile && <><div><dt>Authorization nonce</dt><dd>{String(profile.nonce)}</dd></div><div><dt>Key epoch</dt><dd>{String(profile.epoch)}</dd></div></>}
            {market && <div><dt>Balances read at slot</dt><dd>{String(market.slot)} · confirmed</dd></div>}
          </dl></details>
          {market && activeMarket && <a className="text-link" href={'/markets/native-' + market.accounts.market}>Trade {activeMarket.symbol} from the vault</a>}
        </section>}
      </div>
    </>}
    {setupOpen && <Dialog title={ready && !unlocked ? 'Unlock your key' : 'Set up protection'} onClose={() => { if (!busy && !app.nativeBusy) setSetupOpen(false); }}>
      <div className="setup-dialog">
        {!(ready && !unlocked) && <ol className="protect-steps">{steps.map((step, index) => <li key={step.title} className={step.done ? 'done' : index === current ? 'current' : ''}>
          <span className="step-dot" aria-hidden="true">{step.done ? <Check size={13} /> : index + 1}</span><span className="step-text"><strong>{step.title}</strong></span><span />
        </li>)}</ol>}
        {(current === 0 || (current >= 2 && !unlocked) || (ready && !unlocked)) && <CredentialPanel compact binding={binding} profile={profile} disabled={busy || app.nativeBusy || !canProtect} />}
        {current === 1 && <>
          <p>Download the encrypted backup and keep it with your passphrase. Without both, tokens in the vault cannot be recovered.</p>
          <CredentialPanel compact binding={binding} profile={profile} disabled={busy || app.nativeBusy} />
          <label className={'setup-ack' + (exported ? '' : ' is-disabled')}><input type="checkbox" checked={backupSaved} disabled={!exported} onChange={event => { setBackupSaved(event.target.checked); if (wallet) localStorage.setItem(backupKey(wallet.address), event.target.checked ? '1' : '0'); }} />{exported ? 'I saved the backup file and I know the passphrase.' : 'Export the encrypted backup first, then confirm you saved it.'}</label>
        </>}
        {current === 2 && unlocked && <>
          <p>Your wallet will ask you to approve up to six transactions. They register your key on {network}. Keep this page open until it finishes.</p>
          <button className="button button-primary" type="button" disabled={busy || app.nativeBusy} onClick={() => void runStep('enroll')}>{busy ? progress || 'Waiting for your wallet…' : 'Turn on protection'}</button>
        </>}
        {current === 3 && unlocked && <>
          <p>Open a token account in the vault for each asset. Your wallet pays a small SOL deposit for each account.</p>
          <button className="button button-primary" type="button" disabled={busy || app.nativeBusy} onClick={() => void runStep('accounts')}>{busy ? 'Waiting for your wallet…' : 'Open vault accounts'}</button>
        </>}
        {ready && unlocked && <><Notice>Protection is on. You can deposit and withdraw now.</Notice><button className="button button-primary" type="button" onClick={() => setSetupOpen(false)}>Done</button></>}
        {error && <Notice error>{error}</Notice>}
      </div>
    </Dialog>}
  </div>;
}
