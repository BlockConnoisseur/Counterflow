/** Native market fee schedule. Allocations are escrowed, not claimable rewards. */
export const FEE_BPS = 150n;
export const CREATOR_BPS = 30n;
export const HOLDER_BPS = 60n;
export const PROTOCOL_BPS = 60n;
export const BPS = 10_000n;
export const U64_MAX = (1n << 64n) - 1n;

export interface FeeAllocation { creator: bigint; holders: bigint; protocol: bigint }

export function checkedAmount(value: bigint): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > U64_MAX) throw new Error('Amount is outside the unsigned 64-bit range.');
  return value;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function feeOnGross(gross: bigint): bigint {
  return ceilDiv(checkedAmount(gross) * FEE_BPS, BPS);
}

/** Minimum fee-inclusive charge whose net principal is exactly net. */
export function feeOnNetBuy(net: bigint): bigint {
  const fee = ceilDiv(checkedAmount(net) * FEE_BPS, BPS - FEE_BPS);
  checkedAmount(net + fee);
  return fee;
}

/**
 * Allocate lifetime collected fees per market and asset. Each five raw units
 * follow protocol, holder, protocol, holder, creator. Every bucket is monotone;
 * every prefix is conserved; splitting trades cannot redirect rounding dust.
 * Claims must eventually use separate paid counters, never reduce this total.
 */
export function allocateFees(collected: bigint): FeeAllocation {
  checkedAmount(collected);
  const cycles = collected / 5n;
  const remainder = collected % 5n;
  const creator = cycles;
  const holders = cycles * 2n + remainder / 2n;
  return { creator, holders, protocol: collected - creator - holders };
}

export function accrueFees(collected: bigint, fee: bigint) {
  checkedAmount(fee);
  const before = allocateFees(collected);
  const total = checkedAmount(collected + fee);
  const after = allocateFees(total);
  return { total, allocation: {
    creator: after.creator - before.creator,
    holders: after.holders - before.holders,
    protocol: after.protocol - before.protocol,
  } };
}
