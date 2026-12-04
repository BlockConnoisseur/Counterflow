export interface NativeIntent {
  operation: 'transfer' | 'swap' | 'withdraw' | 'curveBuy' | 'curveSell' | 'ammBuy' | 'ammSell';
  deployment: Uint8Array;
  program: Uint8Array;
  owner: Uint8Array;
  profile: Uint8Array;
  source: Uint8Array;
  destination: Uint8Array;
  inputMint: Uint8Array;
  outputMint: Uint8Array;
  market: Uint8Array;
  epoch: bigint;
  nonce: bigint;
  expirySlot: bigint;
  maxInput: bigint;
  minOutput: bigint;
  maxFee: bigint;
}

const DOMAIN = new TextEncoder().encode('counterflow.intent');
const OPERATIONS = {
  transfer: 1,
  swap: 2,
  withdraw: 3,
  curveBuy: 4,
  curveSell: 5,
  ammBuy: 6,
  ammSell: 7,
} as const;
const MAX_U64 = (1n << 64n) - 1n;

/** Fixed-width wire format paired with the native Rust authorization kernel. */
export function encodeNativeIntent(intent: NativeIntent) {
  const ids = [intent.deployment, intent.program, intent.owner, intent.profile, intent.source,
    intent.destination, intent.inputMint, intent.outputMint, intent.market];
  const numbers = [intent.epoch, intent.nonce, intent.expirySlot, intent.maxInput, intent.minOutput, intent.maxFee];
  const operation = Object.hasOwn(OPERATIONS, intent.operation) ? OPERATIONS[intent.operation] : undefined;
  if (!operation || ids.some(id => id.length !== 32) || numbers.some(number => typeof number !== 'bigint' || number < 0n || number > MAX_U64)) {
    throw new Error('The native intent cannot be encoded.');
  }
  const result = new Uint8Array(DOMAIN.length + 2 + 9 * 32 + 6 * 8);
  result.set(DOMAIN);
  let offset = DOMAIN.length;
  result[offset++] = 1;
  result[offset++] = operation;
  for (const id of ids) {
    result.set(id, offset);
    offset += 32;
  }
  const view = new DataView(result.buffer);
  for (const number of numbers) {
    view.setBigUint64(offset, number, true);
    offset += 8;
  }
  return result;
}
