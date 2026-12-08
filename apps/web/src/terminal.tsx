import { useEffect, useMemo, useState } from 'react';
import { Globe, Search, Send, SlidersHorizontal, Star, Users } from 'lucide-react';
import { PriceChart } from './price-chart.tsx';
import { useApp, useStored } from './state.tsx';
import { Address, Dialog, Empty, Tag } from './ui.tsx';
import { Skeleton } from './effects.tsx';
import './terminal.css';
import { age, chartIntervals, fetchHolders, foldCandles, isMint, percent, quoteAmount, searchFeed, usd, useColumns, useToken, type FeedRow, type Holder, type TokenDetail } from './live-feed.ts';

type ColumnKey = 'new' | 'final' | 'migrated';
type Filter = { minMcap: string; maxMcap: string; minVolume: string; maxAge: string; minTraders: string; maxDev: string; hideBundled: boolean };
const blank: Filter = { minMcap: '', maxMcap: '', minVolume: '', maxAge: '', minTraders: '', maxDev: '', hideBundled: false };
const COLUMNS: { key: ColumnKey; title: string }[] = [{ key: 'new', title: 'New' }, { key: 'final', title: 'Almost bonded' }, { key: 'migrated', title: 'Migrated' }];
const num = (value: string) => value.trim() === '' ? null : Number(value);

function passes(row: FeedRow, f: Filter, now: number) {
  const minMcap = num(f.minMcap), maxMcap = num(f.maxMcap), minVolume = num(f.minVolume), maxAge = num(f.maxAge), minTraders = num(f.minTraders), maxDev = num(f.maxDev);
  if (minMcap !== null && (row.mcapUsd ?? 0) < minMcap) return false;
  if (maxMcap !== null && (row.mcapUsd ?? Infinity) > maxMcap) return false;
  if (minVolume !== null && (row.volumeUsd ?? 0) < minVolume) return false;
  if (maxAge !== null && row.createdAt && (now - row.createdAt) / 60_000 > maxAge) return false;
  if (minTraders !== null && row.traders < minTraders) return false;
  if (maxDev !== null && row.devHolds * 100 > maxDev) return false;
  return !(f.hideBundled && row.bundled);
}
const active = (f: Filter) => Object.entries(f).filter(([key, value]) => key === 'hideBundled' ? value : value !== '').length;

function TokenImage({ row, size = 48 }: { row: Pick<FeedRow, 'symbol' | 'meta'>; size?: number }) {
  const [failed, setFailed] = useState(false);
  const src = row.meta?.image;
  return src && !failed
    ? <img className="feed-image" src={src} width={size} height={size} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
    : <span className="feed-image feed-initials" style={{ width: size, height: size }} aria-hidden="true">{(row.symbol || '?').slice(0, 2)}</span>;
}

function Socials({ meta }: { meta: FeedRow['meta'] }) {
  if (!meta) return null;
  return <>
    {meta.twitter && <a className="feed-social" href={meta.twitter} target="_blank" rel="noopener noreferrer nofollow" aria-label="X profile"><span aria-hidden="true">𝕏</span></a>}
    {meta.website && <a className="feed-social" href={meta.website} target="_blank" rel="noopener noreferrer nofollow" aria-label="Website"><Globe size={13} aria-hidden="true" /></a>}
    {meta.telegram && <a className="feed-social" href={meta.telegram} target="_blank" rel="noopener noreferrer nofollow" aria-label="Telegram"><Send size={13} aria-hidden="true" /></a>}
  </>;
}

function FeedCard({ row, now }: { row: FeedRow; now: number }) {
  const { favorites, toggleFavorite } = useApp();
  const watched = favorites.includes(row.mint);
  return <article className="feed-card">
    <a className="feed-card-link" href={'/token/' + row.mint}><span className="sr-only">Open {row.symbol}</span></a>
    <TokenImage row={row} />
    <div className="feed-card-main">
      <div className="feed-card-title"><b>{row.symbol}</b><span className="feed-name">{row.name}</span></div>
      <div className="feed-card-meta">
        <span className="mono">{age(row.createdAt ?? row.completedAt, now)}</span>
        <Socials meta={row.meta} />
        <span title="Traders"><Users size={12} aria-hidden="true" /> {row.traders}</span>
        <span className="mono" title="Buys / sells"><span className="up">{row.buys}</span>/<span className="down">{row.sells}</span></span>
      </div>
      <div className="feed-card-flags">
        <span className={row.devHolds > 0.05 ? 'flag warn' : 'flag'} title="Dev holding, from trades this feed saw">Dev {percent(row.devHolds)}</span>
        {row.bundled && <span className="flag warn" title="4 or more buys landed in one slot">Bundled</span>}
        {row.mayhem && <span className="flag">Mayhem</span>}
        {row.quote !== 'SOL' && <span className="flag">{row.quote}</span>}
      </div>
    </div>
    <div className="feed-card-numbers">
      <span><small>MC</small> <b>{usd(row.mcapUsd)}</b></span>
      <span><small>V</small> <b>{usd(row.volumeUsd)}</b></span>
      <button type="button" className="icon-button feed-star" aria-label={(watched ? 'Unwatch ' : 'Watch ') + row.symbol} aria-pressed={watched} onClick={() => toggleFavorite(row.mint)}><Star size={14} /></button>
    </div>
    {row.column !== 'migrated' && <div className="feed-progress" role="progressbar" aria-label="Bonding progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(row.progress * 100)}><span style={{ width: (row.progress * 100).toFixed(1) + '%' }} /></div>}
  </article>;
}

function FilterDialog({ title, value, onChange, onClose }: { title: string; value: Filter; onChange: (f: Filter) => void; onClose: () => void }) {
  const [draft, setDraft] = useState(value);
  const field = (key: Exclude<keyof Filter, 'hideBundled'>, label: string, unit: string) => <label className="field"><span>{label}</span><span className="input-unit"><input inputMode="decimal" value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.value.replace(/[^0-9.]/g, '').slice(0, 12) })} /><small>{unit}</small></span></label>;
  return <Dialog title={title + ' filters'} onClose={onClose}>
    <h2>{title} filters</h2>
    <div className="filter-grid">
      {field('minMcap', 'Min market cap', 'USD')}{field('maxMcap', 'Max market cap', 'USD')}
      {field('minVolume', 'Min volume', 'USD')}{field('maxAge', 'Max age', 'min')}
      {field('minTraders', 'Min traders', '')}{field('maxDev', 'Max dev holding', '%')}
    </div>
    <label className="check-row"><input type="checkbox" checked={draft.hideBundled} onChange={event => setDraft({ ...draft, hideBundled: event.target.checked })} /> Hide bundled launches</label>
    <div className="button-row"><button type="button" className="button button-secondary" onClick={() => setDraft(blank)}>Reset</button><button type="button" className="button button-primary" onClick={() => { onChange(draft); onClose(); }}>Apply filters</button></div>
  </Dialog>;
}

function FeedSearch() {
  const [query, setQuery] = useState(''), [rows, setRows] = useState<FeedRow[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (!q) { setRows([]); return; }
    const abort = new AbortController();
    const timer = setTimeout(() => void searchFeed(q, abort.signal).then(setRows).catch(() => {}), 180);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query]);
  return <form className="feed-search" role="search" onSubmit={event => { event.preventDefault(); const q = query.trim(); if (isMint(q)) location.assign('/token/' + q); else if (rows[0]) location.assign('/token/' + rows[0].mint); }}>
    <label className="search-box"><Search size={16} aria-hidden="true" /><input type="search" maxLength={64} aria-label="Search by ticker, name or address" placeholder="Ticker, name or address" value={query} onChange={event => setQuery(event.target.value)} /></label>
    {rows.length > 0 && <ul className="feed-search-results">{rows.slice(0, 8).map(row => <li key={row.mint}><a href={'/token/' + row.mint}><TokenImage row={row} size={24} /><b>{row.symbol}</b><span>{row.name}</span><span className="mono">{usd(row.mcapUsd)}</span></a></li>)}</ul>}
  </form>;
}

export function LiveDiscover() {
  const [hovered, setHovered] = useState<ColumnKey | null>(null);
  const { data, error } = useColumns(hovered !== null);
  const [filters, setFilters] = useStored<Record<ColumnKey, Filter>>('feed-filters', { new: blank, final: blank, migrated: blank });
  const [editing, setEditing] = useState<ColumnKey | null>(null), [tab, setTab] = useState<ColumnKey>('new');
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const live = data?.status === 'live' && !error;
  return <div className="page-wrap discover-page live-discover">
    <div className="feed-bar">
      <h1>Discover</h1>
      <FeedSearch />
      <span className={'feed-status' + (live ? ' live' : '')} role="status">{live ? 'Live' : data ? 'Reconnecting' : 'Connecting'}{data?.solUsd ? <span className="mono"> · SOL {usd(data.solUsd)}</span> : null}</span>
    </div>
    <nav className="tabs lifecycle-tabs" aria-label="Feed columns">{COLUMNS.map(c => <button type="button" key={c.key} className={tab === c.key ? 'active' : ''} aria-pressed={tab === c.key} onClick={() => setTab(c.key)}>{c.title}</button>)}</nav>
    <div className="lifecycle-grid">{COLUMNS.map(c => {
      const f = filters[c.key] ?? blank;
      const rows = (data?.[c.key] ?? []).filter(row => passes(row, f, now));
      return <section key={c.key} className={'lifecycle-column' + (tab === c.key ? ' is-active' : '')} aria-label={c.title} onMouseEnter={() => setHovered(c.key)} onMouseLeave={() => setHovered(null)}>
        <header><h2>{c.title}</h2>{hovered === c.key && <Tag>Paused</Tag>}<button type="button" className="icon-button feed-filter" aria-label={c.title + ' filters' + (active(f) ? ', ' + active(f) + ' on' : '')} onClick={() => setEditing(c.key)}><SlidersHorizontal size={15} />{active(f) > 0 && <span className="feed-filter-count">{active(f)}</span>}</button></header>
        <div className="lifecycle-body">{!data ? <Skeleton rows={5} /> : rows.length ? rows.map(row => <FeedCard key={row.mint} row={row} now={now} />) : <Empty title={active(f) ? 'Nothing matches these filters' : 'Waiting for tokens'}>{active(f) ? 'Loosen a filter to see more.' : 'New tokens appear here as they launch.'}</Empty>}</div>
      </section>;
    })}</div>
    {editing && <FilterDialog title={COLUMNS.find(c => c.key === editing)!.title} value={filters[editing] ?? blank} onChange={value => setFilters({ ...filters, [editing]: value })} onClose={() => setEditing(null)} />}
  </div>;
}

function Holders({ mint, creator }: { mint: string; creator: string }) {
  const [rows, setRows] = useState<Holder[]>(), [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    fetchHolders(mint, abort.signal).then(setRows).catch(issue => { if (!abort.signal.aborted) setError(issue instanceof Error ? issue.message : 'Holders could not load.'); });
    return () => abort.abort();
  }, [mint]);
  if (error) return <Empty title="Holders could not load">{error}</Empty>;
  if (!rows) return <Skeleton rows={4} />;
  const top10 = rows.slice(0, 10).reduce((sum, row) => sum + row.share, 0);
  return <><p className="small muted holders-summary">Top 10 hold <b className="mono">{percent(top10)}</b>, including the bonding curve.</p>
    <table className="holders-table"><thead><tr><th scope="col">#</th><th scope="col">Owner</th><th scope="col">Share</th></tr></thead>
      <tbody>{rows.map((row, i) => <tr key={row.account}><td className="mono">{i + 1}</td><td>{row.owner ? <Address value={row.owner} label="holder" /> : '—'}{row.owner === creator && <Tag tone="warm">Dev</Tag>}</td><td className="mono">{percent(row.share)}</td></tr>)}</tbody></table></>;
}

function Trades({ detail }: { detail: TokenDetail }) {
  if (!detail.trades.length) return <Empty title="No trades yet">Trades appear here as they land.</Empty>;
  return <table className="trades-table"><thead><tr><th scope="col">Age</th><th scope="col">Side</th><th scope="col">{detail.quote}</th><th scope="col">Trader</th></tr></thead>
    <tbody>{detail.trades.slice(0, 60).map(trade => <tr key={trade.signature + trade.at + trade.user} className={trade.side}>
      <td className="mono">{age(trade.at)}</td><td>{trade.side === 'buy' ? 'Buy' : 'Sell'}{trade.user === detail.creator && <Tag tone="warm">Dev</Tag>}</td><td className="mono">{quoteAmount(trade.quote, '')}</td>
      <td><a className="text-link mono" href={'https://solscan.io/tx/' + trade.signature} target="_blank" rel="noopener noreferrer">{trade.user.slice(0, 4)}…{trade.user.slice(-4)}</a></td></tr>)}</tbody></table>;
}

function TradePanel({ detail }: { detail: TokenDetail }) {
  const [side, setSide] = useState<'buy' | 'sell'>('buy'), [amount, setAmount] = useState('');
  const [preset, setPreset] = useStored('trade-preset', 'P1');
  const buys = ['0.1', '0.5', '1', '2'], sells = ['10', '25', '50', '100'];
  return <section className="trade-panel" aria-label="Trade">
    <div className="segment" role="group" aria-label="Side"><button type="button" aria-pressed={side === 'buy'} className={side === 'buy' ? 'pressed' : ''} onClick={() => setSide('buy')}>Buy</button><button type="button" aria-pressed={side === 'sell'} className={side === 'sell' ? 'pressed' : ''} onClick={() => setSide('sell')}>Sell</button></div>
    <label className="field"><span>{side === 'buy' ? 'Amount' : 'Sell'}</span><span className="input-unit"><input inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value.replace(/[^0-9.]/g, '').slice(0, 14))} placeholder="0.0" /><small>{side === 'buy' ? detail.quote : '%'}</small></span></label>
    <div className="preset-row">{(side === 'buy' ? buys : sells).map(value => <button type="button" key={value} className="chip" onClick={() => setAmount(value)}>{value}{side === 'sell' ? '%' : ''}</button>)}</div>
    <div className="segment segment-small" role="group" aria-label="Execution preset">{['P1', 'P2', 'P3'].map(p => <button type="button" key={p} aria-pressed={preset === p} className={preset === p ? 'pressed' : ''} onClick={() => setPreset(p)}>{p}</button>)}</div>
    <button type="button" className={'button trade-submit ' + side} disabled>{side === 'buy' ? 'Buy ' : 'Sell '}{detail.symbol}</button>
    <p className="small muted">Vault trading for pump.fun isn't live yet. You'll trade from your vault here, and nothing moves without your post-quantum key.</p>
  </section>;
}

export function TokenTerminal({ mint }: { mint: string }) {
  const { detail, error } = useToken(mint);
  const { favorites, toggleFavorite } = useApp();
  const [range, setRange] = useState('1s'), [tab, setTab] = useState<'trades' | 'holders'>('trades');
  // Chart in USD when a quote price is known, so it matches the stats above it.
  const rate = detail?.quote === 'USDC' ? 1 : detail?.solUsd ?? null;
  const candles = useMemo(() => detail ? foldCandles(detail.candles, range).map(c => rate ? { ...c, open: c.open * rate, high: c.high * rate, low: c.low * rate, close: c.close * rate } : c) : [], [detail, range, rate]);
  useEffect(() => { if (detail?.symbol) document.title = detail.symbol + ' ' + usd(detail.mcapUsd) + ' | Counterflow'; }, [detail?.symbol, detail?.mcapUsd]);
  if (error) return <div className="page-wrap"><Empty title="This token isn't in the live feed">{error} <a className="text-link" href="/discover">Back to Discover</a></Empty></div>;
  if (!detail) return <div className="page-wrap"><Skeleton page /></div>;
  const watched = favorites.includes(mint);
  return <div className="page-wrap token-terminal">
    <header className="token-head">
      <TokenImage row={detail} size={44} />
      <div className="token-id"><h1>{detail.symbol}<span>{detail.name}</span></h1><div className="feed-card-meta"><Address value={mint} label="token address" /><span className="mono">{age(detail.createdAt)}</span><Socials meta={detail.meta} /></div></div>
      <button type="button" className="icon-button" aria-label={(watched ? 'Unwatch ' : 'Watch ') + detail.symbol} aria-pressed={watched} onClick={() => toggleFavorite(mint)}><Star size={16} /></button>
      <dl className="token-stats">
        <div><dt>Market cap</dt><dd>{usd(detail.mcapUsd)}</dd></div>
        <div><dt>Volume</dt><dd>{usd(detail.volumeUsd)}</dd></div>
        <div><dt>Liquidity</dt><dd>{quoteAmount(detail.liquidity, detail.quote)}</dd></div>
        <div><dt>Buys / sells</dt><dd><span className="up">{detail.buys}</span> / <span className="down">{detail.sells}</span></dd></div>
        <div><dt>{detail.column === 'migrated' ? 'Status' : 'Bonding'}</dt><dd>{detail.column === 'migrated' ? 'Migrated' : percent(detail.progress)}</dd></div>
        <div><dt>Dev holds</dt><dd>{percent(detail.devHolds)}</dd></div>
      </dl>
    </header>
    {detail.partial && <p className="small muted">Stats start from when this feed first saw the token.</p>}
    <div className="token-layout">
      <div className="token-chart"><PriceChart data={candles} sample={false} range={range} onRange={setRange} supply={1_000_000_000} quote={rate ? 'USD' : detail.quote} source="Pump.fun trades" intervals={chartIntervals} /></div>
      <TradePanel detail={detail} />
      <section className="token-activity" aria-label="Activity">
        <nav className="tabs" aria-label="Activity views"><button type="button" className={tab === 'trades' ? 'active' : ''} aria-pressed={tab === 'trades'} onClick={() => setTab('trades')}>Trades</button><button type="button" className={tab === 'holders' ? 'active' : ''} aria-pressed={tab === 'holders'} onClick={() => setTab('holders')}>Holders</button></nav>
        {tab === 'trades' ? <Trades detail={detail} /> : <Holders mint={mint} creator={detail.creator} />}
      </section>
    </div>
  </div>;
}
