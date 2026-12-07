import { RefreshCw } from 'lucide-react';
import { Notice } from './ui.tsx';
import type { IndexedMarket, NativeEnvelope } from './native-data.ts';

export const nativeMarketStages = [{ title: 'New pairs', phase: 'curve' }, { title: 'Final stretch', phase: 'ready' }, { title: 'Graduated', phase: 'amm' }] as const;
export const nativeTokenSymbol = (market: IndexedMarket) => market.symbol || market.baseMint.slice(0, 4) + '…';
export const nativeQuoteSymbol = (market: IndexedMarket) => market.quoteSymbol || 'quote tokens';
export function NativeSource({ data, error, refresh, loading }: { data?: NativeEnvelope<unknown>; error: string; refresh: () => void; loading: boolean }) {
  return <div className="source-bar"><div className="source-line"><span className="status-dot" data-state={error ? 'error' : data?.freshness === 'current' ? 'live' : 'waiting'} aria-hidden="true" /><span>{error ? 'Market data is unavailable' : data?.freshness === 'current' ? 'Live, up to slot ' + Number(data.observedSlot).toLocaleString() : data?.freshness === 'disabled' || (!data && !loading) ? 'Markets aren’t live yet' : data?.freshness ? 'Catching up' : 'Connecting…'}</span><button type="button" className="icon-button" aria-label="Refresh native data" disabled={loading} onClick={refresh}><RefreshCw size={16} /></button></div>{error ? <Notice error>{error}</Notice> : data?.source.reason && <details className="source-details"><summary>Details</summary><p>{data.source.reason}</p></details>}</div>;
}
