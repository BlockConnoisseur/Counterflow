import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, Coins, Fingerprint, LockKeyhole, Pause, Play, RefreshCw } from 'lucide-react';
import { AsciiLock, Reveal, Skeleton, Starfield } from './effects.tsx';
import SpotlightCard from './components/SpotlightCard.tsx';
import { BrandMark } from './ui.tsx';
import { indexedAmount, useNativeData, type IndexedMarket } from './native-data.ts';
import logo from '../../../assets/brand/Counterflow_Brand_Kit/brand/logo-selected.webp';

/** One example trade, carried two ways: the wallet signature forward, the post-quantum proof back.
 *  The program settles only when both carry the same terms. */
const intentTerms = [['Buy', '2,000 CF'], ['Pay at most', '12.40 USDC'], ['Deliver to', 'Your vault'], ['Valid for', '90 seconds']] as const;
function SecuritySequence() {
  const [step, setStep] = useState(0);
  const [running, setRunning] = useState(false);
  const root = useRef<HTMLDivElement>(null), started = useRef(false);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting && !started.current) { started.current = true; setRunning(true); } }, { threshold: .55 });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!running) return;
    if (step === 3) { setRunning(false); return; }
    const timeout = setTimeout(() => setStep(value => value + 1), matchMedia('(prefers-reduced-motion: reduce)').matches ? 40 : 1300);
    return () => clearTimeout(timeout);
  }, [step, running]);
  const stages = ['Write the terms', 'Wallet signs', 'Key signs back', 'Program compares'];
  return <SpotlightCard className="security-visual" spotlightColor="var(--pale-mineral)" intensity={.08} proximity={0} borderGlow={.3}>
    <div className="counter-seq" data-step={step} ref={root}>
      <dl className="counter-terms" aria-label="Example trade terms">{intentTerms.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd><span className="counter-tick" aria-hidden="true"><Check size={13} strokeWidth={3} /></span></div>)}</dl>
      <div className="counter-lanes" aria-hidden="true">
        <div className="counter-lane forward"><span className="lane-label">Wallet · Ed25519</span><span className="lane-line" /><span className="lane-packet">64-byte signature</span></div>
        <div className="counter-lane backward"><span className="lane-label">Your key · ML-DSA-44</span><span className="lane-line" /><span className="lane-packet">2,420-byte proof</span></div>
      </div>
      <p className="counter-verdict" aria-live="polite">{step === 3 ? 'Same terms in both. Trade settles.' : step === 2 ? 'Your post-quantum key signs the same terms.' : step === 1 ? 'Your wallet signs the transaction.' : 'The trade, written out.'}</p>
    </div>
    <div className="sequence-track" aria-label="Authorization stages">{stages.map((stage, index) => <button key={stage} type="button" aria-pressed={step === index} className={step >= index ? 'reached' : ''} onClick={() => { setRunning(false); setStep(index); }}><span>{index + 1}</span><small>{stage}</small></button>)}</div>
    <div className="sequence-bottom"><button type="button" className="icon-button" aria-label="Replay authorization illustration" disabled={running} onClick={() => { setStep(0); setRunning(true); }}><RefreshCw size={17} /></button></div>
  </SpotlightCard>;
}

function MarketPreview() {
  const feed = useNativeData<IndexedMarket[]>('/markets?limit=4');
  const rows = Array.isArray(feed.data?.data) ? feed.data.data : [];
  return <div className="market-preview"><div className="preview-toolbar"><span>Counterflow native markets</span><span>{feed.data?.complete ? 'Finalized local activity' : 'Local development'}</span></div><div className="preview-table-head"><span>Token</span><span>Stage</span><span>Funded reserve</span></div>
    {rows.length ? rows.map(row => <a className="preview-market-row" href={'/markets/native-' + row.market} key={row.market}><span className="preview-pair"><span className="market-mark"><Coins size={20} strokeWidth={2} aria-hidden="true" /></span><span><b>{row.symbol || row.baseMint.slice(0, 4) + '…'}</b><small>/ {row.quoteSymbol || 'quote'}</small></span></span><span>{row.phase === 'amm' ? 'Graduated' : row.phase === 'ready' ? 'Final stretch' : 'New pair'}</span><span className="mono">{indexedAmount(row.phase === 'amm' ? row.state.ammQuote : row.state.reserve)}</span></a>) : feed.loading ? <Skeleton rows={3} /> : <div className="empty"><strong>{feed.data?.complete ? 'The next launch starts here.' : 'Native markets are being connected.'}</strong><p>{feed.error || (feed.data?.complete ? 'Finalized launches appear here as tokens enter the curve.' : 'Explore the launchpad, its native curve and the path to graduation.')}</p><a href="/launch" className="text-link">Prepare a token launch</a></div>}
    <a className="preview-more" href="/discover">Open market discovery<ArrowUpRight size={17} aria-hidden="true" /></a>
  </div>;
}

const modes = [
  { name: 'Standard', headline: 'Your wallet. Your familiar workflow.', body: 'Use your Solana wallet for standard authorization. Assets outside protected custody do not gain independent spending protection.', icon: ArrowUpRight, code: 'WALLET → INTENT → EXECUTION', action: 'Connect your wallet', href: '/portfolio' },
  { name: 'Protected', headline: 'A second credential. An exact intent.', body: 'Independent ML-DSA authorization binds the destination, amount and expiry for covered balances in the native vault.', icon: Fingerprint, code: 'WALLET + INDEPENDENT PROOF', action: 'Explore the vault', href: '/vault' },
  { name: 'Session', headline: 'Set the limits before the trade.', body: 'Define an expiry and spending cap for bounded authorization. Session workflows remain a local model with a different protection scope.', icon: LockKeyhole, code: 'SPENDING CAP / EXPIRY / REVOKE', action: 'Read about sessions', href: '/docs?topic=security' },
];

export function Overview() {
  const [paused, setPaused] = useState(false);
  const [mode, setMode] = useState(1);
  const selected = modes[mode];
  return <div className={'space-home' + (paused ? ' motion-paused' : '')}>
    <section className="space-hero">
      <Starfield paused={paused} />
      <div className="home-container hero-composition">
        <div className="space-hero-copy"><h1>Value flows<br />forward.<br /><span>Verification<br />flows back.</span></h1><p>A Solana token launchpad built around independent authorization.</p><div className="hero-actions"><a className="button button-primary" href="/launch">Launch a token<ArrowUpRight size={17} aria-hidden="true" /></a></div></div>
        <div className="orbital-visual" aria-hidden="true"><img className="orbital-logo" src={logo} alt="" width="1254" height="1254" fetchPriority="high" /><div className="orbital-halo" /><div className="halftone-wave" /></div>
      </div>
      <div className="home-container hero-edge"><button className="motion-toggle" type="button" aria-pressed={paused} aria-label={paused ? 'Play motion in the atmosphere' : 'Pause motion in the atmosphere'} onClick={() => setPaused(!paused)}>{paused ? <Play size={14} /> : <Pause size={14} />}<span>{paused ? 'Play motion' : 'Pause motion'}</span></button></div>
    </section>
    <section className="security-section home-container" id="security"><Reveal className="security-layout"><div className="section-copy"><span className="section-symbol"><Fingerprint size={28} aria-hidden="true" /></span><h2>An independent layer of authorization.</h2><p>One key should not be the entire story. Counterflow binds a separate credential to the action you intend to take.</p><p className="secondary-copy">The economic action moves forward. Its independent proof verifies the amount, destination and limits.</p><a className="text-link" href="/docs">Read how authorization works</a></div><SecuritySequence /></Reveal></section>
    <section className="markets-section"><div className="home-container"><Reveal><div className="section-heading"><h2>From the first trade.<br /><span>Through graduation.</span></h2><p>Tokens begin on Counterflow’s bonding curve and graduate to its native AMM. Follow their progress in one place.</p></div><MarketPreview /></Reveal></div></section>
    <section className="modes-section home-container"><Reveal><div className="section-heading"><h2>Choose how you authorize.</h2><p>Understand each mode and the assets it covers.</p></div><div className="mode-tabs" role="tablist" aria-label="Authorization modes">{modes.map((item, index) => <button role="tab" id={'mode-' + index} aria-controls="mode-panel" aria-selected={mode === index} tabIndex={mode === index ? 0 : -1} key={item.name} onClick={() => setMode(index)} onKeyDown={event => { if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); const next = (index + (event.key === 'ArrowRight' ? 1 : 2)) % 3; setMode(next); document.getElementById('mode-' + next)?.focus(); } }}>{item.name}</button>)}</div><div className="mode-stage" id="mode-panel" role="tabpanel" aria-labelledby={'mode-' + mode}><div className="mode-card-echo echo-left" aria-hidden="true" /><SpotlightCard className="mode-card" spotlightColor="var(--pale-mineral)" intensity={.1} proximity={0}><div className="mode-art" key={'art-' + mode}>{mode === 1 ? <AsciiLock /> : <selected.icon size={100} strokeWidth={2} aria-hidden="true" />}</div><div className="mode-card-copy" key={mode}><h3>{selected.headline}</h3><p>{selected.body}</p><a className="button button-glass" href={selected.href}>{selected.action}<ArrowUpRight size={16} aria-hidden="true" /></a></div></SpotlightCard><div className="mode-card-echo echo-right" aria-hidden="true" /></div><div className="carousel-controls"><button type="button" className="icon-button" aria-label="Previous authorization mode" onClick={() => setMode((mode + 2) % 3)}><ChevronLeft size={19} /></button><span>{mode + 1} / 3</span><button type="button" className="icon-button" aria-label="Next authorization mode" onClick={() => setMode((mode + 1) % 3)}><ChevronRight size={19} /></button></div></Reveal></section>
    <section className="launch-section home-container"><Reveal className="launch-story"><div className="launch-art" aria-hidden="true"><div className="launch-art-orbit" /><BrandMark className="launch-art-mark" size={240} /><span className="launch-art-label">Counterflow Launch</span></div><div className="section-copy"><h2>Your token.<br />A considered launch.</h2><p>Give it an identity. Review its supply, fees and authorities before you sign.</p><a className="button button-primary" href="/launch">Create a token<ArrowUpRight size={17} aria-hidden="true" /></a><p className="small secondary-copy">Native launch execution requires a configured local validator. Mainnet publication is disabled.</p></div></Reveal></section>
    <section className="questions home-container"><Reveal><h2>Know what you’re authorizing.</h2><div className="faq-list"><details><summary>What does Counterflow protect?</summary><p>The native vault enforces independent authorization for covered spending operations. It does not protect unrelated assets, market value or a compromised device. The current implementation is tested locally; production deployment and independent review remain requirements.</p></details><details><summary>Does verification create another trade?</summary><p>No. The counterflow is authorization for the same economic action. It does not create a second buy, sell or volume event.</p></details><details><summary>Can I launch or trade with real funds?</summary><p>Native launch, trade and claim flows run on a verified test network (a local validator or Solana devnet) with tokens that have no value. Mainnet execution is disabled. External markets are read-only, and the optional simulation never uses real funds.</p></details></div></Reveal></section>
  </div>;
}
