import {
  appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getAddressEncoder,
  getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder,
  setTransactionMessageConfig, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  verifySignature, type Address, type Blockhash, type Instruction, type ReadonlyUint8Array, type Transaction,
} from '@solana/kit';
import { SolanaSignTransaction, type SolanaSignTransactionFeature, type SolanaTransactionVersion } from '@solana/wallet-standard-features';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { VAULT_PROGRAM } from './native-market.ts';

export type SolanaChain = `solana:${string}`;
export const LOCAL_CHAIN: SolanaChain = 'solana:localnet';
/** Wallet Standard chain for each well-known genesis. Any other genesis is a local validator. */
const PUBLIC_CHAINS: Readonly<Record<string, SolanaChain>> = {
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'solana:mainnet',
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: 'solana:devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'solana:testnet',
};
/** The chain a wallet must sign for is derived from the verified genesis, never chosen separately. */
export function chainForGenesis(genesis: string): SolanaChain { return PUBLIC_CHAINS[genesis] ?? LOCAL_CHAIN; }
export function networkLabel(genesis: string): string {
  return ({ 'solana:mainnet': 'Solana mainnet', 'solana:devnet': 'Solana devnet', 'solana:testnet': 'Solana testnet' } as Record<string, string>)[chainForGenesis(genesis)] ?? 'Local validator';
}
export const NATIVE_V1_SIZE_LIMIT = 4096;
export const STANDARD_SIZE_LIMIT = 1232;
const encoder = getTransactionEncoder();
const decoder = getTransactionDecoder();

const equal = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

export function compileNativeV1(feePayer: Address, instructions: readonly Instruction[], lifetime: {
  blockhash: Blockhash; lastValidBlockHeight: bigint;
}) {
  const message = createTransactionMessage({ version: 1 });
  const configured = setTransactionMessageConfig({
    computeUnitLimit: 1_400_000,
    heapSize: 256 * 1024,
    loadedAccountsDataSizeLimit: 8 * 1024 * 1024,
  }, setTransactionMessageFeePayer(feePayer, message));
  const transaction = compileTransaction(appendTransactionMessageInstructions(
    instructions, setTransactionMessageLifetimeUsingBlockhash(lifetime, configured),
  ));
  if (encoder.encode(transaction).length > NATIVE_V1_SIZE_LIMIT) throw new Error('The transaction exceeds the documented Solana v1 size limit.');
  return transaction;
}

/** Ordinary deposits, account setup, launches and claims may use smaller envelopes. */
export function compileNativeTransaction(feePayer: Address, instructions: readonly Instruction[], lifetime: {
  blockhash: Blockhash; lastValidBlockHeight: bigint;
}, version: SolanaTransactionVersion) {
  if (version === 1) return compileNativeV1(feePayer, instructions, lifetime);
  if (instructions.some(instruction => instruction.programAddress !== VAULT_PROGRAM ||
    !['CFCREAT1', 'CFHOLD01', 'CFLNCH01', 'CFATAS01', 'CFQDEP01', 'CFMKGRA1'].includes(new TextDecoder().decode(instruction.data?.slice(0, 8))))) {
    throw new Error('Protected native operations require v1. Only deposits, account setup, launches and claims support legacy/v0.');
  }
  const transaction = compileTransaction(appendTransactionMessageInstructions(instructions,
    setTransactionMessageLifetimeUsingBlockhash(lifetime,
      setTransactionMessageFeePayer(feePayer, createTransactionMessage({ version }))),
  ));
  if (encoder.encode(transaction).length > STANDARD_SIZE_LIMIT) throw new Error('This operation exceeds the 1,232-byte legacy/v0 envelope. A verified v1 runtime and compatible wallet are required.');
  return transaction;
}

export function supportsNativeWalletVersion(wallet: Wallet, account: WalletAccount, version: SolanaTransactionVersion, chain: SolanaChain = LOCAL_CHAIN): boolean {
  const feature = (wallet.features as Partial<SolanaSignTransactionFeature>)[SolanaSignTransaction];
  return wallet.accounts.includes(account) && wallet.chains.includes(chain) && account.chains.includes(chain) &&
    account.features.includes(SolanaSignTransaction) && Array.isArray(feature?.supportedTransactionVersions) &&
    feature.supportedTransactionVersions.includes(version) && typeof feature.signTransaction === 'function';
}

export function supportsNativeLocalWallet(wallet: Wallet, account: WalletAccount, chain: SolanaChain = LOCAL_CHAIN): boolean {
  return supportsNativeWalletVersion(wallet, account, 1, chain);
}

export async function signNativeLocalTransaction(wallet: Wallet, account: WalletAccount, transaction: Transaction,
  allowedVersions: readonly SolanaTransactionVersion[] = [1], chain: SolanaChain = LOCAL_CHAIN) {
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (!allowedVersions.includes(message.version) || !supportsNativeWalletVersion(wallet, account, message.version, chain)) {
    throw new Error('The wallet account must support ' + chain + ' and ' + (message.version === 1 ? 'v1' : String(message.version)) + ' transaction signing.');
  }
  if (message.staticAccounts[0] !== account.address ||
      Object.keys(transaction.signatures).length !== 1 || !(account.address in transaction.signatures) ||
      transaction.signatures[account.address as Address] !== null ||
      !equal(getAddressEncoder().encode(account.address as Address), account.publicKey)) {
    throw new Error('The transaction must use the selected account as its single signer.');
  }
  const encoded = Uint8Array.from(encoder.encode(transaction));
  if (encoded.length > (message.version === 1 ? NATIVE_V1_SIZE_LIMIT : STANDARD_SIZE_LIMIT)) throw new Error('The transaction exceeds its supported envelope size limit.');
  const expectedMessage = Uint8Array.from(transaction.messageBytes);
  const signerKey = await crypto.subtle.importKey('raw', Uint8Array.from(account.publicKey), 'Ed25519', true, ['verify']);
  const feature = (wallet.features as SolanaSignTransactionFeature)[SolanaSignTransaction];
  const results = await feature.signTransaction({ account, chain, transaction: encoded });
  if (!supportsNativeWalletVersion(wallet, account, message.version, chain)) throw new Error('Wallet account or signing capability changed during approval. Review the operation again.');
  if (results.length !== 1 || results[0].signedTransaction.length !== encoded.length) {
    throw new Error('The wallet returned an unexpected transaction size.');
  }
  const actual = decoder.decode(results[0].signedTransaction);
  if (!equal(actual.messageBytes, expectedMessage) || Object.keys(actual.signatures).length !== 1 ||
      !equal(encoder.encode(actual), results[0].signedTransaction)) {
    throw new Error('The wallet changed the approved transaction.');
  }
  const signature = actual.signatures[account.address as Address];
  if (!signature || !(await verifySignature(signerKey, signature, expectedMessage))) {
    throw new Error('The wallet returned an invalid signature.');
  }
  return actual;
}
