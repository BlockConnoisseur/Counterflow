// Live launchpad feed: subscribes to program logs, keeps market state, serves a read-only HTTP + SSE API.
import { createServer } from 'node:http';
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';
import { makeDecoder, programDataLines } from './borsh.mjs';
import { createFeedState, PUMP, PUMP_AMM } from './state.mjs';

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const IMAGE_HOSTS = new Set(['gateway.pinata.cloud', 'arweave.net', 'gateway.irys.xyz']);
// Public gateways throttle servers; production should set a dedicated gateway.
const GATEWAY = (process.env.COUNTERFLOW_IPFS_GATEWAY ?? 'https://gateway.pinata.cloud').replace(/\/$/, '');

// Only fetch creator-supplied URLs through known public gateways (no arbitrary hosts: SSRF and IP leaks).
export function safeUrl(value) {
  try {
    const url = new URL(String(value));
    const cid = /\/ipfs\/([A-Za-z0-9]{20,120})(\/[\w.-]*)?$/.exec(url.pathname);
    if (cid) return GATEWAY + '/ipfs/' + cid[1] + (cid[2] ?? '');
    if (url.protocol === 'https:' && IMAGE_HOSTS.has(url.hostname) && !url.username && !url.port) return url.href;
  } catch {}
  return null;
}
const link = value => { try { const url = new URL(String(value)); return url.protocol === 'https:' ? url.href.slice(0, 200) : null; } catch { return null; } };

export function subscribe({ url, programs, onLogs, onStatus = () => {} }) {
  let socket, closed = false, delay = 1000;
  const open = () => {
    socket = new WebSocket(url);
    socket.onopen = () => { delay = 1000; onStatus('live'); programs.forEach((program, i) => socket.send(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'logsSubscribe', params: [{ mentions: [program] }, { commitment: 'confirmed' }] }))); };
    socket.onmessage = message => { try { const body = JSON.parse(message.data); const value = body.params?.result?.value; if (value && !value.err) onLogs(value, body.params.result.context?.slot ?? 0); } catch {} };
    socket.onclose = () => { onStatus('reconnecting'); if (!closed) setTimeout(open, delay = Math.min(delay * 2, 30_000)); };
    socket.onerror = () => socket.close();
  };
  open();
  return () => { closed = true; socket?.close(); };
}

export function createFeed({ pumpIdl, ammIdl, rpcHttp, fetchImpl = fetch }) {
  const state = createFeedState();
  const decoders = [[PUMP, makeDecoder(pumpIdl)], [PUMP_AMM, makeDecoder(ammIdl)]];
  let status = 'starting';
  function ingest(value, slot) {
    for (const [program, decode] of decoders) for (const bytes of programDataLines(value.logs, program)) {
      const event = decode(bytes); if (event) state.apply(event, { slot, signature: value.signature });
    }
  }
  const metaQueue = new Set(), metaDone = new Set(); let metaActive = 0;
  function wantMeta(mint) { if (!metaDone.has(mint) && metaQueue.size < 500) metaQueue.add(mint); pumpMeta(); }
  function pumpMeta() {
    while (metaActive < 4 && metaQueue.size) {
      const mint = metaQueue.values().next().value; metaQueue.delete(mint); metaDone.add(mint);
      const uri = safeUrl(state.uriOf(mint)); if (!uri) continue;
      metaActive++;
      fetchImpl(uri, { signal: AbortSignal.timeout(12_000), redirect: 'error' }).then(async response => {
        if (!response.ok || Number(response.headers.get('content-length') ?? 0) > 65_536) return;
        const text = await response.text(); if (text.length > 65_536) return;
        const body = JSON.parse(text);
        state.setMeta(mint, { image: safeUrl(body.image), twitter: link(body.twitter), website: link(body.website), telegram: link(body.telegram) });
      }).catch(() => {}).finally(() => { metaActive--; pumpMeta(); });
    }
  }
  async function refreshSol() {
    try {
      const r = await fetchImpl('https://lite-api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112', { signal: AbortSignal.timeout(5000) });
      const body = await r.json(); state.setSolUsd(Number(body?.So11111111111111111111111111111111111111112?.usdPrice));
    } catch {}
  }
  const holderCache = new Map();
  async function rpc(method, params) {
    const r = await fetchImpl(rpcHttp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(8000) });
    const body = await r.json(); if (body.error) throw new Error('RPC ' + method + ' failed'); return body.result;
  }
  async function holders(mint) {
    const cached = holderCache.get(mint); if (cached && Date.now() - cached.at < 15_000) return cached.value;
    const [largest, supply] = await Promise.all([rpc('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]), rpc('getTokenSupply', [mint, { commitment: 'confirmed' }])]);
    const accounts = largest.value.slice(0, 20);
    const owners = accounts.length ? await rpc('getMultipleAccounts', [accounts.map(a => a.address), { encoding: 'jsonParsed', commitment: 'confirmed' }]) : { value: [] };
    const total = Number(supply.value.uiAmount) || 1;
    const value = accounts.map((a, i) => ({ account: a.address, owner: owners.value[i]?.data?.parsed?.info?.owner ?? null, amount: Number(a.uiAmount), share: Number(a.uiAmount) / total }));
    holderCache.set(mint, { at: Date.now(), value }); if (holderCache.size > 500) holderCache.delete(holderCache.keys().next().value);
    return value;
  }
  // Name, symbol and URI for tokens whose create event this feed did not see: Token-2022 metadata, else Metaplex.
  const METAPLEX = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
  const tried = new Set();
  const clean = s => s.replace(/\u0000+$/g, '').trim();
  function borshString(buf, at) { const len = buf.readUInt32LE(at); if (len > 400) throw new RangeError('bad string'); return [clean(buf.subarray(at + 4, at + 4 + len).toString('utf8')), at + 4 + len]; }
  async function identify(mint) {
    const info = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    const ext = info?.value?.data?.parsed?.info?.extensions?.find(e => e.extension === 'tokenMetadata')?.state;
    if (ext?.symbol) return { name: ext.name, symbol: ext.symbol, uri: ext.uri };
    const encode = getAddressEncoder().encode;
    const [pda] = await getProgramDerivedAddress({ programAddress: address(METAPLEX), seeds: ['metadata', encode(address(METAPLEX)), encode(address(mint))] });
    const meta = await rpc('getAccountInfo', [pda, { encoding: 'base64', commitment: 'confirmed' }]);
    if (!meta?.value) return null;
    const buf = Buffer.from(meta.value.data[0], 'base64');
    const [name, a] = borshString(buf, 65); const [symbol, b] = borshString(buf, a); const [uri] = borshString(buf, b);
    return symbol ? { name, symbol, uri } : null;
  }
  async function nameUnknown() {
    for (const mint of state.unnamed(10)) {
      if (tried.has(mint)) continue; tried.add(mint);
      try { const id = await identify(mint); if (id) state.setIdentity(mint, id); } catch {}
    }
    if (tried.size > 20_000) tried.clear();
  }
  return { state, ingest, nameUnknown, wantMeta, refreshSol, holders, get status() { return status; }, set status(value) { status = value; } };
}

export function createFeedApi(feed) {
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(body)); };
  const columns = () => { const out = { new: feed.state.column('new', { limit: 50 }), final: feed.state.column('final', { limit: 50 }), migrated: feed.state.column('migrated', { limit: 50 }) };
    for (const rows of Object.values(out)) for (const r of rows) if (!r.meta) feed.wantMeta(r.mint); return out; };
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local'); const path = url.pathname;
    if (req.method !== 'GET') return send(res, 405, { error: 'Read only.' });
    try {
      if (path === '/api/feed/v1/status') return send(res, 200, { status: feed.status, ...feed.state.stats });
      if (path === '/api/feed/v1/columns') return send(res, 200, { status: feed.status, solUsd: feed.state.solUsd, ...columns() });
      if (path === '/api/feed/v1/trending') return send(res, 200, { rows: feed.state.trending({ windowMs: Math.min(3_600_000, Math.max(60_000, Number(url.searchParams.get('window')) || 300_000)) }) });
      if (path === '/api/feed/v1/search') return send(res, 200, { rows: feed.state.search(url.searchParams.get('q') ?? '') });
      if (path === '/api/feed/v1/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        const tick = () => res.write('data: ' + JSON.stringify({ status: feed.status, solUsd: feed.state.solUsd, ...columns() }) + '\n\n');
        tick(); const timer = setInterval(tick, 1000); req.on('close', () => clearInterval(timer)); return;
      }
      const match = /^\/api\/feed\/v1\/token\/([^/]+)(\/holders|\/stream)?$/.exec(path);
      if (match && MINT.test(match[1])) {
        const mint = match[1];
        if (match[2] === '/holders') return send(res, 200, { rows: await feed.holders(mint) });
        if (match[2] === '/stream') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          let pending = false;
          const push = () => { pending = false; const d = feed.state.detail(mint); if (d) res.write('data: ' + JSON.stringify({ ...d, trades: d.trades.slice(0, 20), candles: d.candles.slice(-2) }) + '\n\n'); };
          const off = feed.state.onChange(changed => { if (changed === mint && !pending) { pending = true; setTimeout(push, 250); } });
          const keep = setInterval(() => res.write(': keep\n\n'), 15_000);
          req.on('close', () => { off(); clearInterval(keep); }); return;
        }
        const detail = feed.state.detail(mint, url.searchParams.get('interval') === 'minute' ? 'minute' : 'second');
        if (!detail) return send(res, 404, { error: 'Not seen by this feed yet.' });
        if (!detail.meta) feed.wantMeta(mint);
        return send(res, 200, { ...detail, solUsd: feed.state.solUsd });
      }
      send(res, 404, { error: 'Unknown route.' });
    } catch (error) { send(res, 502, { error: error instanceof Error ? error.message : 'Upstream failed.' }); }
  });
}
