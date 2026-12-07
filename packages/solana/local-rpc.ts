import {
  assertIsFullySignedTransaction, createSolanaRpcFromTransport, getBase64EncodedWireTransaction,
  getBase64Encoder, getBase64Decoder, getCompiledTransactionMessageDecoder, getTransactionEncoder,
  getSignatureFromTransaction, type Address, type Blockhash, type RpcResponse, type RpcTransport, type Signature, type Transaction, type TransactionMessageBytesBase64,
} from '@solana/kit';
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types';
import { NATIVE_V1_SIZE_LIMIT, STANDARD_SIZE_LIMIT } from './native-transaction.ts';
import type { SolanaTransactionVersion } from '@solana/wallet-standard-features';

const COMMITMENT = 'confirmed';

/**
 * Reviewed public endpoints, keyed by the genesis hash they must report on every call.
 * Devnet only. Mainnet and testnet have no reviewed endpoint and stay refused.
 */
export const REVIEWED_PUBLIC_RPC: Readonly<Record<string, readonly string[]>> = {
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: ['https://api.devnet.solana.com/'],
};

export function createLocalNativeRpc(endpoint: string, genesis: Blockhash, allowedVersions: readonly SolanaTransactionVersion[] = [1]) {
  const url = new URL(endpoint);
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && Boolean(url.port);
  const reviewed = url.protocol === 'https:' && (REVIEWED_PUBLIC_RPC[genesis] ?? []).includes(url.href);
  if ((!loopback && !reviewed) || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Native RPC requires an explicit loopback endpoint or a reviewed public endpoint for this genesis.');
  }

  const transport: RpcTransport = async <T,>({ payload, signal }: Parameters<RpcTransport>[0]) => {
    // Public endpoints rate-limit (HTTP 429). Reads back off and retry; a send is never repeated
    // here, so an uncertain submission is always reconciled by signature instead of resent.
    const isSend = (payload as { method?: string }).method === 'sendTransaction';
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]), credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: stringifyJsonWithBigInts(payload),
      });
      if (response.status !== 429 || isSend || attempt >= 6) break;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
      signal?.throwIfAborted();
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
    /** Resend already-signed bytes unchanged (no new approval, same signature). Errors are ignored. */
    async rebroadcast(wireBase64: string, abortSignal?: AbortSignal) {
      await assertGenesis(abortSignal);
      try {
        await rpc.sendTransaction(wireBase64 as ReturnType<typeof getBase64EncodedWireTransaction>, {
          encoding: 'base64', skipPreflight: false, preflightCommitment: COMMITMENT, maxRetries: 0n,
        }).send({ abortSignal });
      } catch { /* Already processed (preflight refuses it), expired or dropped: reconciliation decides by signature. */ }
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
