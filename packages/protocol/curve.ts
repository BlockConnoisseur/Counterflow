import { accrueFees, checkedAmount, feeOnGross, feeOnNetBuy, type FeeAllocation } from './fees.ts';

export const SCALE = 1_000_000n;
export const SUPPLY = 1_000_000_000n * SCALE;
const VIRTUAL_QUOTE = 5_000n * SCALE;
const INVARIANT = SUPPLY * VIRTUAL_QUOTE;
const BPS = 10_000n;

export interface CurveState {
  sold: bigint;
  reserve: bigint;
  fees: bigint;
  phase: 'curve' | 'ready' | 'amm';
  ammBase: bigint;
  ammQuote: bigint;
  unallocatedBase: bigint;
  baseFees: bigint;
  policy: 'counterflow-v1';
}

export interface Quote {
  input: bigint;
  output: bigint;
  fee: bigint;
  feeAllocation: FeeAllocation;
  unspent: bigint;
  next: CurveState;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function initialCurve(): CurveState {
  return { sold: 0n, reserve: 0n, fees: 0n, phase: 'curve', ammBase: 0n, ammQuote: 0n, unallocatedBase: 0n, baseFees: 0n, policy: 'counterflow-v1' };
}

export function parseAmount(value: string): bigint {
  if (!/^\d{1,12}(\.\d{0,6})?$/.test(value)) throw new Error('Enter a positive amount with up to 6 decimals.');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(6, '0'));
}

export function formatAmount(value: bigint, precision = 6): string {
  const positive = value < 0n ? -value : value;
  const fraction = (positive % SCALE).toString().padStart(6, '0').slice(0, precision).replace(/0+$/, '');
  return (value < 0n ? '-' : '') + (positive / SCALE).toLocaleString('en-US') + (fraction ? '.' + fraction : '');
}

export function reserveAt(sold: bigint): bigint {
  if (sold < 0n || sold >= SUPPLY) throw new Error('Outside curve inventory.');
  return ceilDiv(INVARIANT, SUPPLY - sold) - VIRTUAL_QUOTE;
}

function marginalThresholdReached(sold: bigint): boolean {
  return SUPPLY * SUPPLY >= 10n * (SUPPLY - sold) ** 2n;
}

function maximumSatisfying(low: bigint, high: bigint, predicate: (value: bigint) => boolean): bigint {
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if (predicate(middle)) low = middle;
    else high = middle - 1n;
  }
  return low;
}

const LIMIT = maximumSatisfying(0n, SUPPLY - 1n, sold => !marginalThresholdReached(sold)) + 1n;
export const GRADUATION_RESERVE = reserveAt(LIMIT);

export function progress(state: CurveState): number {
  return state.phase === 'curve' ? Number(state.reserve * 10_000n / GRADUATION_RESERVE) / 100 : 100;
}

export function swap(state: CurveState, side: 'buy' | 'sell', amount: bigint): Quote {
  checkedAmount(amount);
  if (side !== 'buy' && side !== 'sell') throw new Error('Unsupported trade side.');
  if (amount <= 0n) throw new Error('Enter an amount greater than zero.');
  if (state.phase === 'ready') throw new Error('Graduate the curve before placing another order.');
  if (state.phase === 'amm') {
    const fee = feeOnGross(amount);
    const net = amount - fee;
    if (net <= 0n) throw new Error('The amount is below the market minimum.');
    const base = state.ammBase;
    const quote = state.ammQuote;
    if (base <= 0n || quote <= 0n) throw new Error('Invalid AMM reserves.');
    checkedAmount((side === 'buy' ? quote : base) + net);
    const output = side === 'buy' ? base * net / (quote + net) : quote * net / (base + net);
    if (output <= 0n) throw new Error('The amount is below the market minimum.');
    const accrued = accrueFees(side === 'buy' ? state.fees : state.baseFees, fee);
    const next = side === 'buy'
      ? { ...state, ammBase: base - output, ammQuote: quote + net, fees: accrued.total }
      : { ...state, ammBase: base + net, ammQuote: quote - output };
    // AMM sell fees are denominated in base token and are represented in the quote receipt.
    if (side === 'sell') next.baseFees = accrued.total;
    return { input: amount, output, fee, feeAllocation: accrued.allocation, unspent: 0n, next };
  }
  if (side === 'sell') {
    if (amount > state.sold) throw new Error('Sell amount exceeds circulating curve inventory.');
    const reserve = reserveAt(state.sold - amount);
    const gross = state.reserve - reserve;
    const fee = feeOnGross(gross);
    if (gross <= fee) throw new Error('The amount is below the market minimum.');
    const accrued = accrueFees(state.fees, fee);
    return {
      input: amount, output: gross - fee, fee, feeAllocation: accrued.allocation, unspent: 0n,
      next: { ...state, sold: state.sold - amount, reserve, fees: accrued.total },
    };
  }
  const sold = maximumSatisfying(state.sold, LIMIT, target => {
    const net = reserveAt(target) - state.reserve;
    return net + feeOnNetBuy(net) <= amount;
  });
  const reserve = reserveAt(sold);
  const net = reserve - state.reserve;
  if (sold === state.sold || net === 0n) throw new Error('The amount is below the market minimum.');
  const fee = feeOnNetBuy(net);
  const accrued = accrueFees(state.fees, fee);
  return {
    input: net + fee, output: sold - state.sold, fee, feeAllocation: accrued.allocation, unspent: amount - net - fee,
    next: { ...state, sold, reserve, fees: accrued.total, phase: sold === LIMIT ? 'ready' : 'curve' },
  };
}

export function graduate(state: CurveState): CurveState {
  if (state.phase !== 'ready') throw new Error('The market is not eligible to graduate.');
  const remaining = SUPPLY - state.sold;
  // Seed at the curve's final marginal price in rational base units.
  const base = state.reserve * remaining ** 2n / INVARIANT;
  if (base <= 0n || base > remaining) throw new Error('The remaining inventory cannot seed the pool at the target price.');
  return {
    ...state, phase: 'amm', ammQuote: state.reserve, reserve: 0n,
    ammBase: base, unallocatedBase: remaining - base,
  };
}

export function minimumOutput(output: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 500) throw new Error('Slippage must be between 0 and 5%.');
  return output * BigInt(10_000 - slippageBps) / BPS;
}

export function displaySpotPrice(state: CurveState): number {
  if (state.phase === 'amm') return Number(state.ammQuote) / Number(state.ammBase);
  return Number(INVARIANT) / Number(SUPPLY - state.sold) ** 2;
}

export function displayPriceImpact(state: CurveState, side: 'buy' | 'sell', quote: Quote): string {
  const spot = displaySpotPrice(state);
  const effective = side === 'buy' ? Number(quote.input - quote.fee) / Number(quote.output) :
    state.phase === 'amm' ? Number(quote.output) / Number(quote.input - quote.fee) :
      Number(quote.output + quote.fee) / Number(quote.input);
  const deviation = (side === 'buy' ? effective / spot - 1 : 1 - effective / spot) * 100;
  return Math.max(0, deviation).toFixed(2) + '%';
}
