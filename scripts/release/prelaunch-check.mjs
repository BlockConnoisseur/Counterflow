// Read-only pre-launch check: refuses (exit 1) unless the token and both programs are in launch state.
// Usage:
//   node --experimental-strip-types scripts/release/prelaunch-check.mjs --rpc <url> --mint <address> \
//     [--config deploy/mainnet/programs.json] [--vault <address>] [--hook <address>] \
//     --pins <program-pin.mjs output> [--flagship deploy/mainnet/flagship.json] [--issuing-authority <address>] [--mode flagship|launchpad]
// Run it after deployment and governance handover, again before the pool opens, and before any announcement.
import { readFileSync } from 'node:fs';
import { address } from '@solana/kit';
import { checkLaunch, readyToLaunch } from '../../packages/solana/prelaunch-check.ts';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  if (!key.startsWith('--') || process.argv[i + 1] === undefined) { console.error(`bad argument ${key}`); process.exit(2); }
  args[key.slice(2)] = process.argv[i + 1];
}
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const config = args.config ? json(args.config) : {};
const vault = args.vault ?? config.vaultProgram, hook = args.hook ?? config.hookProgram;
if (!args.rpc || !args.mint || !vault || !hook) {
  console.error('need --rpc, --mint and the programs (--config or --vault/--hook)');
  process.exit(2);
}
const pins = args.pins ? json(args.pins) : [];
const pinOf = program => pins.find(pin => pin.address === program)?.programData?.codeSha256;
const flagship = args.flagship ? json(args.flagship) : null;

async function fetchAccount(account) {
  const response = await fetch(args.rpc, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [account, { encoding: 'base64', commitment: 'finalized' }] }) });
  const { result, error } = await response.json();
  if (error) throw new Error(`${account}: ${JSON.stringify(error)}`);
  if (!result?.value) return null;
  return { owner: result.value.owner, executable: result.value.executable, data: Uint8Array.from(Buffer.from(result.value.data[0], 'base64')) };
}

const results = await checkLaunch(fetchAccount, {
  vault: address(vault), hook: address(hook), mint: address(args.mint),
  codeSha256: { vault: pinOf(vault), hook: pinOf(hook) },
  decimals: flagship?.token?.decimals,
  totalSupply: flagship?.token?.totalSupply ? BigInt(flagship.token.totalSupply) : undefined,
  issuingAuthority: args['issuing-authority'] ? address(args['issuing-authority']) : undefined,
  mode: args.mode === 'flagship' ? 'flagship' : 'launchpad',
});
for (const { check, ok, detail } of results) console.log(`${ok ? (detail.startsWith('PENDING') ? 'WAIT' : 'PASS') : 'FAIL'}  ${check}: ${detail}`);
const ready = readyToLaunch(results);
console.log(ready ? '\nREADY: every launch check passed.' : '\nNOT READY: do not open the pool or announce.');
process.exit(ready ? 0 : 1);
