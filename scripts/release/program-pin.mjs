// Prints the pin a client or indexer configuration needs for an upgradeable program:
// the program account hash, the program-data address, its upgrade authority and its code hash.
// Usage: node --experimental-strip-types scripts/release/program-pin.mjs <rpc-url> <program> [<program> ...]
import { createHash } from 'node:crypto';
import { getAddressDecoder } from '@solana/kit';
import { programDataPin } from '../../packages/solana/program-pin.ts';

const [endpoint, ...programs] = process.argv.slice(2);
if (!endpoint || !programs.length) { console.error('usage: program-pin.mjs <rpc-url> <program> [<program> ...]'); process.exit(1); }
async function account(address) {
  const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [address, { encoding: 'base64', commitment: 'finalized' }] }) });
  const { result, error } = await response.json();
  if (error || !result?.value) throw new Error(`${address}: ${JSON.stringify(error ?? 'missing')}`);
  return { owner: result.value.owner, bytes: Buffer.from(result.value.data[0], 'base64') };
}
const pins = [];
for (const address of programs) {
  const program = await account(address);
  const pin = { address, loader: program.owner, dataSha256: createHash('sha256').update(program.bytes).digest('hex') };
  if (program.owner === 'BPFLoaderUpgradeab1e11111111111111111111111') {
    const programData = getAddressDecoder().decode(program.bytes.subarray(4, 36));
    const parts = await programDataPin((await account(programData)).bytes);
    if (!parts) throw new Error(`${programData} is not a program-data account`);
    pin.programData = { address: programData, ...parts };
  }
  pins.push(pin);
}
console.log(JSON.stringify(pins, null, 2));
