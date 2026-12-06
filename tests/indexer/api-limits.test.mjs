import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeApi, createRateLimiter } from '../../packages/indexer/api.mjs';

test('rate limiter allows a window budget per client, then resets', () => {
  let t = 0; const allow = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t });
  assert.deepEqual([allow('a'), allow('a'), allow('a'), allow('b')], [true, true, false, true]);
  t = 1000; assert.equal(allow('a'), true);
});

test('API serves liveness and returns 429 beyond the client budget', async () => {
  const server = createNativeApi({ rateLimit: createRateLimiter({ limit: 1 }) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/api/native/v1/status`)).status, 200);
    const limited = await fetch(`${base}/api/native/v1/status`);
    assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '60');
    assert.equal((await fetch(`${base}/healthz`)).status, 200, 'liveness is not rate limited');
  } finally { server.closeAllConnections(); server.close(); }
});
