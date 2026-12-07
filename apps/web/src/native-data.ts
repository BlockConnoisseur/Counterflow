import { useEffect, useState } from 'react';
import type { Address } from '@solana/kit';
import type { CurveState } from '../../../packages/protocol/curve.ts';
import { VAULT_PROGRAM_ID } from '../../../packages/solana/program-identities.ts';
import { chainForGenesis } from '../../../packages/solana/native-transaction.ts';
export interface NativeEnvelope<T> { schemaVersion: 1; cluster: 'localnet' | 'devnet' | 'testnet' | 'mainnet'; commitment: 'finalized'; observedSlot: string | null; indexedAt: string | null; freshness: 'disabled' | 'current' | 'stale' | 'blocked'; complete: boolean; source: { genesis: string | null; program: string; coverageStartSlot: string | null; reason: string | null }; data: T; nextCursor?: string | null }
export interface IndexedMarket { supply: string; market: Address; creator: Address; baseMint: Address; quoteMint: Address; symbol: string | null; quoteSymbol: string | null; name?: string; phase: 'curve' | 'ready' | 'amm'; progress: number; creationSlot: string; creationSignature: string; tradeCount: number; volumeQuote: string; state: { [K in keyof CurveState]: CurveState[K] extends bigint ? string : CurveState[K] }; creatorClaimable: { quote: string; base: string };
  /** True only when the creator signed an ML-DSA attestation; an Ed25519-only launch is not verified. */
  creatorVerified?: boolean }
export interface PendingUpgrade { action: 'upgrade' | 'finalize'; target: Address; buffer: Address; bufferHash: string; dueSlot: string | null; approvalCount?: number; signature: string; slot: string }
export interface IndexedTrade { id: string; signature: string; market: string; owner: string; side: 'buy' | 'sell'; input: string; output: string; baseAmount: string; quoteAmount: string; fee: string; slot: string; timestamp: string | null }
export interface IndexedHolding { market: string; mint: string; owner: string; custody: string; balance: string; decimals: number; eligible: boolean; eligibilityReason: string }
export interface IndexedCandle { time: number; open: string; high: string; low: string; close: string; volumeQuote: string }
export async function nativeData<T>(path: string, signal: AbortSignal): Promise<NativeEnvelope<T>> {
  if (!/^\/[a-zA-Z\d/?=&_%+.-]+$/.test(path)) throw new Error('Invalid native data path.');
  const response = await fetch('/api/native/v1' + path, { signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]), cache: 'no-store', credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw new Error(response.status === 404 ? 'No finalized native record was found. Wait for indexing or check the address.' : 'The native indexer could not serve this request. Check its status and retry.');
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('The native data service is unavailable. Start the indexer and check the local API connection, then retry.');
  const body = await response.text();
  if (body.length > 4_000_000) throw new Error('Native response is too large. Request a smaller page.');
  let value;
  try { value = JSON.parse(body); } catch { throw new Error('The native data service returned an unreadable response. Retry after checking its status.'); }
  if (value?.schemaVersion !== 1 || !['localnet', 'devnet', 'testnet', 'mainnet'].includes(value.cluster) || (value.source?.genesis && value.cluster !== clusterOf(value.source.genesis)) || value.commitment !== 'finalized' || value.source?.program !== VAULT_PROGRAM_ID || !['disabled', 'current', 'stale', 'blocked'].includes(value.freshness) || typeof value.complete !== 'boolean') throw new Error('Native source identity is invalid. Refresh after checking indexer configuration.');
  return value;
}
const clusterOf = (genesis: string) => chainForGenesis(genesis).slice('solana:'.length);
export function useNativeData<T>(path: string) {
  const [data, setData] = useState<NativeEnvelope<T>>(), [error, setError] = useState(''), [loading, setLoading] = useState(true), [revision, setRevision] = useState(0);
  useEffect(() => {
    const abort = new AbortController(); let pending = false;
    setData(undefined); setError(''); setLoading(true);
    async function refresh() {
      if (pending || document.hidden) return; pending = true;
      try { const next = await nativeData<T>(path, abort.signal); if (!abort.signal.aborted) { setData(next); setError(''); } }
      catch (error) { if (!abort.signal.aborted) { setError(error instanceof Error ? error.message : 'Native data could not load. Retry after checking the indexer.'); setData(previous => previous ? { ...previous, freshness: 'stale', complete: false } : previous); } }
      finally { pending = false; if (!abort.signal.aborted) setLoading(false); }
    }
    void refresh(); const timer = setInterval(refresh, 15_000); document.addEventListener('visibilitychange', refresh);
    return () => { abort.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [path, revision]);
  return { data, error, loading, refresh: () => setRevision(value => value + 1) };
}
export function indexedAmount(raw: string | undefined, decimals = 6) {
  if (!raw || !/^\d{1,30}$/.test(raw)) return '—';
  const amount = BigInt(raw), scale = 10n ** BigInt(decimals);
  return (amount / scale).toLocaleString('en-US') + (amount % scale ? '.' + (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '') : '');
}
