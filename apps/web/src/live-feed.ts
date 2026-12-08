import { useEffect, useRef, useState } from 'react';
import type { Candle } from './data.ts';

export type FeedRow = {
  mint: string; name: string; symbol: string; creator: string; createdAt: number | null; firstSeen: number; status: 'bonding' | 'bonded' | 'migrated';
  column: 'new' | 'final' | 'migrated'; progress: number; quote: string; price: number | null; priceUsd: number | null; mcap: number | null; mcapUsd: number | null;
  liquidity: number; volume: number; volumeUsd: number | null; buys: number; sells: number; traders: number; devHolds: number; devSold: boolean; bundled: boolean;
  lastTradeAt: number | null; completedAt: number | null; pool: string | null; mayhem: boolean; cashback: boolean; partial: boolean;
  meta: { image: string | null; twitter: string | null; website: string | null; telegram: string | null } | null;
};
export type FeedTrade = { side: 'buy' | 'sell'; user: string; tokens: number; quote: number; price: number; at: number; signature: string };
export type TokenDetail = FeedRow & { uri: string; trades: FeedTrade[]; candles: { t: number; o: number; h: number; l: number; c: number; v: number }[]; solUsd?: number | null };
export type Columns = { status: string; solUsd: number | null; new: FeedRow[]; final: FeedRow[]; migrated: FeedRow[] };
export type Holder = { account: string; owner: string | null; amount: number; share: number };

const BASE = '/api/feed/v1';
export const isMint = (value: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);

// One shared stream of the three columns; the server pushes a fresh snapshot every second.
export function useColumns(paused: boolean) {
  const [data, setData] = useState<Columns>();
  const [error, setError] = useState('');
  const latest = useRef<Columns | undefined>(undefined);
  useEffect(() => {
    const source = new EventSource(BASE + '/stream');
    source.onmessage = event => { try { latest.current = JSON.parse(event.data); setError(''); } catch { /* ignore a malformed frame */ } };
    source.onerror = () => setError('The live feed is reconnecting.');
    return () => source.close();
  }, []);
  // Hovering a column pauses repaint so rows do not move under the pointer.
  useEffect(() => {
    const timer = setInterval(() => { if (!paused && latest.current) setData(latest.current); }, 1000);
    if (!paused && latest.current) setData(latest.current);
    return () => clearInterval(timer);
  }, [paused]);
  return { data, error };
}

export function useToken(mint: string) {
  const [detail, setDetail] = useState<TokenDetail>();
  const [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    setDetail(undefined); setError('');
    fetch(BASE + '/token/' + mint, { signal: abort.signal }).then(async response => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? 'This token is unavailable.');
      setDetail(body);
    }).catch(issue => { if (!abort.signal.aborted) setError(issue instanceof Error ? issue.message : 'This token is unavailable.'); });
    const source = new EventSource(BASE + '/token/' + mint + '/stream');
    source.onmessage = event => {
      let next: TokenDetail; try { next = JSON.parse(event.data); } catch { return; }
      setDetail(current => {
        if (!current) return current;
        const known = new Set(current.trades.map(trade => trade.signature + trade.at + trade.user));
        const trades = [...next.trades.filter(trade => !known.has(trade.signature + trade.at + trade.user)), ...current.trades].slice(0, 200);
        const candles = [...current.candles];
        for (const candle of next.candles) { const last = candles.at(-1); if (last?.t === candle.t) candles[candles.length - 1] = candle; else if (!last || candle.t > last.t) candles.push(candle); }
        return { ...current, ...next, trades, candles, meta: next.meta ?? current.meta };
      });
    };
    return () => { abort.abort(); source.close(); };
  }, [mint]);
  return { detail, error };
}

export async function fetchHolders(mint: string, signal: AbortSignal): Promise<Holder[]> {
  const response = await fetch(BASE + '/token/' + mint + '/holders', { signal });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'Holders could not load.');
  return body.rows;
}

export async function searchFeed(query: string, signal: AbortSignal): Promise<FeedRow[]> {
  const response = await fetch(BASE + '/search?q=' + encodeURIComponent(query.slice(0, 64)), { signal });
  if (!response.ok) return [];
  return (await response.json()).rows;
}

const INTERVALS: Record<string, number> = { '1s': 1, '5s': 5, '15s': 15, '1m': 60, '5m': 300, '15m': 900, '1h': 3600 };
export const chartIntervals = Object.keys(INTERVALS);
// Server candles are 1s (last 15 min) or 1m (last 24 h); larger intervals are folded here.
export function foldCandles(rows: TokenDetail['candles'], interval: string): Candle[] {
  const size = INTERVALS[interval] ?? 60, out: Candle[] = [];
  for (const row of rows) {
    const t = row.t - row.t % size, last = out.at(-1);
    if (last && last.timestamp === t) { last.high = Math.max(last.high, row.h); last.low = Math.min(last.low, row.l); last.close = row.c; last.volume += row.v; }
    else out.push({ timestamp: t, open: row.o, high: row.h, low: row.l, close: row.c, volume: row.v });
  }
  return out;
}

export function age(from: number | null, now = Date.now()) {
  if (!from) return '—';
  const s = Math.max(0, Math.round((now - from) / 1000));
  return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd';
}
export function usd(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return '$' + new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: value < 1000 ? 0 : 1 }).format(value);
}
export function quoteAmount(value: number, quote: string) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: value < 1 ? 3 : 2 }).format(value) + ' ' + quote;
}
export const percent = (value: number) => (value * 100).toFixed(value < 0.1 ? 1 : 0) + '%';
