import { createServer } from 'node:http';
import { address } from '@solana/kit';
import { VAULT_PROGRAM } from '../solana/native-market.ts';
import { holdingsView, json, marketView, pendingGovernance } from './projector.mjs';
import { publishedProof } from './rewards.mjs';

function candleRows(trades, interval) {
  const candles = new Map(), scale = 10n ** 18n;
  const price = trade => trade.quoteAmount * scale / trade.baseAmount;
  const decimal = n => `${n / scale}.${String(n % scale).padStart(18, '0')}`;
  for (const trade of trades) {
    if (!trade.timestamp) continue;
    const time = Math.floor(Date.parse(trade.timestamp) / 1000 / interval) * interval, p = price(trade);
    const c = candles.get(time) ?? { time, open: p, high: p, low: p, close: p, volumeQuote: 0n, volumeBase: 0n, tradeCount: 0 };
    c.high = p > c.high ? p : c.high; c.low = p < c.low ? p : c.low; c.close = p;
    c.volumeQuote += trade.quoteAmount; c.volumeBase += trade.baseAmount; c.tradeCount++; candles.set(time, c);
  }
  return json([...candles.values()].sort((a, b) => a.time - b.time).map(c => ({ ...c, open: decimal(c.open), high: decimal(c.high), low: decimal(c.low), close: decimal(c.close) })));
}
/** Fixed-window per-client limiter. `clientKey` lets a trusted proxy supply the client address. */
export function createRateLimiter({ limit = 120, windowMs = 60_000, now = () => Date.now() } = {}) {
  const windows = new Map();
  return key => {
    const t = now(), entry = windows.get(key);
    if (!entry || t - entry.start >= windowMs) {
      if (windows.size > 50_000) for (const [k, v] of windows) if (t - v.start >= windowMs) windows.delete(k);
      windows.set(key, { start: t, count: 1 }); return true;
    }
    return ++entry.count <= limit;
  };
}
const CURRENT_LAG_SLOTS = 64;
const CLUSTERS = { '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'mainnet', EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: 'devnet', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'testnet' };
const clusterFor = genesis => CLUSTERS[genesis] ?? 'localnet';
export function createNativeApi({ store = null, ingester = null, rateLimit = null, clientKey = request => request.socket.remoteAddress ?? 'unknown' } = {}) {
  const health = () => {
    const status = ingester?.status;
    // A live public cluster keeps producing slots while a batch commits: "current" allows a lag of at most
    // CURRENT_LAG_SLOTS (about 25 seconds on devnet) behind a recently verified finalized tip.
    const fresh = !!status?.lastVerifiedAt && Date.now() - Date.parse(status.lastVerifiedAt) < 30_000 && !status.error && status.tip !== null && store !== null &&
      status.tip >= store.state.lastSlot && status.tip - store.state.lastSlot <= CURRENT_LAG_SLOTS;
    return { schemaVersion: 1, cluster: clusterFor(store?.config.deployment.genesis), commitment: 'finalized', observedSlot: store ? String(store.state.lastSlot) : null,
      indexedAt: store?.updatedAt ?? null, freshness: !store ? 'disabled' : store.blocked ? 'blocked' : fresh ? 'current' : 'stale',
      complete: !!store && !store.blocked && fresh,
      source: { genesis: store?.config.deployment.genesis ?? null, program: VAULT_PROGRAM, coverageStartSlot: store ? String(store.config.anchor.slot + 1) : null,
        reason: store?.blocked?.reason ?? status?.error ?? (!store ? 'Native indexing is disabled until an explicit pinned deployment and archive anchor are configured.' : !fresh ? 'Finalized source is not fully caught up or recently verified.' : null) } };
  };
  const handler = async (request, response) => {
    response.setHeader('content-type', 'application/json; charset=utf-8'); response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    const send = (code, body) => { response.statusCode = code; response.end(JSON.stringify(body)); };
    if (request.method !== 'GET') return send(405, { ...health(), error: 'Read-only API. Financial actions require wallet authorization.' });
    if (request.url === '/healthz') return send(200, { ok: true, freshness: health().freshness });
    if (rateLimit && !rateLimit(clientKey(request))) { response.setHeader('retry-after', '60'); return send(429, { ...health(), error: 'Too many requests.' }); }
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.slice(0, 3).join('/') !== 'api/native/v1') return send(404, { ...health(), error: 'Unknown native API route.' });
      const route = parts.slice(3), meta = health();
      const limit = Number(url.searchParams.get('limit') ?? 100), cursor = Number(url.searchParams.get('cursor') ?? 0);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid pagination.');
      if (route[0] === 'status') return send(200, { ...meta, data: { enabled: !!store, markets: store ? Object.keys(store.state.markets).length : null, trades: store ? store.state.trades.length : null, indexedTransactions: store?.state.transactions ?? 0, failedTransactions: store?.state.failedTransactions ?? 0, finalizedTip: ingester?.status.tip === null || !ingester ? null : String(ingester.status.tip), unsignedPublicationOnly: true } });
      if (!store) return send(200, { ...meta, data: [], nextCursor: null });
      if (store.blocked) return send(503, { ...meta, data: [], error: 'Archive conflict requires investigation.' });
      const state = store.state;
      let data;
      if (route[0] === 'markets') {
        if (!route[1]) {
          const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
          if (query.length > 128) throw new Error('Search must be 128 characters or fewer.');
          const watch = url.searchParams.has('watch') ? (url.searchParams.get('watch') || '').split(',').filter(Boolean) : null;
          if (watch && watch.length > 200) throw new Error('Watchlist request is too large.');
          watch?.forEach(id => address(id));
          const watched = watch ? new Set(watch) : null;
          data = Object.values(state.markets).map(m => marketView(m, state))
            .filter(m => (!watched || watched.has(m.market)) && [m.symbol, m.name, m.baseMint, m.market].join(' ').toLowerCase().includes(query))
            .sort((a, b) => Number(BigInt(b.creationSlot) - BigInt(a.creationSlot)) || a.market.localeCompare(b.market));
        }
        else {
          address(route[1]); const market = state.markets[route[1]];
          if (!market) return send(404, { ...meta, data: null, error: 'No finalized native creation is indexed for this market.' });
          if (!route[2]) data = marketView(market, state);
          else if (route[2] === 'trades') data = json(state.trades.filter(t => t.market === market.market).toReversed());
          else if (route[2] === 'candles') {
            const interval = Number(url.searchParams.get('interval') ?? 60);
            if (![1, 5, 15, 60, 300, 900, 3600, 86400].includes(interval)) throw new Error('Unsupported candle interval.');
            data = candleRows(state.trades.filter(t => t.market === market.market), interval).toReversed();
          } else if (route[2] === 'holders') data = holdingsView(state, { market: market.market });
          else if (route[2] === 'claims') data = json(state.claims.filter(c => c.market === market.market).toReversed());
          else if (route[2] === 'epochs' && route[3] && route[4] === 'proof') data = await publishedProof(store, market.market, route[3]);
          else if (route[2] === 'epochs') data = json(state.epochs.filter(e => e.market === market.market));
          else if (route[2] === 'rewards' && route[3]) {
            const owner = address(route[3]);
            data = { owner, holdings: holdingsView(state, { market: market.market, owner }), creator: market.creator,
              creatorClaimable: owner === market.creator ? marketView(market, state).creatorClaimable : null,
              claims: json(state.claims.filter(c => c.market === market.market && c.owner === owner)), distributions: [] };
            for (const epoch of state.epochs.filter(e => e.market === market.market)) {
              const proof = await publishedProof(store, market.market, epoch.end);
              const allocation = proof?.claims.find(c => c.owner === owner) ?? null;
              data.distributions.push({ ...json(epoch), allocation, proofAvailable: !!allocation, claimed: state.claims.some(c => c.epoch === epoch.epoch && c.owner === owner) });
            }
          }
        }
      } else if (route[0] === 'governance') {
        // Program upgrades wait out an on-chain timelock; this is how users see them coming.
        data = route[1] === 'pending' ? pendingGovernance(state) : !route[1] ? json(state.governance ?? []) : undefined;
      } else if (route[0] === 'wallets' && route[2] === 'holdings') data = holdingsView(state, { owner: address(route[1]) });
      else if (route[0] === 'creators' && route[1]) {
        const owner = address(route[1]); data = { owner, markets: Object.values(state.markets).filter(m => m.creator === owner).map(m => marketView(m, state)), claims: json(state.claims.filter(c => c.kind === 'creator-claim' && c.owner === owner)) };
      }
      if (data === undefined) return send(404, { ...meta, error: 'Unknown native API route.' });
      const nextCursor = Array.isArray(data) && cursor + limit < data.length ? String(cursor + limit) : null;
      send(200, { ...meta, data: Array.isArray(data) ? data.slice(cursor, cursor + limit) : data, nextCursor });
    } catch (error) { send(400, { ...health(), error: error.message, data: null }); }
  };
  const server = createServer((request, response) => { void handler(request, response).catch(() => { response.statusCode = 500; response.end('{"error":"Native API request failed."}'); }); });
  server.requestTimeout = 10_000; server.headersTimeout = 10_000;
  return server;
}
