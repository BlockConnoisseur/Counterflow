import { address, getAddressEncoder, getProgramDerivedAddress, type Address } from '@solana/kit';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { VAULT_PROGRAM } from './native-market.ts';

export interface CredentialBinding { owner: Address; genesis: string; profile: Address }
export interface EncryptedCredential {
  format: 'counterflow.local-credential'; version: 1; algorithm: 'ML-DSA-44';
  binding: CredentialBinding; publicKey: string; salt: string; iv: string;
  iterations: 600000; ciphertext: string;
}
const ITERATIONS = 600000;
const utf8 = new TextEncoder();
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
function bytes(value: unknown, length: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > 5000) throw new Error('Invalid encrypted credential.');
  let decoded: Uint8Array<ArrayBuffer>;
  try { decoded = Uint8Array.from(atob(value), c => c.charCodeAt(0)); } catch { throw new Error('Invalid encrypted credential.'); }
  if (decoded.length !== length || base64(decoded) !== value) throw new Error('Invalid encrypted credential.');
  return decoded;
}
export async function credentialBinding(owner: string, genesis: string): Promise<CredentialBinding> {
  const ownerAddress = address(owner); address(genesis);
  const [profile] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8.encode('cf-profile'), getAddressEncoder().encode(ownerAddress)] });
  return { owner: ownerAddress, genesis, profile };
}
/** Deployment binding is SHA-256 of the decoded 32-byte genesis hash, never the text. */
export async function credentialDeployment(genesis: string) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(getAddressEncoder().encode(address(genesis)))));
}
async function validateBinding(binding: CredentialBinding) {
  const expected = await credentialBinding(binding.owner, binding.genesis);
  if (binding.profile !== expected.profile) throw new Error('Credential profile does not match its owner.');
  return expected;
}
function metadata(envelope: EncryptedCredential) {
  return utf8.encode(JSON.stringify({ format: envelope.format, version: envelope.version, algorithm: envelope.algorithm,
    binding: { owner: envelope.binding.owner, genesis: envelope.binding.genesis, profile: envelope.binding.profile },
    publicKey: envelope.publicKey, salt: envelope.salt, iv: envelope.iv, iterations: envelope.iterations }));
}
async function encryptionKey(passphrase: string, salt: Uint8Array, usage: KeyUsage) {
  if (passphrase.length < 12 || passphrase.length > 1024) throw new Error('Use a passphrase between 12 and 1,024 characters.');
  const raw = utf8.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: Uint8Array.from(salt), iterations: ITERATIONS }, material,
      { name: 'AES-GCM', length: 256 }, false, [usage]);
  } finally { raw.fill(0); }
}
export class LocalCredential {
  readonly binding: CredentialBinding;
  private key: Uint8Array | null;
  private public: Uint8Array;
  constructor(binding: CredentialBinding, secretKey: Uint8Array, publicKey: Uint8Array) {
    this.binding = Object.freeze({ ...binding }); this.key = secretKey; this.public = publicKey;
  }
  get locked() { return this.key === null; }
  get publicKey() { return Uint8Array.from(this.public); }
  sign(message: Uint8Array) {
    if (!this.key) throw new Error('Unlock your independent credential before authorizing this operation.');
    return Uint8Array.from(ml_dsa44.sign(message, this.key));
  }
  lock() { this.key?.fill(0); this.key = null; }
}
export async function parseEncryptedCredential(value: string | unknown, expected: CredentialBinding): Promise<EncryptedCredential> {
  let candidate: EncryptedCredential;
  if (typeof value === 'string') {
    if (value.length > 16000) throw new Error('Credential backup exceeds the supported size.');
    try { candidate = JSON.parse(value); } catch { throw new Error('Credential backup is not valid JSON.'); }
  } else candidate = value as EncryptedCredential;
  await validateBinding(expected);
  if (!candidate || candidate.format !== 'counterflow.local-credential' || candidate.version !== 1 || candidate.algorithm !== 'ML-DSA-44' ||
    candidate.iterations !== ITERATIONS || candidate.binding?.owner !== expected.owner || candidate.binding?.genesis !== expected.genesis || candidate.binding?.profile !== expected.profile) {
    throw new Error('Credential backup belongs to another wallet, profile or local deployment.');
  }
  bytes(candidate.publicKey, 1312); bytes(candidate.salt, 16); bytes(candidate.iv, 12); bytes(candidate.ciphertext, 48);
  // Return only authenticated schema fields; backups never contain a plaintext secret key.
  return { format: candidate.format, version: 1, algorithm: candidate.algorithm, binding: { ...expected }, publicKey: candidate.publicKey,
    salt: candidate.salt, iv: candidate.iv, iterations: ITERATIONS, ciphertext: candidate.ciphertext };
}
export async function createLocalCredential(binding: CredentialBinding, passphrase: string) {
  await validateBinding(binding);
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await encryptionKey(passphrase, salt, 'encrypt');
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const pair = ml_dsa44.keygen(seed);
  try {
    const envelope: EncryptedCredential = { format: 'counterflow.local-credential', version: 1, algorithm: 'ML-DSA-44', binding: { ...binding },
      publicKey: base64(pair.publicKey), salt: base64(salt), iv: base64(iv), iterations: ITERATIONS, ciphertext: '' };
    envelope.ciphertext = base64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: metadata(envelope), tagLength: 128 }, key, seed)));
    return { envelope, credential: new LocalCredential(binding, pair.secretKey, pair.publicKey) };
  } catch (error) { pair.secretKey.fill(0); throw error; }
  finally { seed.fill(0); }
}
export async function unlockLocalCredential(value: unknown, binding: CredentialBinding, passphrase: string) {
  const envelope = await parseEncryptedCredential(value, binding);
  const key = await encryptionKey(passphrase, bytes(envelope.salt, 16), 'decrypt');
  let seed: Uint8Array;
  try {
    seed = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(envelope.iv, 12), additionalData: metadata(envelope), tagLength: 128 }, key, bytes(envelope.ciphertext, 48)));
  } catch { throw new Error('Could not unlock this backup. Check the passphrase and backup file.'); }
  try {
    const pair = ml_dsa44.keygen(seed);
    if (!same(pair.publicKey, bytes(envelope.publicKey, 1312))) { pair.secretKey.fill(0); throw new Error('Credential public key does not match the encrypted secret.'); }
    return new LocalCredential(binding, pair.secretKey, pair.publicKey);
  } finally { seed.fill(0); }
}
export function credentialPublicKey(envelope: EncryptedCredential) { return bytes(envelope.publicKey, 1312); }
export async function credentialFingerprint(publicKey: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(publicKey)))].map(n => n.toString(16).padStart(2, '0')).join('');
}
