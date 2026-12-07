import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { Activity, ArrowUpRight, BookOpen, ChevronDown, ChevronRight, Coins, Command, Compass, Copy, FlaskConical, Gift, Rocket, ScanSearch, Sparkles, LockKeyhole, Menu, PanelTop, Plus, Search, Settings, Wallet, X } from 'lucide-react';
import { Toaster, toast } from 'sonner';
import { navigate, useApp } from './state.tsx';
import { shortId } from './data.ts';
import { NebulaField, Select, Skeleton, useSegmentThumbs } from './effects.tsx';
import { Glyph, glyphFor, type GlyphName } from './glyphs.tsx';
import emblem from '../../../assets/brand/Counterflow_Brand_Kit/brand/favicon-64.png';
import orbital from '../../../assets/brand/Counterflow_Brand_Kit/brand/logo-selected.webp';
const TurnkeyIntegration = lazy(() => import('./turnkey.tsx'));
class WalletBoundary extends Component<{ children: ReactNode; request: number }, { failed: boolean; dismissed: boolean }> {
  state = { failed: false, dismissed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(previous: Readonly<{ children: ReactNode; request: number }>) { if (previous.request !== this.props.request && this.state.failed) this.setState({ dismissed: false }); }
  render() {
    if (!this.state.failed) return this.props.children;
    return this.state.dismissed ? null : <Dialog title="Wallet connection could not load" onClose={() => this.setState({ dismissed: true })}><Notice error>Reload to retry the wallet connection. If you already approved an operation, check its saved receipt before approving again.</Notice><button type="button" className="button button-secondary" onClick={() => location.reload()}>Reload Counterflow</button></Dialog>;
  }
}

export const destinations = [
  { label: 'Overview', route: '/', icon: PanelTop },
  { label: 'Discover', route: '/discover', icon: Compass },
  { label: 'Launch', route: '/launch', icon: Rocket },
  { label: 'Vault', route: '/vault', icon: LockKeyhole },
  { label: 'Portfolio', route: '/portfolio', icon: Wallet },
  { label: 'Rewards', route: '/rewards', icon: Gift },
  { label: 'Creator', route: '/creator', icon: Sparkles },
  { label: 'Explorer', route: '/explorer', icon: ScanSearch },
  { label: 'Protocol', route: '/protocol', icon: Activity },
  { label: 'Docs', route: '/docs', icon: BookOpen },
  { label: 'Settings', route: '/settings', icon: Settings },
];

export function BrandMark({ className, size }: { className: string; size: number }) {
  return <img src={size > 64 ? orbital : emblem} alt="" className={className} width={size} height={size} loading={size > 64 ? 'lazy' : 'eager'} decoding="async" />;
}

const SOLANA_MINT = 'So11111111111111111111111111111111111111112';
/** Token avatar: the official Solana mark (SVGL) for SOL; other tokens without verified artwork get a neutral coin icon. */
export function TokenMark({ symbol, mint, size = 20 }: { symbol?: string; mint?: string; size?: number }) {
  const sol = symbol?.toUpperCase() === 'SOL' || symbol?.toUpperCase() === 'WSOL' || mint === SOLANA_MINT;
  return sol ? <img className="token-logo" src="/brands/solana.svg" alt="" width={size + 12} height={size + 12} /> : <Coins size={size} aria-hidden="true" />;
}

export function Wordmark() {
  return <a className="wordmark" href="/" aria-label="Counterflow home"><BrandMark className="wordmark-mark" size={36} />Counterflow</a>;
}

export function Tag({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'good' | 'warm' }) {
  return <span className={'tag ' + tone}>{children}</span>;
}

export function PageHeader({ eyebrow, title, description, actions }: { eyebrow?: string; title: string; description?: string; actions?: ReactNode }) {
  return <div className="page-header"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{actions && <div className="page-actions">{actions}</div>}</div>;
}

export function Empty({ title, children, glyph }: { title: string; children?: ReactNode; glyph?: GlyphName }) {
  return <div className="empty"><span className="empty-mark" aria-hidden="true"><Glyph name={glyph ?? glyphFor(title)} size={26} /></span><strong>{title}</strong>{children && <div>{children}</div>}</div>;
}

export function Address({ value, label = 'address' }: { value: string; label?: string }) {
  const [copying, setCopying] = useState(false);
  return <span className="address-copy"><span className="mono" aria-hidden="true">{shortId(value)}</span><span className="sr-only">{value}</span><button className="icon-button" type="button" aria-label={'Copy ' + label} disabled={copying} onClick={async () => {
    setCopying(true);
    try { await navigator.clipboard.writeText(value); toast.success('Copied ' + label); }
    catch { toast.error('Could not copy ' + label, { description: 'Allow clipboard access and try again.' }); }
    finally { setCopying(false); }
  }}><Copy size={16} aria-hidden="true" /></button></span>;
}

export function AppToaster() {
  const { theme } = useApp();
  return <Toaster theme={theme} position="bottom-right" closeButton className="feedback-toaster" toastOptions={{ classNames: { toast: 'brand-toast', title: 'brand-toast-title', description: 'brand-toast-description', closeButton: 'brand-toast-close' } }} />;
}

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p className={'notice' + (error ? ' error' : '')} role={error ? 'alert' : 'status'}>{children}</p>;
}

export function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = ref.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  return <dialog ref={ref} onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }} aria-label={title}>
    <section className="dialog-content">
      <div className="dialog-title"><h2>{title}</h2><button className="icon-button" type="button" aria-label="Close dialog" onClick={onClose}><X size={20} /></button></div>
      {children}
    </section>
  </dialog>;
}

const GLASS_SELECTOR = '.panel,.lifecycle-column,.market-preview,.portfolio-summary,.security-visual,.mode-card,.preview-market-row';

export function Shell({ path, children }: { path: string; children: ReactNode }) {
  useSegmentThumbs();
  const { wallet, wallets, connectWallet, disconnectWallet, walletError, walletBusy: walletRequestBusy, nativeBusy, selectWalletAccount, startLab, lab, labError, simulationEnabled, setSimulationEnabled } = useApp();
  const [mockBusy, setMockBusy] = useState(false);
  const [panel, setPanel] = useState<'search' | 'wallet' | 'nav' | null>(null);
  const [query, setQuery] = useState('');
  const [panelBusy, setWalletBusy] = useState(false);
  const [turnkeyRequest, setTurnkeyRequest] = useState(0);
  const walletBusy = panelBusy || walletRequestBusy;
  const section = path.startsWith('/markets') ? '/discover' : '/' + path.split('/')[1];
  const home = path === '/';
  const primary = destinations.filter(item => ['/discover', '/markets', '/launch', '/portfolio', '/vault', '/rewards'].includes(item.route));
  const mobile = destinations.filter(item => ['/discover', '/launch', '/vault', '/portfolio'].includes(item.route));
  useEffect(() => {
    if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    let frame = 0, event: PointerEvent | null = null, lit: HTMLElement | null = null;
    const apply = () => {
      frame = 0;
      const target = event?.target instanceof Element ? event.target.closest<HTMLElement>(GLASS_SELECTOR) : null;
      if (lit && lit !== target) lit.classList.remove('cg-lit');
      lit = target;
      if (!target || !event) return;
      const box = target.getBoundingClientRect();
      target.style.setProperty('--mx', event.clientX - box.left + 'px');
      target.style.setProperty('--my', event.clientY - box.top + 'px');
      target.classList.add('cg-lit');
    };
    const move = (next: PointerEvent) => { event = next; if (!frame) frame = requestAnimationFrame(apply); };
    const leave = () => { lit?.classList.remove('cg-lit'); lit = null; };
    document.addEventListener('pointermove', move, { passive: true });
    document.documentElement.addEventListener('pointerleave', leave);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('pointermove', move); document.documentElement.removeEventListener('pointerleave', leave); };
  }, []);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setQuery('');
        setPanel('search');
      }
    };
    window.addEventListener('keydown', keydown);
    const showWallet = () => setPanel('wallet');
    window.addEventListener('counterflow:wallet', showWallet);
    return () => { window.removeEventListener('keydown', keydown); window.removeEventListener('counterflow:wallet', showWallet); };
  }, []);
  const search = destinations.filter(item => item.label.toLowerCase().includes(query.trim().toLowerCase()));
  const navLink = (item: typeof destinations[number], parent = false) => <a key={item.route} href={item.route} aria-current={section === item.route ? 'page' : parent ? 'location' : undefined} onClick={() => setPanel(null)}><item.icon size={16} strokeWidth={2} aria-hidden="true" />{item.label}</a>;

  return <>
    <NebulaField />
    <a className="skip-link" href="#main-content">Skip to content</a>
    <header className={'topbar ' + (home ? 'marketing-topbar' : 'app-topbar')}>
      <div className="topbar-inner">
        <Wordmark />
        <nav className="desktop-nav" aria-label="Primary">{home ? <><a href="/discover">Discover</a><a href="#security">Security</a><a href="/protocol">Protocol</a><a href="/docs">Docs</a></> : primary.map(item => navLink(item, section === '/creator' && item.route === '/rewards'))}</nav>
        <div className="header-actions">
          {!home && <button aria-busy={!!mockBusy} className="mock-data-toggle" type="button" aria-pressed={simulationEnabled} disabled={mockBusy || nativeBusy} onClick={async () => {
            if (simulationEnabled) { setSimulationEnabled(false); return; }
            setMockBusy(true); setSimulationEnabled(true);
            try { await startLab(); } catch { setSimulationEnabled(false); toast.error('Simulation could not load', { description: 'Reload the page and try again.' }); }
            finally { setMockBusy(false); }
          }}><FlaskConical className="sim-icon" size={14} aria-hidden="true" />{mockBusy ? 'Starting…' : 'Simulation'}<span className="toggle-track" aria-hidden="true" /></button>}
          {home ? <><a className="mobile-docs-link" href="/docs">Docs</a><a className="button button-primary" href="/discover">Open app<ArrowUpRight size={16} aria-hidden="true" /></a></> : <><button className="global-search" type="button" aria-label="Search Counterflow" onClick={() => { setQuery(''); setPanel('search'); }}><Search size={16} /><kbd><Command size={14} />K</kbd></button>
          <button className="button button-wallet" type="button" aria-label={wallet ? 'Wallet ' + shortId(wallet.address) : 'Connect wallet'} onClick={() => setPanel('wallet')}><Wallet size={16} /><span>{wallet ? shortId(wallet.address) : 'Connect wallet'}</span></button></>}
          <button className="icon-button menu-trigger" type="button" aria-label="More pages" onClick={() => setPanel('nav')}><Menu size={20} /></button>
        </div>
      </div>
    </header>
    <main id="main-content" className={home ? 'marketing-main' : 'app-main'} tabIndex={-1}>{children}</main>
    {home ? <footer className="glass-footer"><div className="glass-footer-top"><div><Wordmark /><p>Value flows forward.<br />Verification flows back.</p></div><div className="footer-links"><nav aria-label="Product footer"><span>Product</span><a href="/discover">Discover</a><a href="/launch">Launch a token</a><a href="/vault">Security vault</a><a href="/portfolio">Portfolio</a></nav><nav aria-label="Protocol footer"><span>Resources</span><a href="/docs">Documentation</a><a href="/protocol">Protocol status</a><a href="/explorer">Verification explorer</a><a href="/settings">Settings</a></nav></div></div><div className="glass-wordmark" aria-hidden="true">Counterflow</div><div className="footer-base"><span>Independent authorization on Solana.</span><span>© {new Date().getFullYear()} Counterflow</span></div></footer> : <footer className="app-footer"><span>Counterflow</span><nav aria-label="Resources"><a href="/protocol">Protocol</a><a href="/docs">Docs</a><a href="/settings">Settings</a></nav><span className="footer-network"><img src="/brands/solana.svg" alt="" width="16" height="16" />Solana</span></footer>}
    {!home && <nav className="mobile-nav" aria-label="Mobile primary">{mobile.map(item => navLink(item))}</nav>}
    {panel === 'nav' && <Dialog title="Counterflow workspace" onClose={() => setPanel(null)}><nav className="dialog-nav" aria-label="All destinations">{destinations.map(item => navLink(item))}</nav></Dialog>}
    {panel === 'search' && <Dialog title="Search Counterflow" onClose={() => setPanel(null)}>
      <label className="search-box"><Search size={20} /><input autoFocus placeholder="Pages, market or mint address" aria-label="Search pages and markets" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <nav className="dialog-nav" aria-label="Search results">{search.map(item => navLink(item))}</nav>
      {query.trim() && <button type="button" className="button button-secondary" onClick={() => { navigate('/discover?q=' + encodeURIComponent(query.trim())); setPanel(null); }}>Search market data</button>}
    </Dialog>}
    {panel === 'wallet' && <Dialog title={wallet ? 'Wallet connection' : 'Connect a wallet'} onClose={() => setPanel(null)}>
      <p className="muted">Connect to see your balances. Trading and launches aren’t live yet; when they are, you’ll approve every transaction in your wallet.</p>
      {wallet ? <div className="wallet-row"><div><b>{wallet.name}</b><div><Address value={wallet.address} label="wallet address" /></div></div><button aria-busy={!!walletBusy} className="button button-secondary" type="button" disabled={walletBusy} onClick={async () => { setWalletBusy(true); try { await disconnectWallet(); } finally { setWalletBusy(false); } }}>{walletBusy ? 'Disconnecting…' : 'Disconnect'}</button></div> :
        <>
          {wallets.length ? wallets.map(entry => <button className="wallet-option" key={entry.name} type="button" disabled={walletBusy} onClick={async () => {
            setWalletBusy(true);
            try { await connectWallet(entry); } catch { /* Connection error is shown by the wallet controller. */ } finally { setWalletBusy(false); }
          }}>{entry.icon ? <img className="wallet-icon" src={entry.icon} alt="" width={20} height={20} /> : <Wallet size={20} aria-hidden="true" />}<span>{entry.name}</span><ChevronRight size={16} aria-hidden="true" /></button>) : <Notice>No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, or continue with Turnkey below.</Notice>}
          <button className="wallet-option" type="button" disabled={walletBusy} onClick={() => { setPanel(null); setTurnkeyRequest(value => value + 1); }}><LockKeyhole size={20} aria-hidden="true" /><span>Continue with Turnkey</span><ChevronRight size={16} aria-hidden="true" /></button>
        </>}
      {wallet && <>
        {wallet.accounts.length > 1 && !walletBusy && !nativeBusy && <div className="field"><span>Authorized account</span><Select label="Authorized wallet account" value={wallet.address} options={wallet.accounts.map(account => ({ value: account.address, label: account.label ? account.label + ' · ' + shortId(account.address) : shortId(account.address) }))} onChange={value => {
          try { selectWalletAccount(value); }
          catch (error) { toast.error('Could not select account', { description: error instanceof Error ? error.message : 'Reconnect your wallet and try again.' }); }
        }} /></div>}
        <dl className="quote-details"><div><dt>Local claim signing</dt><dd>{wallet.nativeLocalReady ? 'Supported' : 'Unavailable'}</dd></div><div><dt>Protected v1 signing</dt><dd>{wallet.protectedNativeReady ? 'Supported' : 'Unavailable'}</dd></div><div><dt>Transaction versions</dt><dd>{wallet.supportedTransactionVersions.map(version => version === 'legacy' ? 'Legacy' : 'v' + version).join(', ') || 'None'}</dd></div></dl>
        {!wallet.nativeLocalReady && <Notice>Local claims need a wallet account that supports localnet transaction signing and reports account changes. Connection alone does not enable claims.</Notice>}
        <p className="small muted">Wallet network capabilities do not identify an active network. Each native operation checks the configured local validator before signing.</p>
      </>}
      {walletError && <Notice error>{walletError}</Notice>}
      {simulationEnabled ? <button aria-busy={!!walletBusy} type="button" className="button button-primary" disabled={walletBusy} onClick={async () => {
        setWalletBusy(true);
        try { await startLab(); setPanel(null); navigate('/markets/counterflow'); }
        catch { /* The permission and support message is rendered below. */ }
        finally { setWalletBusy(false); }
      }}><FlaskConical size={16} />{walletBusy ? 'Preparing…' : lab ? 'Open sample wallet' : 'Use sample wallet'}</button> : <a href="/settings" className="text-link" onClick={() => setPanel(null)}>Try the simulation instead</a>}
      {labError && <Notice error>{labError}</Notice>}
    </Dialog>}
    {turnkeyRequest > 0 && <WalletBoundary request={turnkeyRequest}><Suspense fallback={<Dialog title="Connect with Turnkey" onClose={() => setTurnkeyRequest(0)}><Skeleton rows={3} /></Dialog>}><TurnkeyIntegration request={turnkeyRequest} /></Suspense></WalletBoundary>}
  </>;
}
