// Runs the live feed on loopback. RPC defaults to the public mainnet endpoint (read only, rate limited).
import { readFile } from 'node:fs/promises';
import { createFeed, createFeedApi, subscribe } from '../../packages/feed/server.mjs';
import { PUMP, PUMP_AMM } from '../../packages/feed/state.mjs';
const option = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const rpcHttp = option('--rpc', process.env.COUNTERFLOW_FEED_RPC ?? 'https://api.mainnet-beta.solana.com');
const rpcWs = option('--ws', process.env.COUNTERFLOW_FEED_WS ?? rpcHttp.replace(/^http/, 'ws'));
const port = Number(option('--port', '8789'));
const load = async file => JSON.parse(await readFile(new URL('../../packages/feed/idl/' + file, import.meta.url), 'utf8'));
let pumpIdl, ammIdl;
try { [pumpIdl, ammIdl] = await Promise.all(['pump.json', 'pump_amm.json'].map(load)); }
catch { console.error('Run `node scripts/feed/fetch-idl.mjs` first.'); process.exit(1); }
const feed = createFeed({ pumpIdl, ammIdl, rpcHttp });
void feed.refreshSol(); setInterval(() => void feed.refreshSol(), 30_000);
setInterval(() => void feed.nameUnknown(), 4_000);
subscribe({ url: rpcWs, programs: [PUMP, PUMP_AMM], onLogs: feed.ingest, onStatus: s => { feed.status = s; } });
createFeedApi(feed).listen(port, '127.0.0.1', () => console.log(`Feed API http://127.0.0.1:${port}/api/feed/v1/status`));
