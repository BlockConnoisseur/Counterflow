import { lazy, useEffect, useMemo, useState } from 'react';
import { PriceChart } from './price-chart.tsx';
export { PriceChart } from './price-chart.tsx';
import { Coins, LockKeyhole, RefreshCw, Search, Star } from 'lucide-react';
import { toast } from 'sonner';
import { displayPriceImpact, displaySpotPrice, formatAmount, GRADUATION_RESERVE, initialCurve, minimumOutput, parseAmount, progress, swap, type Quote } from '../../../packages/protocol/curve.ts';
import { type Intent, type Mode, type Receipt } from '../../../packages/protocol/lab.ts';
import { displayMoney, displayPrice, getCandles, getMarket, listMarkets, modeledCandles, shortId, type Candle, type Market } from './data.ts';
import { useApp } from './state.tsx';
import { Address, BrandMark, Dialog, Empty, Notice, PageHeader, Tag, TokenMark } from './ui.tsx';
import { Select, Skeleton } from './effects.tsx';
import { TerminalFrame, TICKET_SIDE_EVENT, useTerminalTab } from './terminal-frame.tsx';

/** Follows the mobile quick-trade bar. */
function useTicketSide(set: (side: 'buy' | 'sell') => void) {
  useEffect(() => { const on = (event: Event) => { const side = (event as CustomEvent).detail; if (side === 'buy' || side === 'sell') set(side); }; window.addEventListener(TICKET_SIDE_EVENT, on); return () => window.removeEventListener(TICKET_SIDE_EVENT, on); }, [set]);
}
const TERMINAL_TABS = ['Activity', 'Holders', 'Security'];
const NativeTerminal = lazy(() => import('./native-markets.tsx').then(module => ({ default: module.NativeTerminal })));

function MarketTable({ rows }: { rows: Market[] }) {
  const { favorites, toggleFavorite } = useApp();
  return <div className="table-frame"><table>
    <caption className="sr-only">Meteora DLMM markets. Indexer data, read only.</caption>
    <thead><tr><th scope="col">Pool</th><th scope="col">Price in quote</th><th scope="col">TVL</th><th scope="col">24h volume</th><th scope="col"><span className="sr-only">Watchlist</span></th></tr></thead>
    <tbody>{rows.map(row => <tr className="external-token-row" key={row.address}>
      <th scope="row"><div className="market-cell"><a href={'/markets/' + row.address} className="market-mark" aria-label={'Open ' + row.token_x.symbol + ' / ' + row.token_y.symbol}><TokenMark symbol={row.token_x.symbol} mint={row.token_x.address} /></a><span><a className="external-row-link" href={'/markets/' + row.address}><b>{row.token_x.symbol} / {row.token_y.symbol}</b></a><small><Address value={row.address} label={row.token_x.symbol + ' pool address'} /></small></span></div></th>
      <td className="mono">{displayPrice(row.current_price)}</td><td className="mono">{displayMoney(row.tvl)}</td><td className="mono">{displayMoney(row.volume?.['24h'])}</td>
      <td><button type="button" className={'icon-button star ' + (favorites.includes(row.address) ? 'selected' : '')} aria-label={'Watch ' + row.token_x.symbol + '/' + row.token_y.symbol + ' pool ' + shortId(row.address)} aria-pressed={favorites.includes(row.address)} onClick={() => toggleFavorite(row.address)}><Star size={16} /></button></td>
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
  return <div className="page-wrap discover-page"><PageHeader title="Discover" description="Explore Meteora DLMM pools." actions={<a href="/launch" className="button button-primary">Launch a token</a>} /><nav className="tabs" aria-label="Market feeds"><a href="/discover">Native markets</a><button type="button" aria-pressed={!watched} onClick={() => setWatched(false)}>Meteora DLMM</button><button type="button" aria-pressed={watched} onClick={() => setWatched(true)}>Watchlist</button></nav><div className="toolbar"><label className="search-box"><Search size={16} /><input type="search" aria-label="Search Meteora pools" placeholder="Symbol, mint or pool…" value={filter} onChange={event => setFilter(event.target.value)} /></label><div className="feed-sort"><Select label="Sort Meteora pools" value={sort} onChange={setSort} options={[{value:'volume',label:'24h volume'},{value:'tvl',label:'Liquidity'}]} /></div><button type="button" className="icon-button" aria-label="Refresh Meteora pools" disabled={loading} onClick={() => refresh(value => value + 1)}><RefreshCw size={16} /></button></div><p className="small muted">External pool data · trading integration not active</p>{error && <Notice error>{error}</Notice>}<section className="panel">{loading ? <Skeleton rows={6} /> : visible.length ? <MarketTable rows={visible} /> : <Empty title="No matching pools">Search another symbol or add a pool to your watchlist.</Empty>}</section></div>;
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

/** Base-unit amount as an input string (no grouping), e.g. 1234.5 */
function plainAmount(value: bigint): string {
  const whole = value / 1_000_000n, fraction = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return whole.toString() + (fraction ? '.' + fraction : '');
}

function TradeTicket() {
  const app = useApp();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  useTicketSide(setSide);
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
    <div className="segment side-toggle" data-side={side} aria-label="Trade side">{(['buy', 'sell'] as const).map(item => <button key={item} type="button" aria-pressed={side === item} className={side === item ? 'pressed capitalize' : 'capitalize'} onClick={() => { setSide(item); setAmount(''); setError(''); }}>{item}</button>)}</div>
    <div className="ticket-order-type"><span className="ticket-tab" aria-current="true">Market</span><Tag tone="warm">Simulation</Tag></div>
    <form onSubmit={event => { event.preventDefault(); void review(); }}>
      <div className="amount-box"><div className="label-row"><label htmlFor="trade-amount">{side === 'buy' ? 'Buy amount' : 'Sell amount'}</label><small>Available {selected ? formatAmount(side === 'buy' ? selected.quote : selected.base, 4) : side === 'buy' && mode === 'Standard' ? '25,000 sample' : '0'}</small></div>
      <div className="amount-control"><input id="trade-amount" name="amount" autoComplete="off" inputMode="decimal" placeholder="0.00" value={amount} onChange={event => { setAmount(event.target.value); setError(''); }} /><span>{inputAsset}</span></div></div>
      <div className="preset-row">{side === 'buy'
        ? ['10', '50', '100', '250'].map(value => <button type="button" key={value} aria-pressed={amount === value} onClick={() => { setAmount(value); setError(''); }}>{Number(value).toLocaleString()}</button>)
        : [25n, 50n, 75n, 100n].map(pct => { const held = selected?.base ?? 0n, value = plainAmount(held * pct / 100n); return <button type="button" key={String(pct)} disabled={held === 0n} aria-pressed={held > 0n && amount === value} onClick={() => { setAmount(value); setError(''); }}>{pct === 100n ? 'Max' : String(pct) + '%'}</button>; })}</div>
      {draft.issue && <Notice error>{draft.issue}</Notice>}
      <button aria-busy={!!busy} type="submit" className="button button-primary ticket-submit" data-side={side} disabled={!draft.quote || busy}>{busy ? 'Preparing order…' : 'Review ' + side}</button>
      <dl className="quote-details">
        <div><dt>Estimated output</dt><dd>{draft.quote ? formatAmount(draft.quote.output, 2) + ' ' + outputAsset : '—'}</dd></div>
        <div><dt>Minimum output</dt><dd>{draft.floor !== undefined ? formatAmount(draft.floor, 2) + ' ' + outputAsset : '—'}</dd></div>
        <div><dt>Price impact</dt><dd>{draft.quote ? displayPriceImpact(curve, side, draft.quote) : '—'}</dd></div>
        <div><dt>Trading fee</dt><dd>{draft.quote ? formatAmount(draft.quote.fee) + ' ' + feeAsset : '—'}</dd></div>
        {draft.quote && <><div><dt>Creator share 0.3%</dt><dd>{formatAmount(draft.quote.feeAllocation.creator)} {feeAsset}</dd></div><div><dt>Holder share 0.6%</dt><dd>{formatAmount(draft.quote.feeAllocation.holders)} {feeAsset}</dd></div><div><dt>Protocol share 0.6%</dt><dd>{formatAmount(draft.quote.feeAllocation.protocol)} {feeAsset}</dd></div></>}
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
      <button aria-busy={!!busy} className="button button-primary" type="button" disabled={busy} onClick={() => void submit(intent)}>{busy ? 'Verifying…' : 'Execute in simulation'}</button>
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
  useTicketSide(setSide);
  return <aside className="panel trade-ticket" id="trade-ticket" aria-label="Trading ticket">
    <div className="segment side-toggle" data-side={side} aria-label="Trade side">{(['buy', 'sell'] as const).map(item => <button type="button" key={item} className={side === item ? 'pressed capitalize' : 'capitalize'} aria-pressed={side === item} onClick={() => setSide(item)}>{item}</button>)}</div>
    <div className="ticket-order-type"><span className="ticket-tab" aria-current="true">Market</span><Tag>{native ? 'Unavailable' : 'Read only'}</Tag></div>
    <div className="amount-box"><div className="label-row"><label htmlFor="unavailable-amount">{side === 'buy' ? 'Buy amount' : 'Sell amount'}</label><small>Balance unavailable</small></div>
    <div className="amount-control"><input id="unavailable-amount" inputMode="decimal" placeholder="0.00" disabled /><span>{side === 'buy' ? quote : base}</span></div></div>
    <dl className="quote-details"><div><dt>Estimated output</dt><dd>—</dd></div><div><dt>Price impact</dt><dd>—</dd></div><div><dt>Trading access</dt><dd>{native ? 'Not connected' : 'Read only'}</dd></div></dl>
    <button type="button" className="button button-primary ticket-submit" data-side={side} disabled>{side === 'buy' ? 'Buy' : 'Sell'} unavailable</button>
    <p className="ticket-availability">{native ? 'A deployed market, verified wallet execution and settlement indexing are required before trading becomes available.' : 'This external feed is separate from Counterflow’s native AMM. No verified execution route is available for this pool.'}</p>
    <div className="ticket-links"><a className="text-link" href="/protocol">View protocol status</a>{native && <a className="text-link" href="/settings">Enable local simulation</a>}</div>
  </aside>;
}

export function Terminal({ id }: { id: string }) {
  return id.startsWith('native-') ? <NativeTerminal id={id.slice(7)} /> : <ExternalOrSampleTerminal id={id} />;
}
function ExternalOrSampleTerminal({ id }: { id: string }) {
  const sample = id === 'counterflow';
  const { snapshot, favorites, toggleFavorite, simulationEnabled, setSimulationEnabled } = useApp();
  const [range, setRange] = useState('1h');
  const [market, setMarket] = useState<Market>();
  const [live, setLive] = useState<Candle[]>([]);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [tab, setTab] = useTerminalTab(TERMINAL_TABS);
  const [loading, setLoading] = useState(!sample);
  const [receivedAt, setReceivedAt] = useState<number>();
  const curves = snapshot?.curve ?? initialCurve();
  const spotNow = displaySpotPrice(curves);
  const model = useMemo(() => simulationEnabled ? modeledCandles(range, spotNow) : [], [range, simulationEnabled, spotNow]);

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
  const title = sample ? 'CFLOW / USDC' : market ? market.token_x.symbol + ' / ' + market.token_y.symbol : 'Market detail';
  const statusText = sample ? modelEnabled ? 'Simulation: a local model, nothing settles on-chain' : 'Native markets aren’t live yet' : 'Meteora index, read only' + (receivedAt ? ', updated ' + new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' }).format(receivedAt) : '');
  return <TerminalFrame
    mark={sample ? <BrandMark className="market-mark native" size={36} /> : <span className="market-mark"><TokenMark symbol={market?.token_x.symbol} mint={market?.token_x.address} /></span>}
    title={title}
    meta={sample ? <span>{modelEnabled ? 'Native curve → AMM' : 'Native curve → AMM · not connected'}</span> : <><span>Meteora DLMM</span><Address value={id} label="pool address" /></>}
    actions={<button className={'icon-button star ' + (favorites.includes(id) ? 'selected' : '')} type="button" aria-label={'Watch ' + title} aria-pressed={favorites.includes(id)} onClick={() => toggleFavorite(id)}><Star size={16} /></button>}
    price={sample ? modelEnabled ? displayPrice(displaySpotPrice(curves)) : '—' : displayPrice(market?.current_price)}
    priceLabel={'Price in ' + (sample ? 'USDC' : market?.token_y.symbol ?? 'quote')}
    stats={sample ? [
      { label: 'Funded reserve', value: modelEnabled ? formatAmount(curves.phase === 'amm' ? curves.ammQuote : curves.reserve, 2) + ' USDC' : '—' },
      { label: 'Curve progress', value: modelEnabled ? progress(curves).toFixed(2) + '%' : '—' },
      { label: 'Stage', value: modelEnabled ? ({ curve: 'Bonding curve', ready: 'Ready to graduate', amm: 'AMM active' })[curves.phase] : 'Not connected' },
      { label: 'Trading fee', value: '1.5%' },
    ] : [
      { label: 'Liquidity', value: displayMoney(market?.tvl) },
      { label: '24h volume', value: displayMoney(market?.volume?.['24h']) },
      { label: 'Holders', value: market?.token_x.holders !== undefined ? market.token_x.holders.toLocaleString() : '—' },
      { label: 'Trading', value: 'Read only' },
    ]}
    chart={<>{error && <Notice error>{error} <button className="text-link" type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></Notice>}{loading ? <section className="panel chart-panel"><Skeleton rows={5} /></section> : <PriceChart quote={sample ? "USDC" : market?.token_y?.symbol ?? "quote"} supply={sample ? 1e9 : undefined} intervals={sample ? undefined : ["5m", "15m", "1h", "1d"]} sample={sample} unavailable={sample && !simulationEnabled} data={sample ? model : live} range={range} onRange={setRange} empty={sample && !simulationEnabled ? <Empty title="CFLOW isn’t trading yet">Native markets open after the contracts are audited and deployed. Turn on Simulation to try the terminal with sample data.<button type="button" className="button button-secondary" onClick={() => setSimulationEnabled(true)}>Turn on Simulation</button></Empty> : undefined} />}</>}
    tabs={TERMINAL_TABS} tab={tab} onTab={setTab}
    panel={tab === 'Activity' ? <TerminalActivity native={sample} id={id} receipts={snapshot?.history.filter(item => ['buy', 'sell', 'graduate'].includes(item.action)) ?? []} /> :
      tab === 'Holders' ? <dl className="quote-details padded"><div><dt>Base mint holder count</dt><dd>{!sample && market?.token_x.holders !== undefined ? market.token_x.holders.toLocaleString() : 'Unavailable'}</dd></div><div><dt>Source</dt><dd>{sample ? 'No issued mint' : 'Meteora index'}</dd></div></dl> :
      <div className="padded"><h3>{sample ? 'Native authorization policy' : 'External market'}</h3><p className="muted">{sample ? modelEnabled ? 'Protected and Session modes cover the sample vault. The same policy identifier is carried into the model AMM.' : 'Native enforcement is not connected in this browser. No protection or successful execution is implied.' : 'Counterflow has no verified protected route for this pool.'}</p><a className="text-link" href="/vault">Review Vault policy</a></div>}
    ticket={modelEnabled ? <TradeTicket /> : <UnavailableTradeTicket native={sample} base={sample ? 'CFLOW' : market?.token_x.symbol ?? 'Token'} quote={sample ? 'USDC' : market?.token_y.symbol ?? 'Quote'} />}
    info={[
      { label: 'Mechanism', value: sample ? 'Curve → AMM' : 'DLMM bins' },
      { label: sample ? 'Graduates at' : 'Pool', value: sample ? formatAmount(GRADUATION_RESERVE, 0) + ' USDC' : <Address value={id} label="pool address" /> },
      { label: 'Settlement', value: sample ? modelEnabled ? 'Local only' : 'Unavailable' : 'Solana (read only)' },
      { label: 'Fee split', value: sample ? '0.3 / 0.6 / 0.6%' : 'Set by pool' },
    ]}
    status={<><span className="term-conn" data-state={sample ? modelEnabled ? 'waiting' : 'error' : error ? 'error' : 'live'}><span className="status-dot" data-state={sample ? modelEnabled ? 'waiting' : 'error' : error ? 'error' : 'live'} />{statusText}</span><span className="term-status-links"><a className="text-link" href="/protocol">Protocol status</a><a className="text-link" href="/docs">Docs</a></span></>}
  />;
}
