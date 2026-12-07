import { chainForGenesis, LOCAL_CHAIN, type SolanaChain } from '../../../packages/solana/native-transaction.ts';

let pending: Promise<SolanaChain> | undefined;

/**
 * The Wallet Standard chain of the configured native deployment, derived from its genesis.
 * Signing still re-verifies genesis and program pins; this only tells wallets which cluster to use.
 * If the configuration cannot be read, it stays on localnet, so public-cluster signing remains unavailable.
 */
export function deploymentChain(): Promise<SolanaChain> {
  pending ??= fetch('/native-deployment.json', { cache: 'no-store' })
    .then(response => response.ok ? response.json() : null)
    .then(value => typeof value?.deployment?.genesis === 'string' ? chainForGenesis(value.deployment.genesis) : LOCAL_CHAIN)
    .catch(() => LOCAL_CHAIN);
  return pending;
}
