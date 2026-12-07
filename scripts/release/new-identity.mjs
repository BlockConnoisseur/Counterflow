// Generates one release identity on this machine: a Solana Ed25519 keypair and, unless it is a
// program id, the 32-byte seed of its ML-DSA-44 credential. Secrets stay in the output folder
// (gitignored, owner-only); only public values are printed and recorded in public.json.
//
//   node scripts/release/new-identity.mjs --role governor-2 [--out .counterflow-mainnet] [--program]
//
// A multisig only helps if its members' keys never share a machine: each governor should run this
// on their own offline device and send back only the printed public values.
import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { getAddressDecoder } from '@solana/kit';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';

const { values } = parseArgs({ options: {
  role: { type: 'string' }, out: { type: 'string', default: '.counterflow-mainnet' }, program: { type: 'boolean', default: false },
} });
const role = values.role ?? '';
if (!/^[a-z][a-z0-9-]{1,40}$/.test(role)) throw new Error('Pass --role, lowercase letters, digits and dashes (for example governor-1).');
const dir = values.out;
mkdirSync(dir, { recursive: true, mode: 0o700 });
const keypairPath = join(dir, `${role}-keypair.json`), seedPath = join(dir, `${role}-mldsa-seed.json`);
if (existsSync(keypairPath) || existsSync(seedPath)) throw new Error(`${role} already exists in ${dir}; refusing to overwrite a key.`);

// Ed25519 from a fresh 32-byte seed (PKCS#8 wrapper), stored as the Solana CLI's 64-byte array.
const seed = randomBytes(32);
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
const address = getAddressDecoder().decode(publicKey);
const secret = (path, data) => { writeFileSync(path, data, { mode: 0o600 }); try { chmodSync(path, 0o600); } catch {} };
secret(keypairPath, JSON.stringify([...seed, ...publicKey]));

const record = { role, address, kind: values.program ? 'program-id' : 'ed25519+ml-dsa-44', created: new Date().toISOString() };
if (!values.program) {
  const mldsaSeed = randomBytes(32);
  const { publicKey: mldsaPublic } = ml_dsa44.keygen(Uint8Array.from(mldsaSeed));
  record.mldsaPublicKeySha256 = createHash('sha256').update(mldsaPublic).digest('hex');
  secret(seedPath, JSON.stringify({ role, owner: address, scheme: 'ML-DSA-44 (FIPS 204) keygen seed', seed: mldsaSeed.toString('hex'), publicKeySha256: record.mldsaPublicKeySha256 }, null, 2));
}
const registerPath = join(dir, 'public.json');
const register = existsSync(registerPath) ? JSON.parse(readFileSync(registerPath, 'utf8')) : { note: 'Public values only. Secrets are the *-keypair.json and *-mldsa-seed.json files beside this one.', identities: {} };
register.identities[role] = record;
writeFileSync(registerPath, JSON.stringify(register, null, 2));
console.log(JSON.stringify(record));
