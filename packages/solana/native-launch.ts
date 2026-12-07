import { address, getAddressDecoder, getProgramDerivedAddress, type Address, type ReadonlyUint8Array } from '@solana/kit';
import {
  HOOK_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_PROGRAM,
  deriveNativeMarketAccounts,
} from './native-market.ts';
import { integerBytes, ix, join, publicKey, ro, rw, signer, utf8 } from './native-wire.ts';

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

/**
 * Post-quantum creator attestation. Launching needs only the creator's Ed25519 signature, so a
 * forged signature could launch in a creator's name. Only this ML-DSA proof, made from the creator's
 * active profile, lets an interface show the creator as verified.
 */
export const creatorAttestationAddress = async (market: Address) =>
  (await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-attest'), publicKey(market)] }))[0];
const creatorProfile = async (creator: Address) =>
  (await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-profile'), publicKey(creator)] }))[0];

export async function attestationSigningBytes(creator: Address, market: Address, mint: Address, profile: { deployment: Uint8Array; epoch: bigint }) {
  if (profile.deployment.length !== 32) throw new Error('Invalid attestation profile.');
  return join(utf8('counterflow.attest'), Uint8Array.of(1), profile.deployment, publicKey(VAULT_PROGRAM), publicKey(creator),
    publicKey(await creatorProfile(creator)), publicKey(market), publicKey(mint), integerBytes(profile.epoch, 4));
}

export async function attestLaunch(creator: Address, market: Address, proof: Uint8Array) {
  if (proof.length !== 2420) throw new Error('Creator attestation requires the creator ML-DSA-44 signature.');
  return ix(VAULT_PROGRAM, 'CFATTST1', [signer(creator), ro(await creatorProfile(creator)), rw(market),
    rw(await creatorAttestationAddress(market)), ro(SYSTEM_PROGRAM)], proof);
}

/** Returns the attested creator, or null when the account is absent. Anything malformed is an error. */
export async function decodeCreatorAttestation(market: Address, account: { address: Address; programAddress: Address; data: ReadonlyUint8Array } | null) {
  if (!account) return null;
  const d = account.data;
  if (account.address !== await creatorAttestationAddress(market) || account.programAddress !== VAULT_PROGRAM || d.length !== 76 ||
    new TextDecoder().decode(d.slice(0, 8)) !== 'CFATT001' || getAddressDecoder().decode(Uint8Array.from(d.slice(8, 40))) !== market) {
    throw new Error('Invalid creator attestation account.');
  }
  return { creator: getAddressDecoder().decode(Uint8Array.from(d.slice(40, 72))),
    keyEpoch: new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(72, true) };
}
