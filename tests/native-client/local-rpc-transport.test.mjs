// Transport resilience for the loopback native RPC client: a read whose connection drops before any
// response (for example a pooled socket to a restarted validator) is retried a bounded number of
// times; HTTP errors and sendTransaction are never retried (the no-duplicate-send guarantee is
// covered through the real submit path in native-wallet-flow.test.mjs). Source: connected-flow
// interrupted submission and restart (priority 2).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';

const GENESIS = 'GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC';
const BLOCKHASH = '4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn';

async function serve(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}
function answer(request, response) {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', () => {
    const { id, method } = JSON.parse(body);
    const result = method === 'getGenesisHash' ? GENESIS : { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 150 } };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
}

test('a connection dropped before any response is retried and succeeds', async () => {
  let requests = 0;
  const { server, url } = await serve((request, response) => {
    requests++;
    if (requests === 1) { request.socket.destroy(); return; }
    answer(request, response);
  });
  try {
    const life = await createLocalNativeRpc(url, GENESIS).lifetime();
    assert.equal(life.blockhash, BLOCKHASH);
    assert.equal(requests, 3, 'one dropped request, then genesis check and blockhash');
  } finally { server.close(); }
});

test('connection retries are bounded', async () => {
  let requests = 0;
  const { server, url } = await serve(request => { requests++; request.socket.destroy(); });
  try {
    await assert.rejects(createLocalNativeRpc(url, GENESIS).lifetime(), TypeError);
    assert.equal(requests, 3, 'first attempt plus two retries');
  } finally { server.close(); }
});

test('HTTP errors are not retried', async () => {
  let requests = 0;
  const { server, url } = await serve((request, response) => { requests++; response.statusCode = 503; response.end(); });
  try {
    await assert.rejects(createLocalNativeRpc(url, GENESIS).lifetime(), /HTTP 503/);
    assert.equal(requests, 1);
  } finally { server.close(); }
});
