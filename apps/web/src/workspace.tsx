import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpToLine, Check, Coins, Fingerprint, FlaskConical, ImagePlus, LockKeyhole, Search, ShieldCheck, Wallet } from 'lucide-react';
import { toast } from 'sonner';
import { FEE_BPS } from '../../../packages/protocol/fees.ts';
import { formatAmount, GRADUATION_RESERVE, initialCurve, parseAmount, progress, SCALE, swap, type Quote } from '../../../packages/protocol/curve.ts';
import { type Receipt } from '../../../packages/protocol/lab.ts';
import { ActivityTable } from './markets.tsx';
import { isAddress } from './data.ts';
import { navigate, useApp, useStored } from './state.tsx';
import { Address, Dialog, Empty, Notice, PageHeader, Tag } from './ui.tsx';
import { CounterSeal, Select, Skeleton } from './effects.tsx';
import { NativeLaunch } from './native-launch.tsx';
import { NativePortfolio } from './native-markets.tsx';
import { useNativeData } from './native-data.ts';
import { type NativeReceipt } from '../../../packages/solana/native-client.ts';
import { NativeOperationHistory, NativeVault } from './native-vault.tsx';

function errorMessage(error: unknown) { return error instanceof Error ? error.message : 'The operation could not be completed.'; }

export function Vault() {
  const { simulationEnabled } = useApp();
  return simulationEnabled ? <SampleVault /> : <NativeVault />;
}
function SampleVault() {
  const app = useApp();
  const [amount, setAmount] = useState('');
  const [limit, setLimit] = useState('50');
  const [perTrade, setPerTrade] = useState('10');
  const [task, setTask] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [review, setReview] = useState<'deposit' | 'withdraw'>();
  const pending = useRef(false);
  const snapshot = app.snapshot;
  const session = snapshot?.session;

  async function run(label: string, action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setTask(label); setNotice(''); setError('');
    try { await action(); } catch (error) { setError(errorMessage(error)); if (label !== 'deposit' && label !== 'withdraw') toast.error('Sample operation failed', { description: errorMessage(error) }); }
    finally { setTask(''); pending.current = false; }
  }

  if (!app.simulationEnabled) return <div className="page-wrap"><PageHeader title="Vault" description="Independent authorization for eligible protected custody." actions={<Tag>Not yet available</Tag>} /><div className="workspace-grid"><section className="panel form-panel"><div className="region-head"><h2>Protected custody</h2><LockKeyhole size={24} aria-hidden="true" /></div><Empty title="No verified vault connection">Protected balances and enrollment will appear once native custody is connected to a verified deployment. Connecting a wallet alone does not protect its assets.</Empty><a href="/protocol" className="button button-primary">Review deployment status</a></section><section className="panel form-panel"><h2>Wallet connection</h2>{app.wallet ? <><Address value={app.wallet.address} label="wallet address" /><p className="muted">Connected for public reads. Protection status is unavailable.</p><a href="/portfolio" className="text-link">View public balance</a></> : <><p className="muted">Connect a wallet to view its public SOL balance.</p><button className="button button-secondary" type="button" onClick={app.openWallet}><Wallet size={20} aria-hidden="true" />Connect wallet</button></>}<div className="divider" /><p className="muted">Explore credential enrollment and sample transfers without real funds.</p><a href="/settings" className="text-link">Enable local simulation in Settings</a></section></div></div>;

  async function move(action: 'deposit' | 'withdraw') {
    await run(action, async () => {
      try {
        const lab = await app.startLab();
        const receipt = await app.execute(lab.preview(action, parseAmount(amount), 'Protected'));
        setAmount('');
        setNotice('Sample ' + action + ' verified. Receipt ' + receipt.id + '.');
      } finally { setReview(undefined); }
    });
  }

  return <div className="page-wrap">
    <PageHeader eyebrow="PROTECTED CUSTODY" title="Vault" description="Enroll a separate credential and test authorization against sample balances." actions={<Tag tone="warm">Local simulation</Tag>} />
    <div className="metric-strip">
      <div><span>Vault USDC</span><strong>{formatAmount(snapshot?.protected.quote ?? 0n, 4)}</strong></div>
      <div><span>Vault CFLOW</span><strong>{formatAmount(snapshot?.protected.base ?? 0n, 4)}</strong></div>
      <div><span>Sample standard USDC</span><strong>{formatAmount(snapshot?.standard.quote ?? 0n, 4)}</strong></div>
      <div><span>Independent key</span><strong>{snapshot?.enrolled ? 'Enrolled' : 'Awaiting enrollment'}</strong></div>
    </div>
    <div className="workspace-grid">
      <section className="panel form-panel">
        <div className="region-head"><div><h2>Independent credential</h2><p>ML-DSA-44 · Local and ephemeral</p></div><Fingerprint size={24} /></div>
        <p className="muted">Enrollment generates an independent key and verifies proof of possession. The credential and balances reset when this page session is reloaded.</p>
        <button type="button" className="button button-primary" disabled={Boolean(task) || snapshot?.enrolled} onClick={() => void run('enroll', async () => { await app.enroll(); setNotice('Independent sample credential enrolled.'); toast.success('Sample credential enrolled', { description: 'Local and ephemeral. No on-chain protection is active.' }); })}>
          {snapshot?.enrolled ? <Check size={16} /> : <ShieldCheck size={16} />}{snapshot?.enrolled ? 'Credential enrolled' : task === 'enroll' ? 'Enrolling…' : 'Enroll sample credential'}
        </button>
        <div className="divider" />
        <h3>Move sample USDC</h3>
        <label className="field">Amount (USDC)<input inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} placeholder="100" /></label>
        <div className="button-row">
          <button className="button button-secondary" type="button" disabled={!snapshot?.enrolled || !amount || Boolean(task)} onClick={() => setReview('deposit')}><ArrowDownToLine size={16} />Review deposit</button>
          <button className="button button-secondary" type="button" disabled={!snapshot?.enrolled || !amount || Boolean(task)} onClick={() => setReview('withdraw')}><ArrowUpToLine size={16} />Review withdrawal</button>
        </div>
      </section>
      <section className="panel form-panel">
        <div className="region-head"><div><h2>Bounded session</h2><p>Five-minute sample policy</p></div><LockKeyhole size={20} /></div>
        <p className="muted">Authorize sample buys within fixed limits. Session keys can buy into the sample vault. Withdrawals always require full protected authorization.</p>
        {session && <dl className="quote-details"><div><dt>Remaining limit</dt><dd>{formatAmount(session.remaining, 4)} USDC</dd></div><div><dt>Expires at</dt><dd>{new Date(session.expires).toLocaleTimeString()}</dd></div></dl>}
        <div className="field-pair">
          <label className="field">Cumulative max<input inputMode="decimal" value={limit} onChange={event => setLimit(event.target.value)} /></label>
          <label className="field">Per-trade max<input inputMode="decimal" value={perTrade} onChange={event => setPerTrade(event.target.value)} /></label>
        </div>
        <div className="button-row">
          <button className="button button-primary" type="button" disabled={!snapshot?.enrolled || Boolean(task)} onClick={() => void run('session', async () => {
            await app.addSession(parseAmount(limit), parseAmount(perTrade));
            setNotice('The bounded sample session is active.');
            toast.success('Sample session started', { description: 'Five-minute policy in the local model only.' });
          })}>{session ? 'Replace sample session' : 'Start sample session'}</button>
          {session && <button type="button" className="button button-secondary" disabled={Boolean(task)} onClick={() => { app.revokeSession(); setNotice('Sample session revoked.'); toast.success('Sample session revoked'); }}>Revoke</button>}
        </div>
      </section>
    </div>
    {error && <Notice error>{error}</Notice>}{notice && <Notice>{notice}</Notice>}
    <section className="panel ledger"><div className="region-head padded"><h2>Custody activity</h2><a href="/explorer" className="text-link">Open explorer</a></div><ActivityTable receipts={snapshot?.history.filter(row => row.action === 'deposit' || row.action === 'withdraw') ?? []} /></section>
    {review && <Dialog title={review === 'deposit' ? 'Confirm sample deposit' : 'Confirm sample withdrawal'} onClose={() => { if (!task) setReview(undefined); }}>
      <p className="muted">Move {amount} sample USDC {review === 'deposit' ? 'into the vault' : 'to the sample wallet'}. Both local credentials authorize this intent.</p>
      <button aria-busy={!!task} className="button button-primary" type="button" disabled={Boolean(task)} onClick={() => void move(review)}>{task ? 'Verifying…' : 'Confirm in simulation'}</button>
    </Dialog>}
  </div>;
}

interface LaunchDraft { name: string; symbol: string; description: string; website: string; social: string; template: 'standard' | 'protected'; initial: string }
const DEFAULT_DRAFT: LaunchDraft = { name: '', symbol: '', description: '', website: '', social: '', template: 'protected', initial: '' };

export function Launch() {
  const { simulationEnabled } = useApp();
  const [draft, setDraft] = useStored('launch-draft', DEFAULT_DRAFT);
  const [image, setImage] = useState<{ url: string; name: string }>();
  const [error, setError] = useState('');
  const [prepared, setPrepared] = useState<{ quote?: Quote }>();
  const launchForm = useRef<HTMLFormElement>(null);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState('');
  useEffect(() => () => { if (image) URL.revokeObjectURL(image.url); }, [image]);
  function edit<K extends keyof LaunchDraft>(key: K, value: LaunchDraft[K]) { setDraft(previous => ({ ...previous, [key]: value })); setPrepared(undefined); setSaved(false); setError(''); }
  function plan() {
    setError('');
    setSaveError('');
    try {
      if (!draft.name.trim() || !/^[A-Z0-9]{2,8}$/.test(draft.symbol)) {
        launchForm.current?.querySelector<HTMLInputElement>(!draft.name.trim() ? 'input[name="token-name"]' : 'input[name="ticker"]')?.focus();
        throw new Error('Enter a token name and a 2–8 character ticker using letters and numbers.');
      }
      for (const field of ['website', 'social'] as const) {
        if (!draft[field].trim()) continue;
        try { const url = new URL(draft[field]); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(); }
        catch { launchForm.current?.querySelector<HTMLInputElement>(`input[name="${field}"]`)?.focus(); throw new Error(`Enter a complete https:// URL for the ${field === 'website' ? 'website' : 'social link'}, or leave it blank.`); }
      }
      const purchase = simulationEnabled && draft.initial ? parseAmount(draft.initial) : 0n;
      if (purchase > 10_000n * SCALE) throw new Error('Enter an optional sample purchase of at most 10,000 USDC.');
      setPrepared({ quote: purchase > 0n ? swap(initialCurve(), 'buy', purchase) : undefined });
    } catch (error) { setError(errorMessage(error)); }
  }
  function saveConfiguration() {
    try {
      const serialized = JSON.stringify(draft);
      localStorage.setItem('counterflow.launch-draft', serialized);
      if (localStorage.getItem('counterflow.launch-draft') !== serialized) throw new Error('Storage verification failed');
      setPrepared(undefined);
      setSaved(true);
      toast.success('Configuration saved', { description: 'Saved in this browser. No token was published or transaction signed.' });
    } catch {
      setSaveError('This browser could not save your configuration. Keep this page open and allow site storage, then try again.');
      toast.error('Configuration could not be saved', { description: 'Allow site storage, then try again. Keep this page open to retain your draft.' });
    }
  }
  return <div className="page-wrap launch-layout">
    <PageHeader title="Launch a token" description="Start with an identity. Review every detail before it goes on-chain." />
    <div className="workspace-grid form-grid">
      <form ref={launchForm} noValidate className="panel form-panel" onSubmit={event => { event.preventDefault(); plan(); }}>
        <div className="region-head"><div><h2>Token identity</h2><p>Metadata appears on the market page.</p></div></div>
        <label className="upload-zone">{image ? <img src={image.url} alt="Selected token artwork" width="74" height="74" /> : <ImagePlus size={24} aria-hidden="true" />}<strong>{image ? image.name : 'Upload token artwork'}</strong><small>PNG, JPEG or WebP · Up to 5 MB</small><input id="token-image-input" aria-label="Token image" type="file" accept="image/png,image/jpeg,image/webp" onChange={event => {
          const file = event.target.files?.[0];
          if (!file) return;
          setPrepared(undefined);
          if (file.size > 5_000_000 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) { setError('Choose a PNG, JPEG or WebP under 5 MB.'); return; }
          setImage({ url: URL.createObjectURL(file), name: file.name }); setError('');
        }} /></label>
        <div className="field-pair"><label className="field">Name<input name="token-name" autoComplete="off" value={draft.name} maxLength={40} required onChange={event => edit('name', event.target.value)} placeholder="Token name" /></label><label className="field">Ticker<input name="ticker" autoComplete="off" spellCheck={false} value={draft.symbol} maxLength={8} required onChange={event => edit('symbol', event.target.value.toUpperCase())} placeholder="SYMBOL" /></label></div>
        <label className="field">Description<textarea value={draft.description} maxLength={300} onChange={event => edit('description', event.target.value)} placeholder="What is this token for?" /></label>
        <div className="field-pair"><label className="field">Website (optional)<input name="website" autoComplete="off" spellCheck={false} type="url" value={draft.website} onChange={event => edit('website', event.target.value)} placeholder="https://" /></label><label className="field">Social link (optional)<input name="social" autoComplete="off" spellCheck={false} type="url" value={draft.social} onChange={event => edit('social', event.target.value)} placeholder="https://" /></label></div>
        <div className="divider" /><h3>Launch policy</h3>
        <div className="field"><span>Security template</span><Select label="Security template" value={draft.template} onChange={value => edit('template', value as LaunchDraft['template'])} options={[{ value: 'protected', label: 'Security-enabled template', description: 'Independent authorization for covered operations' }, { value: 'standard', label: 'Standard template', description: 'Conventional wallet authorization' }]} /></div>
        {simulationEnabled && <label className="field">Optional initial purchase (sample USDC)<input value={draft.initial} inputMode="decimal" placeholder="0" onChange={event => edit('initial', event.target.value)} /></label>}
        {error && <Notice error>{error}</Notice>}
        <button type="submit" className="button button-primary launch-submit">Review launch configuration</button>
      </form>
      <aside className="panel form-panel launch-preview">
        <div className="region-head"><div><h2>Token preview</h2><p>Updates as you create.</p></div></div>
        <div className="token-preview">{image ? <img src={image.url} width={64} height={64} alt={draft.name ? draft.name + ' token artwork' : 'Uploaded token artwork'} /> : <label className="token-art-slot" htmlFor="token-image-input"><ImagePlus size={20} aria-hidden="true" /><span className="sr-only">Add token artwork</span></label>}<div><h3>{draft.name || 'Token name'}</h3><span className="mono muted">{draft.symbol || 'Ticker'}</span></div></div>
        {draft.description && <p className="muted">{draft.description}</p>}
        <dl className="quote-details">
          <div><dt>Model supply</dt><dd>1,000,000,000</dd></div><div><dt>Starting / graduation FDV</dt><dd>5K / 50K USDC</dd></div>
          <div><dt>Initial funded reserve</dt><dd>0 USDC</dd></div><div><dt>Model trading fee</dt><dd>{String(FEE_BPS)} bps · 1.5%</dd></div><div><dt>Creator / holders / protocol</dt><dd>0.3% / 0.6% / 0.6%</dd></div>
          <div><dt>Security</dt><dd>{draft.template === 'protected' ? 'Security-enabled' : 'Standard'}</dd></div>
          <div><dt>Deployment and rent</dt><dd>Requires network estimate</dd></div>
        </dl>
        <Notice>Save this token now and launch it when Counterflow goes live. Creator and holder rewards start once it trades.</Notice>
      </aside>
    </div>
    <NativeLaunch name={draft.name} symbol={draft.symbol} />
    {prepared && <Dialog title="Review launch draft" onClose={() => setPrepared(undefined)}>
      <p><b>{draft.name}</b> <span className="mono">{draft.symbol}</span></p>
      <dl className="quote-details">
        <div><dt>Supply policy</dt><dd>Fixed supply after minting</dd></div><div><dt>Freeze / permanent delegate</dt><dd>None in template</dd></div>
        <div><dt>Hook policy</dt><dd>{draft.template === 'protected' ? 'Counterflow hook template' : 'Standard transfers'}</dd></div>{simulationEnabled && <div><dt>Initial purchase</dt><dd>{draft.initial || '0'} sample USDC</dd></div>}
        {prepared.quote && <><div><dt>Modeled purchase output</dt><dd>{formatAmount(prepared.quote.output)} {draft.symbol}</dd></div><div><dt>Modeled purchase fee</dt><dd>{formatAmount(prepared.quote.fee)} USDC</dd></div></>}
        <div><dt>Rent and deployment</dt><dd>Not estimated</dd></div><div><dt>Creator fees and LP rights</dt><dd>Pending deployment policy</dd></div>
      </dl>
      <Notice>Save the configuration in this browser. Artwork is a temporary preview. Review produces no on-chain transaction.</Notice>
      {saveError && <Notice error>{saveError}</Notice>}
      <button className="button button-primary" type="button" onClick={saveConfiguration}>Save reviewed configuration</button>
    </Dialog>}
    {saved && <Dialog title="Configuration saved" onClose={() => setSaved(false)}><div className="launch-confirmation"><CounterSeal /><h3>{draft.name} is ready for your next step.</h3><p>The configuration is saved in this browser. Artwork is a temporary preview. No token has been published and no transaction has been signed.</p><button className="button button-primary" type="button" onClick={() => setSaved(false)}>Back to configuration</button></div></Dialog>}
  </div>;
}

async function requestRpc<T>(method: string, params: unknown[], signal: AbortSignal): Promise<T> {
  const response = await fetch('https://api.mainnet-beta.solana.com', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) throw new Error('Solana RPC is temporarily unavailable.');
  const body = await response.json() as { result?: T; error?: { message: string } };
  if (body.error || body.result === undefined) throw new Error('The requested chain data is unavailable.');
  return body.result;
}

export function Portfolio() {
  const { wallet, snapshot, simulationEnabled, openWallet } = useApp();
  const canReadMainnet = wallet?.chains.includes('solana:mainnet') ?? false;
  const [chain, setChain] = useState<{ address: string; value: number; slot: number }>();
  const [issue, setIssue] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [tab, setTab] = useState('Positions');
  useEffect(() => {
    setChain(undefined); setIssue('');
    if (!wallet || !canReadMainnet || !isAddress(wallet.address)) return;
    const controller = new AbortController();
    requestRpc<{ value: number; context: { slot: number } }>('getBalance', [wallet.address, { commitment: 'confirmed' }], controller.signal)
      .then(data => { if (!controller.signal.aborted) setChain({ address: wallet.address, value: data.value, slot: data.context.slot }); })
      .catch(error => { if (!controller.signal.aborted) setIssue(errorMessage(error)); });
    return () => controller.abort();
  }, [wallet, canReadMainnet, refresh]);
  return <div className="page-wrap portfolio-page">
    <PageHeader title="Portfolio" description="Your balances, positions and authorization activity." actions={<a className="button button-secondary" href="/vault">Manage vault</a>} />
    <div className="portfolio-summary">
      <section className="portfolio-balance"><div className="region-head"><h2>Wallet balance</h2><Wallet size={20} /></div><strong className="balance-number mono">{canReadMainnet && chain && chain.address === wallet?.address ? (chain.value / 1e9).toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—'}<small>SOL</small></strong>{wallet ? <Address value={wallet.address} label="wallet address" /> : <><p className="muted">Connect your wallet to see your public balance.</p><button className="button button-secondary" type="button" onClick={openWallet}>Connect wallet</button></>}{wallet && canReadMainnet && <><p className="small muted">{chain ? 'Solana RPC · Confirmed, not finalized · Slot ' + chain.slot.toLocaleString() : issue ? 'RPC balance unavailable.' : 'Loading public balance…'}</p>{!chain && !issue && <Skeleton rows={1} />}<button className="button button-secondary" type="button" disabled={!chain && !issue} onClick={() => setRefresh(value => value + 1)}>{!chain && !issue ? 'Refreshing…' : 'Refresh balance'}</button></>}{wallet && !canReadMainnet && <Notice>This account has not authorized Solana mainnet. Select a compatible account to read its public mainnet balance; local claim receipts remain separate.</Notice>}{issue && <Notice error>{issue} Use Refresh balance to retry.</Notice>}</section>
      <section className="portfolio-performance"><div className="region-head"><h2>Profit & loss</h2><Tag>Unavailable</Tag></div><Empty title="A complete history comes first">Performance will appear when settled positions and a reliable cost basis are available.</Empty></section>
      <section className="portfolio-coverage"><div className="region-head"><h2>Authorization</h2><ShieldCheck size={20} /></div>{simulationEnabled ? <dl className="quote-details"><div><dt>Sample credential</dt><dd>{snapshot?.enrolled ? 'Enrolled' : 'Not enrolled'}</dd></div><div><dt>Session limit</dt><dd>{snapshot?.session ? formatAmount(snapshot.session.remaining, 4) + ' USDC' : 'No active session'}</dd></div><div><dt>Balance source</dt><dd>Local simulation</dd></div></dl> : <><Tag>Not verified</Tag><p className="muted">Check the vault for verified enrollment and protected balances. Connecting a wallet alone does not protect its assets.</p></>}<a href="/vault" className="text-link">Review protection</a></section>
    </div>
    <div className="portfolio-lower"><section className="panel"><nav className="tabs" aria-label="Portfolio views">{['Positions', 'History'].map(item => <button type="button" aria-pressed={tab === item} className={tab === item ? 'active' : ''} key={item} onClick={() => setTab(item)}>{item}</button>)}</nav>{tab === 'History' ? simulationEnabled ? <ActivityTable receipts={snapshot?.history ?? []} /> : <NativeOperationHistory labels={['']} onRefresh={() => {}} /> : !simulationEnabled ? <NativePortfolio /> : <><div className="source-line"><Tag>Simulation</Tag><span>Sample balances remain separate from your wallet.</span></div>{snapshot ? <div className="table-frame"><table><caption className="sr-only">Sample positions by custody account</caption><thead><tr><th>Asset</th><th>Standard</th><th>Protected</th></tr></thead><tbody><tr><th>USDC</th><td>{formatAmount(snapshot.standard.quote,4)}</td><td>{formatAmount(snapshot.protected.quote,4)}</td></tr><tr><th>CFLOW</th><td>{formatAmount(snapshot.standard.base,4)}</td><td>{formatAmount(snapshot.protected.base,4)}</td></tr></tbody></table></div> : <Empty title="No sample positions yet"><a className="button button-secondary" href="/markets/counterflow">Open sample terminal</a></Empty>}</>}</section><section className="panel"><div className="region-head padded"><h2>Recent activity</h2><Tag>{simulationEnabled ? 'Simulation' : 'Local receipts'}</Tag></div>{simulationEnabled ? <ActivityTable receipts={snapshot?.history.slice(0,5) ?? []} compact /> : <NativeOperationHistory labels={['']} onRefresh={() => {}} />}</section></div>
  </div>;
}

export function Explorer({ search }: { search: string }) {
  const { snapshot, simulationEnabled, nativeReceipts, nativeBusy, reconcileNativeReceipt } = useApp();
  const [query, setQuery] = useState(new URLSearchParams(search).get('id') ?? '');
  const [active, setActive] = useState(query);
  const [remote, setRemote] = useState<{ slot: number; commitment: string; error: boolean }>();
  const [issue, setIssue] = useState('');
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const history = simulationEnabled ? snapshot?.history ?? [] : [];
  const nativeReceipt = nativeReceipts.find(item => item.signature === active);
  const [checkingNative, setCheckingNative] = useState(false);
  const receipt = history.find(item => item.id === active);
  const matches = !receipt && active ? history.filter(item => item.owner === active || item.market === active) : history;
  useEffect(() => {
    const id = new URLSearchParams(search).get('id') ?? '';
    setActive(id); setQuery(id);
  }, [search]);
  useEffect(() => {
    setRemote(undefined); setIssue(''); setLoading(false);
    if (nativeReceipt || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(active)) return;
    const controller = new AbortController();
    setLoading(true);
    requestRpc<{ value: Array<{ slot: number; confirmationStatus: string; err: unknown } | null> }>('getSignatureStatuses', [[active], { searchTransactionHistory: true }], controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        const status = data.value[0];
        if (status) setRemote({ slot: status.slot, commitment: status.confirmationStatus ?? 'Unknown', error: Boolean(status.err) });
        else setIssue('The RPC source did not return a transaction status.');
      }).catch(error => { if (!controller.signal.aborted) setIssue(errorMessage(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [active, retry, nativeReceipt?.signature]);

  return <div className="page-wrap">
    <PageHeader eyebrow="EXECUTION EVIDENCE" title="Verification explorer" description="Inspect the economic action, authorization scope and observed commitment." />
    <form className="explorer-search" onSubmit={event => { event.preventDefault(); navigate('/explorer?id=' + encodeURIComponent(query.trim())); }}>
      <label className="search-box"><Search size={20} /><input aria-label="Receipt, signature or Solana address" placeholder="Receipt, signature or Solana address" value={query} onChange={event => setQuery(event.target.value)} /></label><button aria-busy={!!loading} className="button button-primary" type="submit" disabled={!query.trim() || loading}>{loading ? 'Inspecting…' : 'Inspect'}</button>
    </form>
    {loading && <Skeleton rows={3} />}
    {issue && <Notice error>{issue} <button type="button" className="text-link" disabled={loading} onClick={() => setRetry(value => value + 1)}>Retry lookup</button></Notice>}
    {nativeReceipt ? <NativeReceiptDetails receipt={nativeReceipt} checking={checkingNative || nativeBusy} onCheck={async () => { setCheckingNative(true); try { await reconcileNativeReceipt(nativeReceipt.signature); } catch (error) { toast.error('Could not reconcile transaction', { description: errorMessage(error) }); } finally { setCheckingNative(false); } }} /> : receipt ? <ReceiptDetails receipt={receipt} /> : remote ? <section className="panel form-panel"><div className="region-head"><h2>Mainnet transaction · read only</h2><Tag>{remote.commitment}</Tag></div><Address value={active} label="transaction signature" /><dl className="quote-details"><div><dt>Slot</dt><dd>{remote.slot.toLocaleString()}</dd></div><div><dt>Outcome</dt><dd>{remote.error ? 'Failed' : 'Success'}</dd></div><div><dt>Counterflow proof</dt><dd>Not indexed</dd></div></dl><p className="small muted">Public mainnet RPC observation. This is separate from local Counterflow execution. Confirmed transactions may not yet be finalized.</p><a className="text-link" href={'https://explorer.solana.com/tx/' + active} target="_blank" rel="noopener noreferrer">View on Solana Explorer</a></section> :
      isAddress(active) ? <section className="panel form-panel"><h2>Solana account or mint</h2><Address value={active} /><a className="text-link" href={'https://explorer.solana.com/address/' + active} target="_blank" rel="noopener noreferrer">Open account on Solana Explorer</a></section> :
        <section className="panel ledger"><div className="region-head padded"><h2>{simulationEnabled ? active ? 'Matching sample receipts' : 'Recent sample receipts' : 'Native activity'}</h2><Tag>{simulationEnabled ? 'Simulation' : 'Local receipts'}</Tag></div>{active && !simulationEnabled ? <Empty title="No native result is available">Enter a saved local transaction signature or a public mainnet signature or address. An absent record does not establish failure.</Empty> : simulationEnabled ? <ActivityTable receipts={matches} /> : <NativeOperationHistory labels={['']} onRefresh={() => {}} />}</section>}
  </div>;
}

function NativeReceiptDetails({ receipt, checking, onCheck }: { receipt: NativeReceipt; checking: boolean; onCheck: () => Promise<void> }) {
  return <section className="panel form-panel"><div className="region-head"><h2>{receipt.label}</h2><Tag>{receipt.status.replaceAll('-', ' ')}</Tag></div><Address value={receipt.signature} label="transaction signature" /><dl className="quote-details"><div><dt>Network</dt><dd>Local validator</dd></div><div><dt>Owner</dt><dd><Address value={receipt.owner} label="owner" /></dd></div><div><dt>Observed slot</dt><dd>{receipt.slot ?? 'Not observed'}</dd></div><div><dt>Envelope</dt><dd>{receipt.version === 'legacy' ? 'Legacy' : 'v' + receipt.version} · {receipt.wireBytes.toLocaleString()} bytes</dd></div><div><dt>Genesis</dt><dd><Address value={receipt.configuration.genesis} label="local genesis" /></dd></div></dl><p className="small muted">{receipt.status === 'finalized' ? 'Finalized on the pinned local validator.' : 'This receipt does not yet establish finalized settlement.'} The receipt tracks submission and commitment; it does not independently decode every authorization term.</p>{receipt.error && <Notice error>{receipt.error}</Notice>}{receipt.persistenceWarning && <Notice error>{receipt.persistenceWarning}</Notice>}<button aria-busy={!!checking} type="button" className="button button-secondary" disabled={checking} onClick={() => void onCheck()}>{checking ? 'Checking local status…' : 'Check local signature status'}</button><a href="/docs?topic=explorer" className="text-link">Understand transaction states</a></section>;
}

function ReceiptDetails({ receipt }: { receipt: Receipt }) {
  return <>
    <section className="panel form-panel receipt-summary"><div className="region-head"><div><h2>Receipt {receipt.id}</h2><p>{new Date(receipt.time).toLocaleString()}</p></div><Tag tone="warm">Local simulation</Tag></div><p>Completed in the local model. There is no Solana transaction signature or confirmation for this receipt.</p></section>
    <div className="workspace-grid proof-details">
      <section className="panel form-panel"><span className="eyebrow">FORWARD FLOW</span><h2>Economic action</h2><dl className="quote-details"><div><dt>Action</dt><dd className="capitalize">{receipt.action}</dd></div><div><dt>Source</dt><dd>{receipt.source}</dd></div><div><dt>Destination</dt><dd>{receipt.destination}</dd></div><div><dt>Input</dt><dd>{formatAmount(receipt.input)}</dd></div><div><dt>Output</dt><dd>{formatAmount(receipt.output)}</dd></div></dl></section>
      <section className="panel form-panel"><span className="eyebrow">COUNTERFLOW</span><h2>Authorization</h2><dl className="quote-details"><div><dt>Mode</dt><dd>{receipt.mode}</dd></div><div><dt>Nonce</dt><dd>{receipt.nonce}</dd></div><div><dt>Per-action PQ proof</dt><dd>{receipt.proofBytes ? receipt.proofBytes.toLocaleString() + ' bytes verified' : 'None'}</dd></div><div><dt>Enforcement</dt><dd>Local model</dd></div></dl></section>
    </div>
  </>;
}

export function Protocol() {
  const { snapshot, simulationEnabled } = useApp();
  const source = useNativeData<{ markets: number | null; trades: number | null }>('/status');
  const current = source.data?.complete && source.data.freshness === 'current';
  const curve = snapshot?.curve;
  const history = snapshot?.history ?? [];
  if (!simulationEnabled) return <div className="page-wrap"><PageHeader title="Protocol status" description="Native market infrastructure, verified availability and fee policy." actions={<Tag>Local development</Tag>} /><div className="metric-strip"><div><span>Native markets</span><strong>{current ? source.data?.data.markets?.toLocaleString() ?? 'Unavailable' : 'Unavailable'}</strong></div><div><span>Finalized trades</span><strong>{current ? source.data?.data.trades?.toLocaleString() ?? 'Unavailable' : 'Unavailable'}</strong></div><div><span>Indexed through slot</span><strong>{current ? source.data?.observedSlot : 'Unavailable'}</strong></div><div><span>Mainnet deployment</span><strong>Pending</strong></div></div><div className="workspace-grid"><section className="panel form-panel"><h2>Counterflow native curve and AMM</h2><p className="muted">Counterflow’s native bonding curve graduates to its own AMM while preserving the transfer hook. Local launch, protected trading and claims are implemented. Execution requires a pinned validator deployment; finalized indexing remains separate from wallet approval.</p><a href="/docs" className="text-link">Read implementation requirements</a></section><section className="panel form-panel"><h2>Trading fee allocation</h2><dl className="quote-details"><div><dt>Native trading fee</dt><dd>1.5% · {String(FEE_BPS)} bps</dd></div><div><dt>Creator allocation</dt><dd>0.3%</dd></div><div><dt>Holder allocation</dt><dd>0.6%</dd></div><div><dt>Protocol allocation</dt><dd>0.6%</dd></div></dl><p className="muted">Creator identity, fee-funded claims and time-weighted holder distributions are implemented and tested locally. No live reward deployment is configured. Holder distributions depend on verified source records and an authorized publisher.</p></section><section className="panel form-panel"><h2>External market data</h2><p className="muted">Meteora supplies a read-only external pool feed. These pools are separate from Counterflow’s native infrastructure and have no verified Counterflow execution route.</p><a href="/markets" className="text-link">Explore external markets</a></section><section className="panel form-panel"><h2>Explore the local model</h2><p className="muted">Opt in to sample balances, illustrative candles and local authorization receipts. Sample activity never counts as settled trading volume.</p><a href="/settings" className="button button-secondary">Open simulation settings</a></section></div></div>;
  return <div className="page-wrap">
    <PageHeader eyebrow="NETWORK AND MODEL STATUS" title="Protocol statistics" description="Inspect native model state and the scope of currently available evidence." actions={<Tag>Local model</Tag>} />
    <div className="metric-strip"><div><span>Funded model reserve</span><strong>{formatAmount(curve ? curve.phase === 'amm' ? curve.ammQuote : curve.reserve : 0n, 4)} USDC</strong></div><div><span>Model fee reserve</span><strong>{formatAmount(curve?.fees ?? 0n, 4)} USDC</strong></div><div><span>Protected sample actions</span><strong>{history.filter(row => row.mode === 'Protected').length}</strong></div><div><span>Mainnet deployment</span><strong>Pending</strong></div></div>
    <div className="workspace-grid">
      <section className="panel form-panel"><h2>Native graduation</h2><p className="muted">The local curve transitions into a constant-product AMM at a modeled 50,000 USDC FDV. Price parameters and funded reserves are shown separately.</p><label className="progress-label">Funded reserve progress<progress max={100} value={curve ? progress(curve) : 0} /></label><span className="mono muted">Reserve threshold {formatAmount(GRADUATION_RESERVE)} USDC</span></section>
      <section className="panel form-panel"><h2>Measured scope</h2><dl className="quote-details"><div><dt>Native market count</dt><dd>1 local model</dd></div><div><dt>Settled trading volume</dt><dd>Unavailable</dd></div><div><dt>On-chain protected accounts</dt><dd>Unavailable</dd></div><div><dt>Policy identifier</dt><dd>counterflow-v1</dd></div></dl><a className="text-link" href="/docs">Security and deployment documentation</a></section>
    </div>
  </div>;
}

export function SettingsPage() {
  const { theme, setTheme, wallet, disconnectWallet, simulationEnabled, setSimulationEnabled, openWallet, walletError } = useApp();
  const [disconnecting, setDisconnecting] = useState(false);
  return <div className="page-wrap"><PageHeader eyebrow="WORKSPACE PREFERENCES" title="Settings" description="Choose the display theme and review your wallet connection." />
    <div className="workspace-grid"><section className="panel form-panel"><h2>Appearance</h2><p className="muted">Display preference is stored in this browser.</p><div className="segment settings-segment" aria-label="Theme">{(['dark', 'light'] as const).map(item => <button key={item} type="button" aria-pressed={theme === item} className={theme === item ? 'pressed capitalize' : 'capitalize'} onClick={() => setTheme(item)}>{item}</button>)}</div></section>
      <section className="panel form-panel"><h2>Wallet and network</h2><p className="muted">Public Solana mainnet reads. Live trading is not available.</p>{wallet ? <><Address value={wallet.address} label="wallet address" /><button aria-busy={!!disconnecting} type="button" className="button button-secondary" disabled={disconnecting} onClick={async () => { setDisconnecting(true); try { await disconnectWallet(); } finally { setDisconnecting(false); } }}>{disconnecting ? 'Disconnecting…' : 'Disconnect wallet'}</button></> : <><p className="muted">No wallet is connected.</p><button className="button button-secondary" type="button" onClick={openWallet}>Connect wallet</button></>}{walletError && <Notice error>{walletError}</Notice>}</section>
      <section className="panel form-panel simulation-settings"><div className="region-head"><h2>Local simulation</h2><FlaskConical size={24} aria-hidden="true" /></div><p id="simulation-description" className="muted">Opt in to sample markets, illustrative charts and balances. Operations run only in this browser and never use real funds. Disabling clears the current sample wallet and receipts.</p><div className="setting-row"><span id="simulation-label">Show simulation tools</span><button className="toggle-control" type="button" role="switch" aria-checked={simulationEnabled} aria-labelledby="simulation-label" aria-describedby="simulation-description" onClick={() => setSimulationEnabled(!simulationEnabled)}><span className="toggle-track" aria-hidden="true" />{simulationEnabled ? 'Enabled' : 'Disabled'}</button></div>{simulationEnabled && <a href="/markets/counterflow" className="text-link">Open sample terminal</a>}</section></div>
  </div>;
}
