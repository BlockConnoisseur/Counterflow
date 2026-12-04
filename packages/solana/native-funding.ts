import { address } from '@solana/kit';
import { encodeNativeIntent, type NativeIntent } from '../protocol/native-intent.ts';
import { associatedToken, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_PROGRAM, type NativeMarketAccounts } from './native-market.ts';
import { integerBytes, ix, join, publicKey, ro, rw, signer } from './native-wire.ts';

export async function deriveNativeFundingAccounts(a: NativeMarketAccounts) {
  const [walletBase, walletQuote] = await Promise.all([
    associatedToken(a.owner, a.baseMint, TOKEN_2022_PROGRAM), associatedToken(a.owner, a.quoteMint, TOKEN_PROGRAM),
  ]);
  return { ...a, walletBase, walletQuote };
}

/** Active enrolled profile required. Creates only its and its owner's canonical ATAs. */
export async function prepareVaultTokenAccounts(a: NativeMarketAccounts) {
  const f = await deriveNativeFundingAccounts(a);
  return ix(VAULT_PROGRAM, 'CFATAS01', [signer(a.owner), ro(a.profile), rw(a.market), ro(a.baseMint), ro(a.quoteMint),
    rw(f.walletBase), rw(f.walletQuote), rw(a.baseUser), rw(a.quoteUser), ro(TOKEN_2022_PROGRAM), ro(TOKEN_PROGRAM),
    ro(SYSTEM_PROGRAM), ro(address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))]);
}

function positiveAmount(amount: bigint) {
  if (typeof amount !== 'bigint' || amount <= 0n) throw new Error('Quote amount must be positive base units.');
  return integerBytes(amount, 8);
}

/** Ordinary owner-authorized deposit; never signs or consumes a protected withdrawal nonce. */
export async function depositNativeQuote(a: NativeMarketAccounts, amount: bigint) {
  const amountBytes = positiveAmount(amount);
  const f = await deriveNativeFundingAccounts(a);
  return ix(VAULT_PROGRAM, 'CFQDEP01', [signer(a.owner), ro(a.profile), rw(a.market), ro(a.baseMint), ro(a.quoteMint),
    rw(f.walletQuote), rw(a.quoteUser), ro(TOKEN_2022_PROGRAM), ro(TOKEN_PROGRAM)], amountBytes);
}

export async function buildNativeQuoteWithdrawal(a: NativeMarketAccounts,
  terms: Pick<NativeIntent, 'deployment' | 'epoch' | 'nonce' | 'expirySlot'> & { amount: bigint },
) {
  const amountBytes = positiveAmount(terms.amount);
  if (terms.deployment.length !== 32 || !terms.deployment.some(Boolean)) throw new Error('Invalid deployment identifier.');
  const f = await deriveNativeFundingAccounts(a);
  const intent = encodeNativeIntent({ ...terms, operation: 'withdraw', program: publicKey(VAULT_PROGRAM),
    owner: publicKey(a.owner), profile: publicKey(a.profile), source: publicKey(a.quoteUser), destination: publicKey(f.walletQuote),
    inputMint: publicKey(a.quoteMint), outputMint: publicKey(a.quoteMint), market: publicKey(a.market),
    maxInput: terms.amount, minOutput: terms.amount, maxFee: 0n });
  const args = join(amountBytes, integerBytes(terms.nonce, 8), integerBytes(terms.expirySlot, 8));
  return { intent, instruction(proof: Uint8Array) {
    if (proof.length !== 2420) throw new Error('Invalid ML-DSA-44 proof length.');
    return ix(VAULT_PROGRAM, 'CFQWDR01', [signer(a.owner), rw(a.profile), rw(a.market), ro(a.baseMint), ro(a.quoteMint),
      rw(f.walletQuote), rw(a.quoteUser), ro(TOKEN_2022_PROGRAM), ro(TOKEN_PROGRAM)], join(args, proof));
  } };
}
