export interface Market {
  address: string;
  name: string;
  token_x: { symbol: string; address: string; market_cap?: number; holders?: number };
  token_y: { symbol: string; address: string };
  tvl: number | string;
  current_price: number;
  volume?: { '24h'?: number };
  dynamic_fee_pct?: number;
  is_blacklisted?: boolean;
}

export type Candle = { timestamp: number; open: number; high: number; low: number; close: number; volume: number };
export const SOURCE = 'https://dlmm.datapi.meteora.ag';
export const SAMPLE_POOL = 'ARwi1S4DaiTG5DX7S4M4ZsrXqpMD1MrTmbu9ue2tpmEq';
export const displayMoney = (value: number | string | undefined) => value === undefined || value === '' || !Number.isFinite(Number(value))
  ? '—' : new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2, currency: 'USD', style: 'currency' }).format(Number(value));
export const displayPrice = (value: number | undefined) => value === undefined || !Number.isFinite(value)
  ? '—' : value.toLocaleString('en-US', { maximumSignificantDigits: 6 });
export const displayCount = (value: number | undefined) => value === undefined || !Number.isFinite(value)
  ? '—' : new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(value);
export const shortId = (value: string) => value.length <= 12 ? value : value.slice(0, 4) + '…' + value.slice(-4);
export const isAddress = (value: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);

async function request<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(SOURCE + path, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  if (!response.ok) throw new Error('The market data source is temporarily unavailable.');
  return response.json();
}

export async function listMarkets(signal: AbortSignal) {
  const body = await request<{ data: Market[] }>('/pools?page=1&page_size=40', signal);
  if (!Array.isArray(body.data)) throw new Error('The market source responded with an unexpected format.');
  return body.data.filter(row => isAddress(row.address) && row.token_x?.symbol && row.token_y?.symbol && !row.is_blacklisted);
}

export async function getMarket(address: string, signal: AbortSignal) {
  if (!isAddress(address)) throw new Error('Use a valid Solana pool address.');
  return request<Market>('/pools/' + address, signal);
}

export async function getCandles(address: string, range: string, signal: AbortSignal) {
  if (!isAddress(address) || !['5m', '15m', '1h', '1d'].includes(range)) throw new Error('Invalid chart selection.');
  const body = await request<{ data: Candle[] }>('/pools/' + address + '/ohlcv?timeframe=' + range, signal);
  if (!Array.isArray(body.data)) return [];
  return body.data.filter(row => [row.timestamp, row.open, row.high, row.low, row.close, row.volume].every(Number.isFinite))
    .sort((a, b) => a.timestamp - b.timestamp)
    .filter((row, index, rows) => !index || row.timestamp > rows[index - 1].timestamp);
}

/** Sample candles for Simulation. `endPrice` rescales the series so its last close equals the model's current spot, keeping the chart and the header in agreement. */
export function modeledCandles(range: string, endPrice?: number): Candle[] {
  const interval = ({ '1s': 1, '5s': 5, '15s': 15, '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400 } as Record<string, number>)[range] ?? 3600;
  const first = (Math.floor(Date.now() / 1000 / interval) - 63) * interval;
  let last = .000005;
  const series = Array.from({ length: 64 }, (_, index) => {
    const wave = Math.sin(index * .43) * .00000073 + Math.sin(index * 1.67) * .00000042;
    const close = .0000056 + index * .00000015 + wave;
    const candle = {
      timestamp: first + index * interval, open: last, close,
      high: Math.max(last, close) + .00000016 + Math.abs(Math.sin(index * 1.2)) * .00000037,
      low: Math.min(last, close) - .00000014 - Math.abs(Math.cos(index * .7)) * .00000030,
      volume: Math.round(20 + index * .3 + Math.abs(Math.sin(index * 3.91)) * 120),
    };
    last = close;
    return candle;
  });
  const scale = endPrice && Number.isFinite(endPrice) && endPrice > 0 ? endPrice / series[series.length - 1].close : 1;
  return scale === 1 ? series : series.map(row => ({ ...row, open: row.open * scale, high: row.high * scale, low: row.low * scale, close: row.close * scale }));
}
