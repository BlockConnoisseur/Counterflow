import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { getSignatureFromTransaction, getTransactionDecoder } from '@solana/kit';
import { stringifyJsonWithBigInts } from '@solana/rpc-spec-types';
import { FailedTransactionMetadata } from 'litesvm';

const decoder = getTransactionDecoder();

function transactionError(failure) {
  const error = failure.err();
  if (typeof error === 'number') {
    const name = { 6: 'AlreadyProcessed', 11: 'SignatureFailure' }[error];
    assert.ok(name, `Unexpected fixture transaction error ${error}`);
    return name;
  }
  const inner = error.err();
  const fieldless = {
    1: 'InvalidArgument',
    2: 'InvalidInstructionData',
    3: 'InvalidAccountData',
    7: 'MissingRequiredSignature',
    34: 'InvalidSeeds',
  };
  const value = typeof inner === 'number' ? fieldless[inner] : { Custom: inner.code };
  assert.ok(value, `Unexpected fixture instruction error ${error}`);
  return { InstructionError: [error.index, value] };
}

export async function startRpcFixture(t, vm) {
  const genesis = vm.latestBlockhash();
  const calls = [];
  let dropNextResponse = false;
  const context = () => ({ slot: vm.getClock().slot });
  const server = createServer(async (request, response) => {
    let id = null;
    try {
      const chunks = [];
      for await (const part of request) chunks.push(part);
      const rpcRequest = JSON.parse(Buffer.concat(chunks).toString());
      const { method, params = [] } = rpcRequest;
      id = rpcRequest.id;
      calls.push({ method, params });
      const [input, config] = params;
      let result;
      switch (method) {
        case 'getGenesisHash':
          result = genesis;
          break;
        case 'getLatestBlockhash':
          result = { context: context(), value: { blockhash: vm.latestBlockhash(), lastValidBlockHeight: 150 } };
          break;
        case 'getAccountInfo': {
          const account = vm.getAccount(input);
          result = {
            context: context(),
            value: account.exists ? {
              owner: account.programAddress, lamports: account.lamports, executable: account.executable,
              rentEpoch: 0, space: account.data.length, data: [Buffer.from(account.data).toString('base64'), 'base64'],
            } : null,
          };
          break;
        }
        case 'simulateTransaction': {
          assert.equal(config.encoding, 'base64');
          assert.equal(config.sigVerify, true);
          assert.equal(config.replaceRecentBlockhash, false);
          const simulation = vm.simulateTransaction(decoder.decode(Buffer.from(input, 'base64')));
          const failure = simulation instanceof FailedTransactionMetadata;
          result = { context: context(), value: {
            err: failure ? transactionError(simulation) : null,
            logs: simulation.meta().logs(), unitsConsumed: simulation.meta().computeUnitsConsumed(),
          } };
          break;
        }
        case 'sendTransaction': {
          assert.equal(config.encoding, 'base64');
          assert.equal(config.skipPreflight, false);
          assert.equal(config.minContextSlot, Number(context().slot));
          assert.equal(calls.findLast(call => call.method === 'simulateTransaction').params[0], input);
          const tx = decoder.decode(Buffer.from(input, 'base64'));
          const settled = vm.sendTransaction(tx);
          assert.ok(!(settled instanceof FailedTransactionMetadata), settled.toString());
          if (dropNextResponse) {
            dropNextResponse = false;
            request.socket.destroy();
            return;
          }
          result = getSignatureFromTransaction(tx);
          break;
        }
        case 'getSignatureStatuses': {
          result = { context: context(), value: input.map(signature => {
            const stored = vm.getTransaction(signature);
            return stored && { slot: context().slot, confirmations: 1, confirmationStatus: 'confirmed',
              err: stored instanceof FailedTransactionMetadata ? transactionError(stored) : null };
          }) };
          break;
        }
        default:
          throw new Error(`Unexpected fixture method ${method}`);
      }
      response.end(stringifyJsonWithBigInts({ jsonrpc: '2.0', id, result }));
    } catch (error) {
      response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error) } }));
    }
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return {
    genesis, calls, url: `http://127.0.0.1:${server.address().port}/`,
    loseNextSendResponse() { dropNextResponse = true; },
  };
}
