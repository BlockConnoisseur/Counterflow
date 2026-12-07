import { address, type Address } from '@solana/kit';
import { checkedAmount } from '../../../packages/protocol/fees.ts';
import { decodeActiveProfile, deriveNativeMarketAccounts, type NativeMarketAccounts } from '../../../packages/solana/native-market.ts';
import { verifyNativeDeployment, validateNativeConfiguration, type NativeLocalConfiguration } from '../../../packages/solana/native-client.ts';
import { decodeHolderClaim, decodeNativeRewards, decodeRewardEpoch, deriveHolderClaim, deriveRewardEpoch, verifyHolderProof } from '../../../packages/solana/native-rewards.ts';
import { nativeData, type IndexedMarket } from './native-data.ts';

export interface RewardMarketConfig { baseMint: Address; quoteMint: Address; symbol: string; quoteSymbol: string;
  epochs: { endSlot: string; proofPath: string }[] }
export interface RewardConfiguration { version: 1; enabled: boolean; deployment?: NativeLocalConfiguration; markets: RewardMarketConfig[];
  /** Set when the archive was stale or unreachable and only the configured markets are listed (no reward history). */
  archiveUnavailable?: boolean }
export interface HolderDistribution { endSlot: bigint; startSlot: bigint; quote: bigint; base: bigint; claimed: boolean;
  proof: Uint8Array[]; proofAvailable: boolean; sourceHash: string; publishedQuote: bigint; publishedBase: bigint }
export interface RewardMarket { config: RewardMarketConfig; accounts: NativeMarketAccounts;
  rewards: ReturnType<typeof decodeNativeRewards>; distributions: HolderDistribution[]; activeProfile: boolean; slot: bigint }
const hex = (bytes: Uint8Array) => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
function bytes(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f\d]{64}$/i.test(value)) throw new Error('Distribution contains an invalid proof digest.');
  return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
}
function raw(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) throw new Error('Distribution contains an invalid amount.');
  return checkedAmount(BigInt(value));
}
export async function readHolderAllocation(archive: unknown, market: Address, endSlot: bigint, owner: Address,
  distribution: { root: Uint8Array; sourceHash: Uint8Array }) {
  if (!archive || typeof archive !== 'object') throw new Error('Invalid reward proof archive.');
  const data = archive as Record<string, unknown>;
  if (data.market !== market || data.endSlot !== String(endSlot) || data.root !== hex(distribution.root) ||
      data.sourceHash !== hex(distribution.sourceHash) || !Array.isArray(data.claims)) throw new Error('Published reward data does not match its on-chain commitment.');
  if (data.claims.some(entry => !entry || typeof entry !== 'object')) throw new Error('Invalid holder entry in proof archive.');
  const matching = (data.claims as Record<string, unknown>[]).filter(entry => entry.owner === owner);
  if (matching.length > 1) throw new Error('Distribution contains duplicate wallet allocations.');
  if (!matching.length) return { quote: 0n, base: 0n, proof: [] as Uint8Array[], proofAvailable: false };
  const entry = matching[0], quote = raw(entry.quote), base = raw(entry.base);
  if (!Array.isArray(entry.proof) || entry.proof.length > 20) throw new Error('Unsupported reward proof.');
  const proof = entry.proof.map(bytes);
  if (!await verifyHolderProof(market, endSlot, owner, quote, base, proof, distribution.root)) throw new Error('The holder proof does not match the published root. Do not sign.');
  return { quote, base, proof, proofAvailable: true };
}
async function json(path: string, signal: AbortSignal) {
  const response = await fetch(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), cache: 'no-store', credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw new Error('Reward data could not load. Refresh to retry.');
  const text = await response.text();
  if (text.length > 2_000_000) throw new Error('Reward data exceeds the supported size.');
  try { return JSON.parse(text); } catch { throw new Error('Reward data is not valid. Verify the local distribution configuration.'); }
}
/**
 * Loads the deployment and its markets. Claims need the complete, current archive (`requireArchive`).
 * Transfers and trades read balances from the chain itself, so they may continue on the configured
 * markets while the archive catches up; the result then says so in `archiveUnavailable`.
 */
export async function loadRewardConfiguration(signal: AbortSignal, { requireArchive = true }: { requireArchive?: boolean } = {}): Promise<RewardConfiguration> {
  const value = await json('/native-deployment.json', signal);
  if (value?.version !== 1 || typeof value.enabled !== 'boolean' || !Array.isArray(value.markets) || value.markets.length > 40) throw new Error('Invalid native reward deployment configuration.');
  if (!value.enabled) return { version: 1, enabled: false, markets: [] };
  validateNativeConfiguration(value.deployment);
  const seen = new Set<string>();
  const markets: RewardMarketConfig[] = value.markets.map((market: RewardMarketConfig) => {
    const baseMint = address(market.baseMint), quoteMint = address(market.quoteMint), key = baseMint + quoteMint;
    if (seen.has(key) || typeof market.symbol !== 'string' || !market.symbol.length || market.symbol.length > 20 ||
        typeof market.quoteSymbol !== 'string' || !market.quoteSymbol.length || market.quoteSymbol.length > 20 ||
        !Array.isArray(market.epochs) || market.epochs.length > 100) throw new Error('Invalid or duplicate reward market.');
    seen.add(key);
    const ends = new Set<string>();
    for (const epoch of market.epochs) {
      raw(epoch.endSlot);
      if (ends.has(epoch.endSlot) || !/^\/local-rewards\/[a-zA-Z0-9_-]+\.json$/.test(epoch.proofPath)) throw new Error('Invalid or duplicate reward period.');
      ends.add(epoch.endSlot);
    }
    return { ...market, baseMint, quoteMint };
  });
  let archiveUnavailable = false;
  if (value.indexer?.enabled) {
    const merge = async () => {
      const indexed = await nativeData<IndexedMarket[]>('/markets?limit=200', signal);
      if (!indexed.complete || indexed.freshness !== 'current' || indexed.source.genesis !== value.deployment.genesis || !Array.isArray(indexed.data)) throw new Error('Native archive is not current or does not match this deployment. Wait for indexing before loading rewards.');
      if (indexed.nextCursor != null) throw new Error('Native archive exceeds the supported workspace size. Configure a smaller market set before continuing.');
      for (const item of indexed.data) {
        const baseMint = address(item.baseMint), quoteMint = address(item.quoteMint);
        const periods = await nativeData<Array<{ end: string }>>('/markets/' + address(item.market) + '/epochs?limit=100', signal);
        if (!periods.complete || periods.source.genesis !== value.deployment.genesis || !Array.isArray(periods.data) || periods.nextCursor != null) throw new Error('The complete finalized rewards history is required before claiming.');
        const epochs = periods.data.map(period => { raw(period.end); return { endSlot: period.end, proofPath: '/api/native/v1/markets/' + item.market + '/epochs/' + period.end + '/proof' }; });
        const existing = markets.find(market => market.baseMint === baseMint && market.quoteMint === quoteMint);
        if (existing) existing.epochs = epochs;
        else markets.push({ baseMint, quoteMint, symbol: item.symbol || baseMint.slice(0, 4), quoteSymbol: item.quoteSymbol || 'quote tokens', epochs });
      }
    };
    const configured = markets.map(market => ({ ...market, epochs: [...market.epochs] }));
    try { await merge(); }
    catch (issue) {
      if (requireArchive || signal.aborted) throw issue;
      markets.splice(0, markets.length, ...configured); archiveUnavailable = true;
    }
  }
  return { version: 1, enabled: true, deployment: value.deployment, markets, ...(archiveUnavailable ? { archiveUnavailable } : {}) };
}
export async function loadRewardMarkets(configuration: RewardConfiguration, owner: Address, signal: AbortSignal): Promise<RewardMarket[]> {
  if (!configuration.enabled || !configuration.deployment) return [];
  const rpc = await verifyNativeDeployment(configuration.deployment, signal);
  return Promise.all(configuration.markets.map(async config => {
    const accounts = await deriveNativeMarketAccounts(owner, config.baseMint, config.quoteMint);
    const market = await rpc.account(accounts.market, undefined, signal);
    if (!market) throw new Error(`${config.symbol}: native market was not found. Verify the deployment before claiming.`);
    const rewards = decodeNativeRewards(accounts, market);
    const profile = await rpc.account(accounts.profile, market.slot, signal);
    let activeProfile = false;
    if (profile) { decodeActiveProfile(accounts, profile); activeProfile = true; }
    const distributions = await Promise.all(config.epochs.map(async period => {
      const endSlot = raw(period.endSlot), epoch = await deriveRewardEpoch(accounts.market, endSlot);
      const epochAccount = await rpc.account(epoch, market.slot, signal);
      if (!epochAccount) throw new Error(`${config.symbol}: distribution has not been published. Refresh later.`);
      const distribution = decodeRewardEpoch(accounts.market, epoch, endSlot, epochAccount);
      const response = await json(period.proofPath, signal);
      if (period.proofPath.startsWith('/api/native/') && (response.source?.genesis !== configuration.deployment!.genesis || !response.complete || response.commitment !== 'finalized')) throw new Error('Reward proof source is not current and finalized for this deployment.');
      const archive = period.proofPath.startsWith('/api/native/') ? response.data : response;
      const allocation = archive === null && period.proofPath.startsWith('/api/native/')
        ? { quote: 0n, base: 0n, proof: [] as Uint8Array[], proofAvailable: false }
        : await readHolderAllocation(archive, accounts.market, endSlot, owner, distribution);
      const { proof, proofAvailable } = allocation;
      let { quote, base } = allocation;
      const receipt = await deriveHolderClaim(epoch, owner), claimedAccount = await rpc.account(receipt, epochAccount.slot, signal);
      if (claimedAccount) {
        const paid = decodeHolderClaim(epoch, owner, receipt, claimedAccount);
        if (proofAvailable && (paid.quote !== quote || paid.base !== base)) throw new Error('Claim history conflicts with the distribution. Refresh before continuing.');
        if (!proofAvailable) { quote = paid.quote; base = paid.base; }
      }
      return { endSlot, startSlot: distribution.startSlot, quote, base, proof, proofAvailable, claimed: !!claimedAccount,
        sourceHash: hex(distribution.sourceHash), publishedQuote: distribution.totals.quote, publishedBase: distribution.totals.base };
    }));
    return { config, accounts, rewards, distributions, activeProfile, slot: market.slot };
  }));
}

export function rewardAmount(amount: bigint) {
  const whole = amount / 1_000_000n, fraction = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return whole.toLocaleString('en-US') + (fraction ? '.' + fraction : '');
}
