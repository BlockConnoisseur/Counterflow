// In-memory market state built only from decoded on-chain launchpad events.
export const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMP_AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const SOL_MINTS = new Set(['11111111111111111111111111111111', 'So11111111111111111111111111111111111111112']);
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEFAULT_REAL_TOKENS = 793_100_000_000_000n;
const DEFAULT_SUPPLY = 1_000_000_000_000_000n;
export const FINAL_STRETCH = 0.5;
const BUNDLE_BUYS = 4, TRADE_CAP = 300, SECOND_CAP = 900, MINUTE_CAP = 1440;

const quoteOf = mint => !mint || SOL_MINTS.has(mint) ? { symbol: 'SOL', decimals: 9 } : mint === USDC ? { symbol: 'USDC', decimals: 6 } : null;
const n = (value, decimals) => Number(value) / 10 ** decimals;

export function createFeedState({ maxTokens = 4000, now = () => Date.now() } = {}) {
  const tokens = new Map(), pools = new Map(), listeners = new Set();
  let solUsd = null, events = 0, lastSlot = 0;

  function token(mint) {
    let t = tokens.get(mint);
    if (!t) {
      t = { mint, name: '', symbol: '', uri: '', creator: '', createdAt: null, firstSeen: now(), status: 'bonding', quote: 'SOL',
        initialReal: DEFAULT_REAL_TOKENS, supply: DEFAULT_SUPPLY, realToken: DEFAULT_REAL_TOKENS, price: null, liquidity: 0,
        volume: 0, buys: 0, sells: 0, traders: new Set(), devNet: 0n, slotBuys: new Map(), bundledSlots: 0, bundledTokens: 0n,
        trades: [], seconds: [], minutes: [], lastTradeAt: null, completedAt: null, pool: null, mayhem: false, cashback: false, meta: null, seenCreate: false };
      tokens.set(mint, t);
      if (tokens.size > maxTokens) evict();
    }
    return t;
  }
  function evict() {
    let victim = null, oldest = Infinity;
    for (const t of tokens.values()) { const at = t.lastTradeAt ?? t.firstSeen; if (at < oldest) { oldest = at; victim = t; } }
    if (victim) { tokens.delete(victim.mint); if (victim.pool) pools.delete(victim.pool); }
  }
  function candle(list, cap, bucket, price, volume) {
    const last = list.at(-1);
    if (last && last.t === bucket) { last.h = Math.max(last.h, price); last.l = Math.min(last.l, price); last.c = price; last.v += volume; return; }
    list.push({ t: bucket, o: last ? last.c : price, h: Math.max(price, last ? last.c : price), l: Math.min(price, last ? last.c : price), c: price, v: volume });
    if (list.length > cap) list.shift();
  }
  function recordTrade(t, { side, user, tokenAmount, quoteAmount, price, at, slot, signature }) {
    const amount = n(quoteAmount, quoteOf(t.quote === 'SOL' ? null : USDC).decimals);
    t.price = price; t.lastTradeAt = at; t.volume += amount; t.traders.add(user);
    if (side === 'buy') t.buys++; else t.sells++;
    if (user === t.creator) t.devNet += side === 'buy' ? tokenAmount : -tokenAmount;
    if (side === 'buy' && t.slotBuys.size < 64) {
      const count = (t.slotBuys.get(slot) ?? 0) + 1; t.slotBuys.set(slot, count);
      if (count === BUNDLE_BUYS) t.bundledSlots++;
    }
    t.trades.push({ side, user, tokens: n(tokenAmount, 6), quote: amount, price, at, signature });
    if (t.trades.length > TRADE_CAP) t.trades.shift();
    const seconds = Math.floor(at / 1000);
    candle(t.seconds, SECOND_CAP, seconds, price, amount);
    candle(t.minutes, MINUTE_CAP, seconds - seconds % 60, price, amount);
    for (const listener of listeners) listener(t.mint);
  }

  function apply(event, { slot = 0, signature = '' } = {}) {
    events++; lastSlot = Math.max(lastSlot, slot);
    const d = event.data;
    if (event.name === 'CreateEvent') {
      const t = token(d.mint);
      Object.assign(t, { name: d.name.slice(0, 64), symbol: d.symbol.slice(0, 16), uri: d.uri.slice(0, 300), creator: d.creator ?? d.user,
        createdAt: Number(d.timestamp) * 1000, initialReal: d.real_token_reserves || DEFAULT_REAL_TOKENS, realToken: d.real_token_reserves || DEFAULT_REAL_TOKENS,
        supply: d.token_total_supply || DEFAULT_SUPPLY, mayhem: Boolean(d.is_mayhem_mode), cashback: Boolean(d.is_cashback_enabled), seenCreate: true });
      const quote = quoteOf(d.quote_mint); t.quote = quote?.symbol ?? 'OTHER';
      const virtualQuote = t.quote === 'SOL' ? d.virtual_sol_reserves : d.virtual_quote_reserves;
      if (quote && d.virtual_token_reserves) t.price = n(virtualQuote, quote.decimals) / n(d.virtual_token_reserves, 6);
      for (const listener of listeners) listener(t.mint);
      return t;
    }
    if (event.name === 'TradeEvent') {
      const quote = quoteOf(d.quote_mint); if (!quote) return null;
      const t = token(d.mint); if (!t.creator && d.creator) t.creator = d.creator;
      t.quote = quote.symbol;
      const sol = quote.symbol === 'SOL';
      const virtualQuote = sol ? d.virtual_sol_reserves : d.virtual_quote_reserves;
      if (!d.virtual_token_reserves) return null;
      t.realToken = d.real_token_reserves;
      t.liquidity = n(sol ? d.real_sol_reserves : d.real_quote_reserves, quote.decimals);
      recordTrade(t, { side: d.is_buy ? 'buy' : 'sell', user: d.user, tokenAmount: d.token_amount, quoteAmount: sol ? d.sol_amount : d.quote_amount,
        price: n(virtualQuote, quote.decimals) / n(d.virtual_token_reserves, 6), at: Number(d.timestamp) * 1000, slot, signature });
      return t;
    }
    if (event.name === 'CompleteEvent') { const t = token(d.mint); t.status = 'bonded'; t.realToken = 0n; t.completedAt = Number(d.timestamp) * 1000; for (const l of listeners) l(t.mint); return t; }
    if (event.name === 'CompletePumpAmmMigrationEvent') {
      const t = token(d.mint); t.status = 'migrated'; t.realToken = 0n; t.pool = d.pool; t.completedAt ??= Number(d.timestamp) * 1000;
      pools.set(d.pool, d.mint); for (const l of listeners) l(t.mint); return t;
    }
    if (event.name === 'BuyEvent' || event.name === 'SellEvent') {
      const mint = pools.get(d.pool); if (!mint) return null;
      const t = tokens.get(mint); if (!t || t.quote !== 'SOL') return null;
      const buy = event.name === 'BuyEvent';
      const price = n(d.pool_quote_token_reserves, 9) / n(d.pool_base_token_reserves, 6);
      t.liquidity = n(d.pool_quote_token_reserves, 9);
      recordTrade(t, { side: buy ? 'buy' : 'sell', user: d.user, tokenAmount: buy ? d.base_amount_out : d.base_amount_in,
        quoteAmount: buy ? d.quote_amount_in : d.quote_amount_out, price, at: Number(d.timestamp) * 1000, slot, signature });
      return t;
    }
    return null;
  }

  const progress = t => t.status !== 'bonding' ? 1 : t.initialReal > 0n ? Math.min(1, Math.max(0, 1 - Number(t.realToken) / Number(t.initialReal))) : 0;
  function row(t) {
    const supply = n(t.supply, 6);
    const usd = t.quote === 'USDC' ? 1 : solUsd;
    const mcap = t.price === null ? null : t.price * supply;
    return { mint: t.mint, name: t.name, symbol: t.symbol, creator: t.creator, createdAt: t.createdAt, firstSeen: t.firstSeen, status: t.status,
      column: t.status !== 'bonding' ? 'migrated' : progress(t) >= FINAL_STRETCH ? 'final' : 'new', progress: progress(t), quote: t.quote,
      price: t.price, priceUsd: t.price === null || usd === null ? null : t.price * usd, mcap, mcapUsd: mcap === null || usd === null ? null : mcap * usd,
      liquidity: t.liquidity, volume: t.volume, volumeUsd: usd === null ? null : t.volume * usd, buys: t.buys, sells: t.sells, traders: t.traders.size,
      devHolds: supply ? Math.max(0, Number(t.devNet) / 1e6 / supply) : 0, devSold: t.devNet < 0n, bundled: t.bundledSlots > 0,
      lastTradeAt: t.lastTradeAt, completedAt: t.completedAt, pool: t.pool, mayhem: t.mayhem, cashback: t.cashback, meta: t.meta, partial: !t.seenCreate };
  }
  function column(name, { limit = 60 } = {}) {
    const rows = [];
    for (const t of tokens.values()) { if (!t.symbol || (name === 'new' && !t.seenCreate)) continue; const r = row(t); if (r.column === name) rows.push(r); }
    const key = name === 'new' ? r => r.createdAt ?? r.firstSeen : name === 'final' ? r => r.progress : r => r.completedAt ?? 0;
    return rows.sort((a, b) => key(b) - key(a)).slice(0, Math.min(200, limit));
  }
  function trending({ windowMs = 300_000, limit = 50 } = {}) {
    const since = now() - windowMs, rows = [];
    for (const t of tokens.values()) {
      let volume = 0, count = 0; for (let i = t.trades.length - 1; i >= 0 && t.trades[i].at >= since; i--) { volume += t.trades[i].quote; count++; }
      if (count) rows.push({ ...row(t), windowVolume: volume, windowTrades: count });
    }
    return rows.sort((a, b) => b.windowVolume - a.windowVolume).slice(0, limit);
  }
  function search(query, limit = 20) {
    const q = String(query).trim().toLowerCase(); if (!q) return [];
    const rows = [];
    for (const t of tokens.values()) if (t.mint.toLowerCase() === q || t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q)) rows.push(row(t));
    return rows.sort((a, b) => (b.volume - a.volume)).slice(0, limit);
  }
  function detail(mint, interval = 'second') {
    const t = tokens.get(mint); if (!t) return null;
    return { ...row(t), uri: t.uri, trades: t.trades.slice(-100).reverse(), candles: interval === 'minute' ? t.minutes : t.seconds };
  }
  return {
    apply, column, trending, search, detail, row: mint => tokens.has(mint) ? row(tokens.get(mint)) : null,
    setSolUsd: value => { if (Number.isFinite(value) && value > 0) solUsd = value; }, get solUsd() { return solUsd; },
    setMeta: (mint, meta) => { const t = tokens.get(mint); if (t) t.meta = meta; }, uriOf: mint => tokens.get(mint)?.uri ?? '',
    setIdentity: (mint, { name, symbol, uri }) => { const t = tokens.get(mint); if (t && !t.symbol) Object.assign(t, { name: String(name).slice(0, 64), symbol: String(symbol).slice(0, 16), uri: String(uri).slice(0, 300) }); },
    unnamed: (limit = 20) => { const out = []; for (const t of tokens.values()) { if (!t.symbol && t.lastTradeAt) out.push(t); } return out.sort((a, b) => b.volume - a.volume).slice(0, limit).map(t => t.mint); },
    onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    get stats() { return { tokens: tokens.size, events, lastSlot, solUsd }; },
  };
}
