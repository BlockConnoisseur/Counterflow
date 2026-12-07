import {
  assertIsFullySignedTransaction, createSolanaRpcFromTransport, getBase64EncodedWireTransaction,
  getBase64Encoder, getBase64Decoder, getCompiledTransactionMessageDecoder, getTransactionEncoder,
  getSignatureFromTransaction, type Address, type Blockhash, type RpcResponse, type RpcTransport, type Signature, type Transaction, type TransactionMessageBytesBase64,
} from '@solana/kit';
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types';
import { NATIVE_V1_SIZE_LIMIT, STANDARD_SIZE_LIMIT } from './native-transaction.ts';
import type { SolanaTransactionVersion } from '@solana/wallet-standard-features';

const COMMITMENT = 'confirmed';
const CONNECTION_RETRIES = 2;

export function createLocalNativeRpc(endpoint: string, genesis: Blockhash, allowedVersions: readonly SolanaTransactionVersion[] = [1]) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Native RPC tests require an explicit loopback endpoint.');
  }

  // A pooled keep-alive socket to a restarted node fails before any response arrives. Reads are
  // idempotent, so connection failures (never timeouts, aborts or HTTP errors) are retried a bounded
  // number of times. sendTransaction is never retried: an unknown submission is reconciled by
  // signature status, never by a duplicate send.
  const transport: RpcTransport = async <T,>({ payload, signal }: Parameters<RpcTransport>[0]) => {
    const body = stringifyJsonWithBigInts(payload);
    const retries = (payload as { method?: string }).method === 'sendTransaction' ? 0 : CONNECTION_RETRIES;
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetch(url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]), credentials: 'omit',
          headers: { 'content-type': 'application/json' }, body,
        });
        break;
      } catch (error) {
        if (attempt >= retries || !(error instanceof TypeError) || signal?.aborted) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    if (!response.ok) throw new Error(`Local RPC returned HTTP ${response.status}.`);
    return parseJsonWithBigInts(await response.text()) as RpcResponse<T>;
  };
  const rpc = createSolanaRpcFromTransport(transport);
  const assertGenesis = async (abortSignal?: AbortSignal) => {
    if (await rpc.getGenesisHash().send({ abortSignal }) !== genesis) {
      throw new Error('Local RPC genesis does not match the configured fixture.');
    }
  };

  return {
    async lifetime(abortSignal?: AbortSignal) {
      await assertGenesis(abortSignal);
      return (await rpc.getLatestBlockhash({ commitment: COMMITMENT }).send({ abortSignal })).value;
    },
    async account(address: Address, minContextSlot?: bigint, abortSignal?: AbortSignal, commitment: 'confirmed' | 'finalized' = COMMITMENT) {
      await assertGenesis(abortSignal);
      const response = await rpc.getAccountInfo(address, {
        encoding: 'base64', commitment, minContextSlot,
      }).send({ abortSignal });
      const account = response.value;
      return account && {
        address, programAddress: account.owner, data: getBase64Encoder().encode(account.data[0]),
        slot: response.context.slot, executable: account.executable, lamports: account.lamports,
      };
    },
    async feeForTransaction(transaction: Transaction, abortSignal?: AbortSignal) {
      await assertGenesis(abortSignal);
      const message = getBase64Decoder().decode(transaction.messageBytes) as TransactionMessageBytesBase64;
      return rpc.getFeeForMessage(message, { commitment: COMMITMENT }).send({ abortSignal });
    },
    async rentExemption(size: number, abortSignal?: AbortSignal) {
      if (!Number.isInteger(size) || size < 0 || size > 10_485_760) throw new Error('Invalid account size for the local rent estimate.');
      await assertGenesis(abortSignal);
      return rpc.getMinimumBalanceForRentExemption(BigInt(size), { commitment: COMMITMENT }).send({ abortSignal });
    },
    async balance(owner: Address, abortSignal?: AbortSignal) {
      await assertGenesis(abortSignal);
      return rpc.getBalance(owner, { commitment: COMMITMENT }).send({ abortSignal });
    },
    async submit(transaction: Transaction, abortSignal?: AbortSignal, beforeSend?: () => void) {
      assertIsFullySignedTransaction(transaction);
      const version = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).version;
      if (!allowedVersions.includes(version) || getTransactionEncoder().encode(transaction).length > (version === 1 ? NATIVE_V1_SIZE_LIMIT : STANDARD_SIZE_LIMIT)) {
        throw new Error('This local RPC path requires an explicitly supported transaction envelope.');
      }
      const payload = getBase64EncodedWireTransaction(transaction);
      const signature = getSignatureFromTransaction(transaction);
      await assertGenesis(abortSignal);
      const { value: simulation, context } = await rpc.simulateTransaction(payload, {
        encoding: 'base64', sigVerify: true, replaceRecentBlockhash: false, commitment: COMMITMENT,
      }).send({ abortSignal });
      if (simulation.err !== null) return { status: 'simulation-failed' as const, signature, simulation };
      await assertGenesis(abortSignal);
      beforeSend?.();
      try {
        const received = await rpc.sendTransaction(payload, {
          encoding: 'base64', preflightCommitment: COMMITMENT, skipPreflight: false, maxRetries: 0n,
          minContextSlot: context.slot,
        }).send({ abortSignal });
        if (signature !== received) return { status: 'submission-unknown' as const, signature };
        return { status: 'submitted' as const, signature, simulation };
      } catch {
        // An HTTP failure after submission can leave the same signature in flight.
        // Let the caller check it before deciding whether a new approval is needed.
        return { status: 'submission-unknown' as const, signature };
      }
    },
    async status(signature: Signature, abortSignal?: AbortSignal) {
      await assertGenesis(abortSignal);
      const result = await rpc.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      }).send({ abortSignal });
      return result.value[0];
    },
    async blockHeight(abortSignal?: AbortSignal) {
      await assertGenesis(abortSignal);
      return rpc.getBlockHeight({ commitment: COMMITMENT }).send({ abortSignal });
    },
  };
}
