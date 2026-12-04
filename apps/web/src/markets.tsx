import { lazy, useEffect, useMemo, useState } from 'react';
import { PriceChart } from './price-chart.tsx';
export { PriceChart } from './price-chart.tsx';
import { Coins, Database, LockKeyhole, RefreshCw, Search, Star } from 'lucide-react';
import { toast } from 'sonner';
import { displayPriceImpact, displaySpotPrice, formatAmount, GRADUATION_RESERVE, initialCurve, minimumOutput, parseAmount, progress, swap, type Quote } from '../../../packages/protocol/curve.ts';
import { type Intent, type Mode, type Receipt } from '../../../packages/protocol/lab.ts';
import { displayMoney, displayPrice, getCandles, getMarket, listMarkets, modeledCandles, shortId, type Candle, type Market } from './data.ts';
import { useApp } from './state.tsx';
import { Address, BrandMark, Dialog, Empty, Notice, PageHeader, Tag } from './ui.tsx';
import { Select, Skeleton } from './effects.tsx';
const NativeTerminal = lazy(() => import('./native-markets.tsx').then(module => ({ default: module.NativeTerminal })));

function MarketTable({ rows }: { rows: Market[] }) {
  const { favorites, toggleFavorite } = useApp();
  return <div className="table-frame"><table>
    <caption className="sr-only">Meteora DLMM markets. Indexer data, read only.</caption>
    <thead><tr><th scope="col">Pool</th><th scope="col">Price in quote</th><th scope="col">TVL</th><th scope="col">24h volume</th><th scope="col"><span className="sr-only">Watchlist</span></th></tr></thead>
    <tbody>{rows.map(row => <tr className="external-token-row" key={row.address}>
      <th scope="row"><div className="market-cell"><a href={'/markets/' + row.address} className="market-mark" aria-label={'Open ' + row.token_x.symbol + ' / ' + row.token_y.symbol}><Coins size={20} aria-hidden="true" /></a><span><a className="external-row-link" href={'/markets/' + row.address}><b>{row.token_x.symbol} / {row.token_y.symbol}</b></a><small><Address value={row.address} label={row.token_x.symbol + ' pool address'} /></small></span></div></th>
      <td className="mono">{displayPrice(row.current_price)}</td><td className="mono">{displayMoney(row.tvl)}</td><td className="mono">{displayMoney(row.volume?.['24h'])}</td>
      <td><button type="button" className={'icon-button star ' + (favorites.includes(row.address) ? 'selected' : '')} aria-label={'Watch ' + row.token_x.symbol + '/' + row.token_y.symbol + ' pool ' + shortId(row.address)} aria-pressed={favorites.includes(row.address)} onClick={() => toggleFavorite(row.address)}><Star size={17} /></button></td>
    </tr>)}</tbody>
  </table></div>;
}

export function Discover({ search }: { directory?: boolean; search?: string }) {
  const { favorites } = useApp();
  const [filter, setFilter] = useState(new URLSearchParams(search).get('q') ?? ''), [watched, setWatched] = useState(false), [sort, setSort] = useState('volume');
  const [rows, setRows] = useState<Market[]>([]), [error, setError] = useState(''), [loading, setLoading] = useState(true), [revision, refresh] = useState(0);
  useEffect(() => {
    const abort = new AbortController(); setLoading(true); setError('');
    void listMarkets(abort.signal).then(setRows).catch(issue => { if (!abort.signal.aborted) setError(issue instanceof Error ? issue.message : 'Markets could not load. Retry shortly.'); }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [revision]);
  const visible = rows.filter(row => (!watched || favorites.includes(row.address)) && `${row.token_x.symbol} ${row.token_y.symbol} ${row.address} ${row.token_x.address}`.toLowerCase().includes(filter.toLowerCase())).sort((a,b) => sort === 'volume' ? Number(b.volume?.['24h'] ?? 0) - Number(a.volume?.['24h'] ?? 0) : Number(b.tvl) - Number(a.tvl));
  return <div className="page-wrap discover-page"><PageHeader title="Discover" description="Explore Meteora DLMM pools." actions={<a href="/launch" className="button button-primary">Launch a token</a>} /><nav className="tabs" aria-label="Market feeds"><a href="/discover">Native markets</a><button type="button" aria-pressed={!watched} onClick={() => setWatched(false)}>Meteora DLMM</button><button type="button" aria-pressed={watched} onClick={() => setWatched(true)}>Watchlist</button></nav><div className="toolbar"><label className="search-box"><Search size={17} /><input type="search" aria-label="Search Meteora pools" placeholder="Symbol, mint or pool…" value={filter} onChange={event => setFilter(event.target.value)} /></label><div className="feed-sort"><Select label="Sort Meteora pools" value={sort} onChange={setSort} options={[{value:'volume',label:'24h volume'},{value:'tvl',label:'Liquidity'}]} /></div><button type="button" className="icon-button" aria-label="Refresh Meteora pools" disabled={loading} onClick={() => refresh(value => value + 1)}><RefreshCw size={16} /></button></div><p className="small muted">External pool data · trading integration not active</p>{error && <Notice error>{error}</Notice>}<section className="panel">{loading ? <Skeleton rows={6} /> : visible.length ? <MarketTable rows={visible} /> : <Empty title="No matching pools">Search another symbol or add a pool to your watchlist.</Empty>}</section></div>;
}

export function ActivityTable({ receipts, compact = false }: { receipts: Receipt[]; compact?: boolean }) {
  const { simulationEnabled } = useApp();
  if (!simulationEnabled) return <Empty title="Activity is not available yet">A verified native indexer is needed to display settled activity. <a className="text-link" href="/protocol">Review protocol status</a></Empty>;
  if (!receipts.length) return <Empty title="No sample transactions yet">{compact ? 'Preview and execute an order to see a receipt.' : 'Run a local action in Markets or Vault to generate evidence.'}</Empty>;
  return <div className="table-frame"><table>
    <caption className="sr-only">Local simulation transaction receipts</caption>
    <thead><tr><th scope="col">Action</th><th scope="col">Amount in</th><th scope="col">Authorization</th><th scope="col">Receipt</th></tr></thead>
    <tbody>{receipts.map(receipt => <tr key={receipt.id}><th scope="row" className="capitalize">{receipt.action}</th><td className="mono">{formatAmount(receipt.input, 4)}</td><td><Tag tone={receipt.mode === 'Protected' ? 'good' : 'neutral'}>{receipt.mode}</Tag></td><td><a className="text-link mono" href={'/explorer?id=' + encodeURIComponent(receipt.id)}>{receipt.id}</a></td></tr>)}</tbody>
  </table></div>;
}

function TradeTicket() {
  const app = useApp();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [mode, setMode] = useState<Mode>('Standard');
  const [amount, setAmount] = useState('');
  const [slippage, setSlippage] = useState('0.5');
  const [intent, setIntent] = useState<Intent>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false);
  const curve = app.snapshot?.curve ?? initialCurve();
  const selected = mode === 'Standard' ? app.snapshot?.standard : app.snapshot?.protected;
  const inputAsset = side === 'buy' ? 'USDC' : 'CFLOW';
  const outputAsset = side === 'buy' ? 'CFLOW' : 'USDC';
  const feeAsset = curve.phase === 'amm' ? inputAsset : 'USDC';
  const draft = useMemo((): { quote?: Quote; floor?: bigint; issue?: string } => {
    if (!amount) return {};
    try {
      const quote = swap(curve, side, parseAmount(amount));
      return { quote, floor: minimumOutput(quote.output, Math.round(Number(slippage) * 100)) };
    } catch (error) { return { issue: (error as Error).message }; }
  }, [amount, curve, side, slippage]);

  async function review() {
    if (busy) return;
    setError(''); setReceipt(undefined); setBusy(true);
    try {
      if (mode === 'Protected' && !app.snapshot?.enrolled) throw new Error('Enroll an independent credential in the Vault to use Protected mode.');
      if (mode === 'Session' && (!app.snapshot?.session || app.snapshot.session.expires < Date.now())) throw new Error('Start a bounded session in the Vault.');
      const active = await app.startLab();
      const plan = active.preview(side, parseAmount(amount), mode, Math.round(Number(slippage) * 100));
      setIntent(plan);
    } catch (error) { setError((error as Error).message); toast.error('Could not prepare sample order', { description: (error as Error).message }); }
    finally { setBusy(false); }
  }

  async function submit(plan: Intent) {
    if (busy) return;
    setBusy(true); setError('');
    try { setReceipt(await app.execute(plan)); setIntent(undefined); }
    catch (error) { setError((error as Error).message); setIntent(undefined); }
    finally { setBusy(false); }
  }

  const modeNote = { Standard: 'Sample wallet authorization', Protected: 'Wallet + independent ML-DSA proof', Session: 'Bounded buy policy · sample vault' };

  return <aside className="panel trade-ticket" id="trade-ticket" aria-label="Trading ticket">
    <div className="region-head"><div><h2>Trade</h2><p>Counterflow native model</p></div><Tag tone="warm">Simulation</Tag></div>
    <div className="segment" aria-label="Trade side">{(['buy', 'sell'] as const).map(item => <button key={item} type="button" aria-pressed={side === item} className={side === item ? 'pressed capitalize' : 'capitalize'} onClick={() => { setSide(item); setAmount(''); setError(''); }}>{item}</button>)}</div>
    <div className="ticket-order-type">Market order <span>Local simulation</span></div>
    <form onSubmit={event => { event.preventDefault(); void review(); }}>
      <div className="label-row"><label htmlFor="trade-amount">Amount</label><small>Available {selected ? formatAmount(side === 'buy' ? selected.quote : selected.base, 4) : side === 'buy' && mode === 'Standard' ? '25,000 sample' : '0'}</small></div>
      <div className="amount-control"><input id="trade-amount" inputMode="decimal" placeholder="0.00" value={amount} onChange={event => { setAmount(event.target.value); setError(''); }} /><span>{inputAsset}</span></div>
      <div className="preset-row">{(side === 'buy' ? ['10', '50', '100', '250'] : ['10000', '25000', '50000', '100000']).map(value => <button type="button" key={value} aria-pressed={amount === value} onClick={() => setAmount(value)}>{Number(value).toLocaleString()}</button>)}</div>
      {draft.issue && <Notice error>{draft.issue}</Notice>}
      <button type="submit" className="button button-primary ticket-submit" disabled={!draft.quote || busy}>{busy ? 'Preparing order…' : 'Review ' + side}</button>
      <dl className="quote-details">
        <div><dt>Estimated output</dt><dd>{draft.quote ? formatAmount(draft.quote.output) + ' ' + outputAsset : '—'}</dd></div>
        <div><dt>Minimum output</dt><dd>{draft.floor !== undefined ? formatAmount(draft.floor) + ' ' + outputAsset : '—'}</dd></div>
        <div><dt>Price impact</dt><dd>{draft.quote ? displayPriceImpact(curve, side, draft.quote) : '—'}</dd></div>
        <div><dt>Trading fee</dt><dd>{draft.quote ? formatAmount(draft.quote.fee) + ' ' + feeAsset : '—'}</dd></div>
        {draft.quote && <><div><dt>Creator allocation · 0.3%</dt><dd>{formatAmount(draft.quote.feeAllocation.creator)} {feeAsset}</dd></div><div><dt>Holder allocation · 0.6%</dt><dd>{formatAmount(draft.quote.feeAllocation.holders)} {feeAsset}</dd></div><div><dt>Protocol allocation · 0.6%</dt><dd>{formatAmount(draft.quote.feeAllocation.protocol)} {feeAsset}</dd></div></>}
        <div><dt>Network / priority fee</dt><dd>None in simulation</dd></div>
        {draft.quote && draft.quote.unspent > 0n && <div><dt>Unspent input</dt><dd>{formatAmount(draft.quote.unspent)} {inputAsset}</dd></div>}
      </dl>
      <p className="small muted">1.5% model fee. Allocations are accounting only; no rewards are claimable or paid.</p>
      <button type="button" className="settings-toggle" aria-expanded={settings} onClick={() => setSettings(value => !value)}>Slippage limit <span>{slippage}%</span></button>
      {settings && <label className="field">Slippage (%)<input inputMode="decimal" autoComplete="off" value={slippage} onChange={event => setSlippage(event.target.value)} aria-describedby="slippage-help" /><small id="slippage-help">Enter a value from 0 to 5%.</small></label>}
      <div className="field mode-label"><span>Authorization mode</span><Select label="Authorization mode" value={mode} onChange={value => { setMode(value as Mode); setError(''); }} options={['Standard', 'Protected', 'Session'].map(value => ({ value, label: value }))} /></div>
      <p className="mode-note"><LockKeyhole size={14} />{modeNote[mode]}</p>
      {mode !== 'Standard' && <a className="text-link small" href="/vault">Manage sample credentials and limits</a>}
      {error && <Notice error>{error}</Notice>}

    </form>
    {curve.phase === 'ready' && <button className="button button-secondary ticket-submit" type="button" disabled={busy} onClick={async () => {
      setBusy(true); setError('');
      try { const active = await app.startLab(); setIntent(active.preview('graduate', 0n, 'Standard')); }
      catch (error) { setError((error as Error).message); } finally { setBusy(false); }
    }}>Review graduation</button>}
    {receipt && <Notice>Sample {receipt.action} completed. <a href={'/explorer?id=' + receipt.id} className="text-link">View receipt</a></Notice>}
    {intent && <Dialog title={intent.action === 'graduate' ? 'Review native graduation' : 'Review sample ' + intent.action} onClose={() => { if (!busy) setIntent(undefined); }}>
      <p className="muted">This action runs on a local model with sample balances.</p>
      <dl className="quote-details">
        <div><dt>Authorization</dt><dd>{intent.mode}</dd></div>
        {intent.action !== 'graduate' ? <><div><dt>Input limit</dt><dd>{formatAmount(intent.amount)} {inputAsset}</dd></div><div><dt>Minimum output</dt><dd>{formatAmount(intent.minOutput)} {outputAsset}</dd></div><div><dt>Maximum fee</dt><dd>{formatAmount(intent.maxFee)} {feeAsset}</dd></div></> : <div><dt>Real quote reserves in model</dt><dd>{formatAmount(curve.reserve)} USDC</dd></div>}
        <div><dt>Destination</dt><dd>{intent.destination}</dd></div>
      </dl>
      <button className="button button-primary" type="button" disabled={busy} onClick={() => void submit(intent)}>{busy ? 'Verifying…' : 'Execute in simulation'}</button>
    </Dialog>}
  </aside>;
}

function TerminalActivity({ native, receipts, id }: { native: boolean; receipts: Receipt[]; id: string }) {
  const { simulationEnabled } = useApp();
  if (native && simulationEnabled && receipts.length) return <ActivityTable receipts={receipts} compact />;
  return <div className="table-frame"><table>
    <caption className="sr-only">{native && simulationEnabled ? 'Local simulation activity' : 'Market activity availability'}</caption>
    <thead><tr><th scope="col">Action</th><th scope="col">Amount in</th><th scope="col">Authorization</th><th scope="col">Receipt</th></tr></thead>
    <tbody><tr><td colSpan={4} className="activity-unavailable"><Empty title={native ? simulationEnabled ? 'No sample transactions yet' : 'Native activity is not indexed' : 'Individual swaps are not indexed'}>{native ? simulationEnabled ? 'A local order produces a labeled simulation receipt.' : <a className="text-link" href="/protocol">Review protocol status</a> : <a className="text-link" href={'https://explorer.solana.com/address/' + id} target="_blank" rel="noopener noreferrer">View pool account</a>}</Empty></td></tr></tbody>
  </table></div>;
}

function UnavailableTradeTicket({ native, base, quote }: { native: boolean; base: string; quote: string }) {
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  return <aside className="panel trade-ticket" id="trade-ticket" aria-label="Trading ticket">
    <div className="region-head"><div><h2>Trade</h2><p>{native ? 'Counterflow native market' : 'External Meteora pool'}</p></div><Tag>{native ? 'Unavailable' : 'Read only'}</Tag></div>
    <div className="segment" aria-label="Trade side">{(['buy', 'sell'] as const).map(item => <button type="button" key={item} className={side === item ? 'pressed capitalize' : 'capitalize'} aria-pressed={side === item} onClick={() => setSide(item)}>{item}</button>)}</div>
    <div className="ticket-order-type">Market order <span>Execution unavailable</span></div>
    <div className="label-row"><label htmlFor="unavailable-amount">Amount</label><small>Balance unavailable</small></div>
    <div className="amount-control"><input id="unavailable-amount" inputMode="decimal" placeholder="0.00" disabled /><span>{side === 'buy' ? quote : base}</span></div>
    <dl className="quote-details"><div><dt>Estimated output</dt><dd>—</dd></div><div><dt>Price impact</dt><dd>—</dd></div><div><dt>Trading access</dt><dd>{native ? 'Not connected' : 'Read only'}</dd></div></dl>
    <button type="button" className="button button-primary ticket-submit" disabled>{side === 'buy' ? 'Buy' : 'Sell'} unavailable</button>
    <p className="ticket-availability">{native ? 'A deployed market, verified wallet execution and settlement indexing are required before trading becomes available.' : 'This external feed is separate from Counterflow’s native AMM. No verified execution route is available for this pool.'}</p>
    <div className="ticket-links"><a className="text-link" href="/protocol">View protocol status</a>{native && <a className="text-link" href="/settings">Enable local simulation</a>}</div>
  </aside>;
}

export function Terminal({ id }: { id: string }) {
  return id.startsWith('native-') ? <NativeTerminal id={id.slice(7)} /> : <ExternalOrSampleTerminal id={id} />;
}
function ExternalOrSampleTerminal({ id }: { id: string }) {
  const sample = id === 'counterflow';
  const { snapshot, favorites, toggleFavorite, simulationEnabled } = useApp();
  const [range, setRange] = useState('1h');
  const [market, setMarket] = useState<Market>();
  const [live, setLive] = useState<Candle[]>([]);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [tab, setTab] = useState('Activity');
  const [loading, setLoading] = useState(!sample);
  const [receivedAt, setReceivedAt] = useState<number>();
  const curves = snapshot?.curve ?? initialCurve();
  const model = useMemo(() => simulationEnabled ? modeledCandles(range) : [], [range, simulationEnabled]);

  useEffect(() => {
    if (sample) return;
    const controller = new AbortController();
    setError('');
    setLoading(true);
    setLive([]);
    const results = [getMarket(id, controller.signal), getCandles(id, range, controller.signal)] as const;
    void Promise.allSettled(results).then(([pool, candles]) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      setReceivedAt(Date.now());
      if (pool.status === 'fulfilled') setMarket(pool.value);
      else setError('The pool could not be loaded. Verify the pool address or retry.');
      if (candles.status === 'fulfilled') setLive(candles.value);
      else setError(message => message || 'The candle feed is unavailable.');
    });
    return () => controller.abort();
  }, [id, range, retry, sample]);

  const modelEnabled = sample && simulationEnabled;
  const title = sample ? 'Counterflow / USDC' : market ? market.token_x.symbol + ' / ' + market.token_y.symbol : 'Market detail';
  return <div className="page-wrap terminal">
    <div className="market-breadcrumb"><a href="/markets">Markets</a><span>/</span><span>{sample ? 'Counterflow simulation' : 'Meteora DLMM'}</span></div>
    <header className="panel terminal-overview">
      <div className="terminal-identity">{sample ? <BrandMark className="market-mark native" size={44} /> : <span className="market-mark"><Coins size={23} aria-hidden="true" /></span>}<div><h1>{title}</h1><div className="terminal-identity-meta">{sample ? <span>{modelEnabled ? 'Native curve → AMM · Simulation' : 'Native curve → AMM · Not connected'}</span> : <><span>Meteora DLMM</span><Address value={id} label="pool address" /></>}</div></div><button className={'icon-button star ' + (favorites.includes(id) ? 'selected' : '')} type="button" aria-label={'Watch ' + title} aria-pressed={favorites.includes(id)} onClick={() => toggleFavorite(id)}><Star size={18} /></button></div>
      <div className="metric-strip terminal-metrics">
        <div><span>Price in quote</span><strong>{sample ? modelEnabled ? displayPrice(displaySpotPrice(curves)) + ' USDC' : '—' : displayPrice(market?.current_price)}</strong></div>
        <div><span>{sample ? 'Funded reserve' : 'Indexed TVL'}</span><strong>{sample ? modelEnabled ? formatAmount(curves.phase === 'amm' ? curves.ammQuote : curves.reserve, 4) + ' USDC' : '—' : displayMoney(market?.tvl)}</strong></div>
        <div><span>{sample ? 'Reserve progress' : '24h volume'}</span><strong>{sample ? modelEnabled ? progress(curves).toFixed(2) + '%' : '—' : displayMoney(market?.volume?.['24h'])}</strong></div>
        <div><span>{sample ? 'Market state' : 'Trading access'}</span><strong>{sample ? modelEnabled ? ({ curve: 'Bonding curve', ready: 'Ready to graduate', amm: 'AMM active' })[curves.phase] : 'Not connected' : 'Read only'}</strong></div>
      </div>
    </header>
    {error && <Notice error>{error} <button className="text-link" type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></Notice>}
    <div className="terminal-source"><span><Database size={14} aria-hidden="true" />{sample ? modelEnabled ? 'Local model · No live settlement' : 'Native deployment and indexing are not connected' : 'Meteora index · Not settlement evidence' + (receivedAt ? ' · ' + new Date(receivedAt).toLocaleTimeString() : '')}</span><a href="#trade-ticket" className="text-link jump-trade">Trade ticket</a></div>
    <div className="terminal-grid">
      <div className="terminal-main">
        {loading ? <section className="panel chart-panel"><Skeleton rows={5} /></section> : <PriceChart quote={sample ? "USDC" : market?.token_y?.symbol ?? "quote"} supply={sample ? 1e9 : undefined} intervals={sample ? undefined : ["5m", "15m", "1h", "1d"]} sample={sample} unavailable={sample && !simulationEnabled} data={sample ? model : live} range={range} onRange={setRange} />}
        <section className="panel terminal-details">
          <nav className="tabs" aria-label="Market details">{['Activity', 'Market details', 'Holders', 'Security'].map(item => <button type="button" key={item} className={tab === item ? 'active' : ''} aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}</nav>
          {tab === 'Activity' ? <TerminalActivity native={sample} id={id} receipts={snapshot?.history.filter(item => ['buy', 'sell', 'graduate'].includes(item.action)) ?? []} /> :
            tab === 'Market details' ? <dl className="quote-details padded"><div><dt>Market mechanism</dt><dd>{sample ? 'Native curve → AMM' : 'DLMM bins'}</dd></div><div><dt>{sample ? 'Target funded reserves' : 'Pool account'}</dt><dd>{sample ? formatAmount(GRADUATION_RESERVE) + ' USDC' : <Address value={id} label="pool address" />}</dd></div><div><dt>Settlement</dt><dd>{sample ? modelEnabled ? 'Local only' : 'Unavailable' : 'Solana mainnet (read only)'}</dd></div></dl> :
            tab === 'Holders' ? <dl className="quote-details padded"><div><dt>Base mint holder count</dt><dd>{!sample && market?.token_x.holders !== undefined ? market.token_x.holders.toLocaleString() : 'Unavailable'}</dd></div><div><dt>Source</dt><dd>{sample ? 'No issued mint' : 'Meteora index'}</dd></div></dl> :
            <div className="padded"><h3>{sample ? 'Native authorization policy' : 'External market'}</h3><p className="muted">{sample ? modelEnabled ? 'Protected and Session modes cover the sample vault. The same policy identifier is carried into the model AMM.' : 'Native enforcement is not connected in this browser. No protection or successful execution is implied.' : 'Counterflow has no verified protected route for this pool.'}</p><a className="text-link" href="/vault">Review Vault policy</a></div>}
        </section>
      </div>
      {modelEnabled ? <TradeTicket /> : <UnavailableTradeTicket native={sample} base={sample ? 'CFLOW' : market?.token_x.symbol ?? 'Token'} quote={sample ? 'USDC' : market?.token_y.symbol ?? 'Quote'} />}
    </div>
  </div>;
}
