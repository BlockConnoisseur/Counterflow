import { address, getProgramDerivedAddress, type Address } from '@solana/kit';
import {
  HOOK_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_PROGRAM,
  deriveNativeMarketAccounts,
} from './native-market.ts';
import { ix, join, publicKey, ro, rw, signer, utf8 } from './native-wire.ts';

export type NativeLaunchInput = {
  creator: Address;
  quoteMint: Address;
  /** Public random mint nonce; not a signing secret. Keep it to reconcile retries. */
  nonce: Uint8Array;
  name: string;
  symbol: string;
  uri: string;
};

/** Fixed local template. Neither authorities, supply, fees nor hooks are configurable. */
export async function buildNativeLaunch(input: NativeLaunchInput) {
  const { creator, quoteMint, name, symbol, uri } = input;
  const nonce = Uint8Array.from(input.nonce);
  const nameBytes = utf8(name), symbolBytes = utf8(symbol), uriBytes = utf8(uri);
  if (nonce.length !== 32) throw new Error('A launch nonce must contain 32 bytes.');
  if (nameBytes.length < 1 || nameBytes.length > 32 || name.trim() !== name || /[\p{Cc}]/u.test(name)) {
    throw new Error('Token name must contain 1–32 UTF-8 bytes without surrounding whitespace or control characters.');
  }
  if (!/^[A-Z0-9]{2,10}$/.test(symbol)) throw new Error('Ticker must contain 2–10 uppercase letters or digits.');
  if (uriBytes.length < 1 || uriBytes.length > 200 || /[^\x21-\x7e]/.test(uri) || !/^(?:https:\/\/|ipfs:\/\/|ar:\/\/)\S+$/.test(uri)) {
    throw new Error('Metadata URI must be an HTTPS, IPFS or Arweave address of at most 200 ASCII bytes.');
  }
  const [baseMint] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM,
    seeds: [utf8('cf-launch-mint'), publicKey(creator), nonce] });
  const accounts = await deriveNativeMarketAccounts(creator, baseMint, quoteMint);
  const lengths = Uint8Array.of(nameBytes.length, symbolBytes.length, uriBytes.length & 255, uriBytes.length >> 8);
  const instruction = ix(VAULT_PROGRAM, 'CFLNCH01', [
    signer(creator), rw(baseMint), rw(accounts.market), ro(quoteMint), rw(accounts.baseVault), rw(accounts.quoteVault),
    rw(accounts.extra), rw(accounts.policy), ro(HOOK_PROGRAM), ro(VAULT_PROGRAM), ro(TOKEN_2022_PROGRAM), ro(TOKEN_PROGRAM),
    ro(SYSTEM_PROGRAM), ro(address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')),
  ], join(nonce, lengths, nameBytes, symbolBytes, uriBytes));
  return { accounts, instruction };
}
