import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';

const stageEmpty = {
  curve: { glyph: 'seed' as const, title: 'No launches yet', body: 'New tokens start here with their first trade.' },
  ready: { glyph: 'stretch' as const, title: 'Nothing close to graduating', body: 'Tokens move here when their curve is nearly full.' },
  amm: { glyph: 'graduated' as const, title: 'No graduates yet', body: 'Tokens that fill their curve trade on the AMM.' },
} as const;
import { MarketRow } from './market-row.tsx';
import { Select } from './effects.tsx';
import { useApp } from './state.tsx';
import { Empty, PageHeader, Tag } from './ui.tsx';
import { Skeleton } from './effects.tsx';
import { indexedAmount, useNativeData, type IndexedMarket } from './native-data.ts';
import { NativeSource as Source, nativeMarketStages as stages, nativeTokenSymbol as tokenSymbol, nativeQuoteSymbol as quoteSymbol } from './native-source.tsx';
import { formatAmount, progress } from '../../../packages/protocol/curve.ts';

export function NativeDiscover({ search }: { search: string }) {
  const { favorites, simulationEnabled, snapshot } = useApp();
  const [filter, setFilter] = useState(new URLSearchParams(search).get('q') ?? ''), [tab, setTab] = useState('All markets'), [stage, setStage] = useState('curve');
  const [sort, setSort] = useState('newest');
  const [query, setQuery] = useState(filter), [cursor, setCursor] = useState(0);
  useEffect(() => { setFilter((new URLSearchParams(search).get('q') ?? '').slice(0, 128)); setCursor(0); }, [search]);
  useEffect(() => { const timer = setTimeout(() => { setQuery(filter); setCursor(0); }, 220); return () => clearTimeout(timer); }, [filter]);
  const watched = favorites.filter(id => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id)).slice(0, 200).join(',');
  const parameters = new URLSearchParams({ limit: '200', cursor: String(cursor), q: query });
  if (tab === 'Watchlist') parameters.set('watch', watched);
  const feed = useNativeData<IndexedMarket[]>('/markets?' + parameters);
  const rows = Array.isArray(feed.data?.data) ? feed.data.data : [];
  return <div className="page-wrap discover-page"><PageHeader title="Discover" description="Every Counterflow token, from first trade to graduation." actions={<a className="button button-primary" href="/launch">Launch a token</a>} />
    <nav className="tabs tabs-scroll" aria-label="Market feeds">{['All markets', 'Watchlist'].map(item => <button type="button" key={item} className={tab === item ? 'active' : ''} aria-pressed={tab === item} onClick={() => { setTab(item); setCursor(0); }}>{item}</button>)}<a href="/markets?source=external">External markets</a>{simulationEnabled && <a href="/markets/counterflow">Simulation</a>}</nav>
    <div className="toolbar"><label className="search-box"><Search size={16} /><input type="search" maxLength={128} aria-label="Search native markets" placeholder="Search symbol, mint or market" value={filter} onChange={event => setFilter(event.target.value)} /></label><div className="feed-sort"><Select label="Sort tokens on this page" value={sort} onChange={setSort} options={[{ value: 'newest', label: 'Newest' }, { value: 'volume', label: 'Volume' }, { value: 'progress', label: 'Curve progress' }]} /></div></div>
    {!simulationEnabled && <Source {...feed} />}
    <nav className="tabs lifecycle-tabs" aria-label="Native lifecycle views">{stages.map(item => <button type="button" key={item.phase} className={stage === item.phase ? 'active' : ''} aria-pressed={stage === item.phase} onClick={() => setStage(item.phase)}>{item.title}</button>)}</nav>
    <div className="lifecycle-grid">{stages.map(item => { const matches = rows.filter(row => row.phase === item.phase).sort((a, b) => sort === 'volume' ? Number(BigInt(b.volumeQuote) - BigInt(a.volumeQuote)) : sort === 'progress' ? b.progress - a.progress : Number(BigInt(b.creationSlot) - BigInt(a.creationSlot)));
      if (simulationEnabled) {
        const visible = snapshot && snapshot.curve.phase === item.phase && 'counterflow cflow cf usdc'.includes(filter.trim().toLowerCase()) && (tab !== 'Watchlist' || favorites.includes('counterflow'));
        return <section className={'lifecycle-column' + (stage === item.phase ? ' is-active' : '')} key={item.phase} aria-label={item.title}><header><h2>{item.title}</h2><Tag>{visible ? '1' : '0'}</Tag></header><div className="lifecycle-body">{visible ? <MarketRow id="counterflow" href="/markets/counterflow" symbol="CFLOW" quote="USDC" reserve={formatAmount(snapshot.curve.phase === 'amm' ? snapshot.curve.ammQuote : snapshot.curve.reserve)} volume="—" trades={String(snapshot.history.filter(receipt => ['buy', 'sell'].includes(receipt.action)).length)} progress={progress(snapshot.curve)} sample /> : <Empty title="No sample markets in this stage">The Counterflow simulation starts on its bonding curve.</Empty>}</div></section>;
      }
      return <section className={'lifecycle-column' + (stage === item.phase ? ' is-active' : '')} key={item.phase} aria-label={item.title}>
      <header><h2>{item.title}</h2>{!feed.loading && feed.data?.complete && <Tag>{String(matches.length) + (cursor || feed.data.nextCursor ? ' on page' : '')}</Tag>}</header><div className="lifecycle-body">
        {feed.loading ? <Skeleton rows={4} /> : matches.length ? matches.map(market => <MarketRow key={market.market} id={market.market} href={'/markets/native-' + market.market} symbol={tokenSymbol(market)} quote={quoteSymbol(market)} reserve={indexedAmount(market.phase === 'amm' ? market.state.ammQuote : market.state.reserve)} volume={indexedAmount(market.volumeQuote)} trades={market.tradeCount.toLocaleString()} progress={Number(market.progress)} mint={market.baseMint} />) : <Empty glyph={stageEmpty[item.phase].glyph} title={!feed.data?.complete ? stageEmpty[item.phase].title : tab === 'Watchlist' ? 'Nothing on your watchlist here' : 'Nothing at this stage'}>{!feed.data?.complete ? stageEmpty[item.phase].body : filter ? 'Try another symbol or address.' : 'Nothing at this stage right now.'}</Empty>}
      </div></section>; })}</div>
    {(cursor > 0 || feed.data?.nextCursor != null) && <nav className="button-row market-pagination" aria-label="Market pages"><button type="button" className="button button-secondary" disabled={!cursor || feed.loading} onClick={() => setCursor(value => Math.max(0, value - 200))}>Previous page</button><span className="small muted">Page {Math.floor(cursor / 200) + 1}</span><button type="button" className="button button-secondary" disabled={feed.data?.nextCursor == null || feed.loading} onClick={() => setCursor(Number(feed.data?.nextCursor))}>Next page</button></nav>}
  </div>;
}
