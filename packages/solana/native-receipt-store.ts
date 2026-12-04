import type { NativeReceipt, NativeReceiptStore } from './native-client.ts';

export const NATIVE_RECEIPT_PREFIX = 'counterflow.native-receipt.v2.';
export const LEGACY_RECEIPTS_KEY = 'counterflow.native-receipts.v1';
const terminal = new Set(['finalized', 'failed', 'expired', 'simulation-failed', 'not-submitted']);
const statuses = new Set(['submitting', 'submission-unknown', 'submitted', 'processed', 'confirmed', ...terminal]);

export function retainNativeReceiptHistory(receipts: NativeReceipt[]): NativeReceipt[] {
  let completed = 0;
  return receipts.sort((a, b) => b.createdAt - a.createdAt).filter(receipt => !terminal.has(receipt.status) || completed++ < 30);
}

/** Finality cannot be replaced by an older tab's pending observation. */
export function preferNativeReceipt(previous: NativeReceipt, incoming: NativeReceipt): NativeReceipt {
  if (previous.status === 'finalized') return previous;
  if (incoming.status === 'finalized') return incoming;
  const previousTime = previous.checkedAt ?? previous.createdAt;
  const incomingTime = incoming.checkedAt ?? incoming.createdAt;
  if (previousTime !== incomingTime) return incomingTime > previousTime ? incoming : previous;
  const rank = { submitting: 0, 'submission-unknown': 1, submitted: 2, processed: 3, confirmed: 4,
    'not-submitted': 5, 'simulation-failed': 5, expired: 6, failed: 7, finalized: 8 };
  return rank[incoming.status] >= rank[previous.status] ? incoming : previous;
}

/** Separate signature/status keys prevent concurrent tabs from replacing another receipt's history. */
export function createBrowserNativeReceiptStore(storage: Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>): NativeReceiptStore {
  return {
    load() {
      const receipts: NativeReceipt[] = [];
      const read = (key: string) => {
        try { return JSON.parse(storage.getItem(key) ?? 'null'); } catch { return null; }
      };
      const legacy = read(LEGACY_RECEIPTS_KEY);
      if (Array.isArray(legacy)) receipts.push(...legacy);
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(NATIVE_RECEIPT_PREFIX)) {
          const receipt = read(key);
          if (receipt && typeof receipt === 'object') receipts.push(receipt);
        }
      }
      return receipts;
    },
    save(receipts) {
      const merged = new Map<string, NativeReceipt>();
      for (const receipt of [...this.load(), ...receipts]) {
        if (!receipt || typeof receipt.signature !== 'string' || !statuses.has(receipt.status) || !Number.isFinite(receipt.createdAt)) continue;
        const previous = merged.get(receipt.signature);
        merged.set(receipt.signature, previous ? preferNativeReceipt(previous, receipt) : receipt);
      }
      const retained = new Set<string>(retainNativeReceiptHistory([...merged.values()]).map(receipt => receipt.signature));
      const dropped = new Set([...merged.keys()].filter(signature => !retained.has(signature)));
      const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
      for (const key of keys) {
        if (key?.startsWith(NATIVE_RECEIPT_PREFIX) && dropped.has(key.slice(NATIVE_RECEIPT_PREFIX.length).split('.')[0])) storage.removeItem(key);
      }
      for (const receipt of receipts) {
        if (!retained.has(receipt.signature)) continue;
        const key = NATIVE_RECEIPT_PREFIX + receipt.signature + '.' + receipt.status;
        const serialized = JSON.stringify(receipt);
        if (storage.getItem(key) === serialized) continue;
        storage.setItem(key, serialized);
        if (storage.getItem(key) !== serialized) throw new Error('Receipt storage verification failed.');
      }
    },
  };
}
