import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createFinalizedRpc, validateConfiguration } from '../../packages/indexer/source.mjs';
import { openIndexerStore, createIngester } from '../../packages/indexer/store.mjs';
import { createNativeApi, createRateLimiter } from '../../packages/indexer/api.mjs';
import { buildRewardProposal } from '../../packages/indexer/rewards.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => { const index = args.indexOf(name); return index === -1 ? fallback : args[index + 1]; };
const path = resolve(option('--config', 'apps/web/public/native-deployment.json'));
const base = JSON.parse(await readFile(path, 'utf8'));
const config = validateConfiguration(base.enabled && base.indexer?.enabled ? { ...base, anchor: base.indexer.anchor } : { version: 1, enabled: false });
let store, ingester, timer, server;
if (config.enabled) {
  store = await openIndexerStore(resolve(option('--data', '.counterflow-indexer')), config);
  ingester = createIngester(store, createFinalizedRpc(config));
  // Epoch preparation needs a caught-up archive first; the API serves status while it catches up.
  if (args.includes('--build-epoch')) try { await ingester.tick(); } catch (error) { console.error(`Native ingestion paused: ${error.message}`); }
}
if (args.includes('--build-epoch')) {
  try {
    if (!store || store.blocked || ingester.status.error || ingester.status.tip !== store.state.lastSlot) throw new Error('A verified, fully caught-up native archive is required to prepare a reward epoch.');
    const i = args.indexOf('--build-epoch');
    const result = await buildRewardProposal(store, args[i + 1], args[i + 2]);
    console.log(`Unsigned reward proposal written to ${result.path}. No transaction was signed or published.`);
  } finally { await store?.close(); }
} else {
  const port = Number(option('--port', '8788'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Choose a loopback API port from 1024 through 65535.');
  // Loopback by default. `--host 0.0.0.0 --behind-proxy` is for a container behind a TLS reverse proxy
  // that sets X-Forwarded-For; the API remains read-only and rate limited per client.
  const host = option('--host', '127.0.0.1'), behindProxy = args.includes('--behind-proxy');
  if (host !== '127.0.0.1' && !behindProxy) throw new Error('Non-loopback binding requires --behind-proxy.');
  const clientKey = behindProxy ? request => String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() || 'unknown' : undefined;
  server = createNativeApi({ store, ingester, rateLimit: createRateLimiter({ limit: Number(option('--rate-limit', '120')) }), ...(clientKey ? { clientKey } : {}) });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  console.log(`Native read API http://${host}:${port}/api/native/v1/status (${config.enabled ? 'finalized ingestion' : 'disabled until configured'}).`);
  if (ingester) void ingester.tick().catch(error => console.error(`Native ingestion paused: ${error.message}`));
  if (ingester) timer = setInterval(() => { void ingester.tick().catch(error => console.error(`Native ingestion paused: ${error.message}`)); }, 5_000);
  let closing = false;
  const close = async () => {
    if (closing) return; closing = true; clearInterval(timer); server.close();
    // An in-flight bounded batch must finish before releasing its writer lock.
    while (ingester?.status.busy) await new Promise(resolve => setTimeout(resolve, 25));
    await store?.close(); process.exit(0);
  };
  process.on('SIGINT', close); process.on('SIGTERM', close);
}
