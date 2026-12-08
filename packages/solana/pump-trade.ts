// Client builders for protected pump.fun trading from the vault trading account (programs/vault/src/pump.rs).
// Each builder returns the exact ML-DSA-44 intent bytes to sign and a function that adds the proof.
import { address, getAddressDecoder, getProgramDerivedAddress, type Address } from '@solana/kit';
import { encodeNativeIntent, type NativeIntent } from '../protocol/native-intent.ts';
import { associatedToken, SYSTEM_PROGRAM, VAULT_PROGRAM } from './native-market.ts';
import { integerBytes, ix, join, publicKey, ro, rw, signer, utf8 } from './native-wire.ts';

export const PUMP_PROGRAM = address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
export const PUMP_FEE_PROGRAM = address('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ');
export const ASSOCIATED_TOKEN_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const NATIVE_SOL_MINT = address('So11111111111111111111111111111111111111112');
// Second fee_config seed, from pump.fun's IDL (the pump program's own address bytes).
const FEE_CONFIG_SEED = Uint8Array.from([1, 86, 224, 246, 147, 102, 90, 207, 68, 219, 21, 104, 191, 23, 91, 170, 81, 137, 203, 151, 245, 210, 255, 59, 101, 93, 43, 182, 253, 109, 24, 176]);
const CURVE_DISCRIMINATOR = [23, 183, 248, 55, 96, 216, 172, 96];
const GLOBAL_DISCRIMINATOR = [167, 232, 232, 177, 200, 108, 114, 127];
const SIGNATURE_BYTES = 2420;

const pda = async (seeds: (string | Uint8Array)[], program: Address = PUMP_PROGRAM) =>
  (await getProgramDerivedAddress({ programAddress: program, seeds: seeds.map(seed => typeof seed === 'string' ? utf8(seed) : seed) }))[0];

export async function traderAddress(owner: Address) {
  return pda(['cf-trader', publicKey(owner)], VAULT_PROGRAM);
}

export type BondingCurve = { virtualTokens: bigint; virtualSol: bigint; realTokens: bigint; realSol: bigint; supply: bigint; complete: boolean; creator: Address; mayhem: boolean };
const u64 = (view: DataView, at: number) => view.getBigUint64(at, true);
const key = (data: Uint8Array, at: number) => getAddressDecoder().decode(data.subarray(at, at + 32));

/** Decodes a pump.fun bonding curve account (layout from the IDL). */
export function decodeBondingCurve(data: Uint8Array): BondingCurve {
  if (data.length < 83 || CURVE_DISCRIMINATOR.some((byte, i) => data[i] !== byte)) throw new Error('Not a pump.fun bonding curve.');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { virtualTokens: u64(view, 8), virtualSol: u64(view, 16), realTokens: u64(view, 24), realSol: u64(view, 32), supply: u64(view, 40),
    complete: data[48] === 1, creator: key(data, 49), mayhem: data[81] === 1 };
}

/** The fee recipients pump.fun accepts (layout from the IDL). Mayhem-mode coins use the reserved set. */
export function decodeFeeRecipients(data: Uint8Array, mayhem: boolean): Address[] {
  if (GLOBAL_DISCRIMINATOR.some((byte, i) => data[i] !== byte)) throw new Error('Not the pump.fun global account.');
  // initialized 1, authority 32, fee_recipient 32, five u64, withdraw_authority 32, enable_migrate 1, two u64, fee_recipients 7x32
  const feeRecipient = 8 + 1 + 32, recipients = feeRecipient + 32 + 40 + 32 + 1 + 16;
  // set_creator_authority 32, admin_set_creator_authority 32, create_v2_enabled 1, whitelist_pda 32, reserved_fee_recipient 32, mayhem 1, reserved_fee_recipients 7x32
  const reserved = recipients + 7 * 32 + 32 + 32 + 1 + 32;
  if (data.length < reserved + 32 + 1 + 7 * 32) throw new Error('The pump.fun global account is too short.');
  const list = mayhem ? [reserved, ...Array.from({ length: 7 }, (_, i) => reserved + 33 + i * 32)] : [feeRecipient, ...Array.from({ length: 7 }, (_, i) => recipients + i * 32)];
  return [...new Set(list.map(at => key(data, at)))].filter(value => value !== '11111111111111111111111111111111');
}

/** Tokens out for `lamports` in, after pump.fun's fee, with constant-product virtual reserves. Conservative fee. */
export function quoteBuy(curve: BondingCurve, lamports: bigint, feeBps = 150n) {
  const net = lamports * (10_000n - feeBps) / 10_000n;
  const out = curve.virtualTokens - (curve.virtualSol * curve.virtualTokens) / (curve.virtualSol + net);
  return out > curve.realTokens ? curve.realTokens : out;
}
/** Lamports out for `tokens` in, after pump.fun's fee. */
export function quoteSell(curve: BondingCurve, tokens: bigint, feeBps = 150n) {
  const gross = curve.virtualSol - (curve.virtualSol * curve.virtualTokens) / (curve.virtualTokens + tokens);
  return gross * (10_000n - feeBps) / 10_000n;
}
export const withSlippage = (amount: bigint, bps: bigint) => amount * (10_000n - bps) / 10_000n;

export type PumpTrade = {
  owner: Address; profile: Address; mint: Address; tokenProgram: Address; creator: Address; feeRecipient: Address;
  side: 'buy' | 'sell'; amountIn: bigint; minimumOut: bigint;
  terms: Pick<NativeIntent, 'deployment' | 'epoch' | 'nonce' | 'expirySlot'>;
};

export async function buildPumpTrade(t: PumpTrade) {
  if (t.amountIn <= 0n || t.minimumOut <= 0n) throw new Error('Amounts must be positive.');
  const trader = await traderAddress(t.owner);
  const [held, curve, global, events, globalVolume, userVolume, creatorVault, feeConfig] = await Promise.all([
    associatedToken(trader, t.mint, t.tokenProgram), pda(['bonding-curve', publicKey(t.mint)]), pda(['global']), pda(['__event_authority']),
    pda(['global_volume_accumulator']), pda(['user_volume_accumulator', publicKey(trader)]), pda(['creator-vault', publicKey(t.creator)]),
    pda(['fee_config', FEE_CONFIG_SEED], PUMP_FEE_PROGRAM),
  ]);
  const curveTokens = await associatedToken(curve, t.mint, t.tokenProgram);
  const buy = t.side === 'buy';
  const intent = encodeNativeIntent({ ...t.terms, operation: 'swap', program: publicKey(VAULT_PROGRAM), owner: publicKey(t.owner), profile: publicKey(t.profile),
    source: publicKey(buy ? trader : held), destination: publicKey(buy ? held : trader), inputMint: publicKey(buy ? NATIVE_SOL_MINT : t.mint),
    outputMint: publicKey(buy ? t.mint : NATIVE_SOL_MINT), market: publicKey(curve), maxInput: t.amountIn, minOutput: t.minimumOut, maxFee: 0n });
  // pump.fun's own order: buy_exact_sol_in (16) or sell (14).
  const venue = buy
    ? [ro(global), rw(t.feeRecipient), ro(t.mint), rw(curve), rw(curveTokens), rw(held), rw(trader), ro(SYSTEM_PROGRAM), ro(t.tokenProgram), rw(creatorVault), ro(events), ro(PUMP_PROGRAM), ro(globalVolume), rw(userVolume), ro(feeConfig), ro(PUMP_FEE_PROGRAM)]
    : [ro(global), rw(t.feeRecipient), ro(t.mint), rw(curve), rw(curveTokens), rw(held), rw(trader), ro(SYSTEM_PROGRAM), rw(creatorVault), ro(t.tokenProgram), ro(events), ro(PUMP_PROGRAM), ro(feeConfig), ro(PUMP_FEE_PROGRAM)];
  const args = join(Uint8Array.of(buy ? 0 : 1), integerBytes(t.amountIn, 8), integerBytes(t.minimumOut, 8), integerBytes(t.terms.nonce, 8), integerBytes(t.terms.expirySlot, 8));
  return { intent, trader, held, curve, instruction(proof: Uint8Array) {
    if (proof.length !== SIGNATURE_BYTES) throw new Error('Invalid ML-DSA-44 proof length.');
    return ix(VAULT_PROGRAM, 'CFPUMP01', [signer(t.owner), rw(t.profile), rw(trader), ro(t.mint), rw(held), ro(t.tokenProgram), ro(SYSTEM_PROGRAM), ro(ASSOCIATED_TOKEN_PROGRAM), ...venue], join(args, proof));
  } };
}

/** pump.fun's own instruction that creates the trading account's volume record; the owner pays, no vault signature needed. */
export async function initTraderVolume(owner: Address) {
  const trader = await traderAddress(owner);
  const [userVolume, events] = await Promise.all([pda(['user_volume_accumulator', publicKey(trader)]), pda(['__event_authority'])]);
  return { programAddress: PUMP_PROGRAM, accounts: [signer(owner), ro(trader), rw(userVolume), ro(SYSTEM_PROGRAM), ro(events), ro(PUMP_PROGRAM)],
    data: Uint8Array.from([94, 6, 202, 115, 255, 96, 232, 183]) };
}

export async function buildTraderWithdrawal(w: { owner: Address; profile: Address; amount: bigint; token?: { mint: Address; tokenProgram: Address };
  terms: Pick<NativeIntent, 'deployment' | 'epoch' | 'nonce' | 'expirySlot'> }) {
  if (w.amount <= 0n) throw new Error('Amount must be positive.');
  const trader = await traderAddress(w.owner);
  const [held, wallet] = w.token ? await Promise.all([associatedToken(trader, w.token.mint, w.token.tokenProgram), associatedToken(w.owner, w.token.mint, w.token.tokenProgram)]) : [trader, w.owner];
  const asset = publicKey(w.token?.mint ?? NATIVE_SOL_MINT);
  const intent = encodeNativeIntent({ ...w.terms, operation: 'withdraw', program: publicKey(VAULT_PROGRAM), owner: publicKey(w.owner), profile: publicKey(w.profile),
    source: publicKey(held), destination: publicKey(wallet), inputMint: asset, outputMint: asset, market: publicKey(trader), maxInput: w.amount, minOutput: w.amount, maxFee: 0n });
  const args = join(integerBytes(w.amount, 8), integerBytes(w.terms.nonce, 8), integerBytes(w.terms.expirySlot, 8));
  return { intent, trader, instruction(proof: Uint8Array) {
    if (proof.length !== SIGNATURE_BYTES) throw new Error('Invalid ML-DSA-44 proof length.');
    const accounts = [signer(w.owner), rw(w.profile), rw(trader), ro(SYSTEM_PROGRAM)];
    if (w.token) accounts.push(ro(w.token.mint), rw(held), rw(wallet), ro(w.token.tokenProgram), ro(ASSOCIATED_TOKEN_PROGRAM));
    return ix(VAULT_PROGRAM, 'CFTRWD01', accounts, join(args, proof));
  } };
}
