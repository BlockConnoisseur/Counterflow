// Devnet test setup for the website. Devnet only: refuses any other genesis.
//   node --experimental-strip-types scripts/development/devnet-seed.mjs            # anchor, test quote mint, CFDEV market, site config
//   node --experimental-strip-types scripts/development/devnet-seed.mjs --recipient <address> --amount 1000   # send test USDC
// Needs COUNTERFLOW_VAULT_ID / COUNTERFLOW_HOOK_ID set to the devnet programs and the git-ignored deployer key.
// The test quote token ("tUSDC") has no value: its mint authority is the devnet deployer.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createKeyPairSignerFromBytes, generateKeyPairSigner, getBase64EncodedWireTransaction, signTransaction } from '@solana/kit';
import { getCreateAccountInstruction } from '@solana-program/system';
import * as token from '@solana-program/token';
import { SCALE } from '../../packages/protocol/curve.ts';
import { TOKEN_PROGRAM, VAULT_PROGRAM, HOOK_PROGRAM } from '../../packages/solana/native-market.ts';
import { buildNativeLaunch } from '../../packages/solana/native-launch.ts';
import { compileNativeV1 } from '../../packages/solana/native-transaction.ts';
import { REVIEWED_PUBLIC_DEPLOYMENTS } from '../../packages/solana/native-client.ts';

const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const endpoint = 'https://api.devnet.solana.com/';
const statePath = '.counterflow-devnet/devnet-seed.json';
const configPath = 'deploy/devnet/site-deployment.json';
const programs = JSON.parse(readFileSync('deploy/devnet/programs.json', 'utf8'));
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function raw(method, params) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (response.status === 429 && attempt < 6) { await sleep(500 * 2 ** attempt); continue; }
    const body = await response.json();
    if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    return body.result;
  }
}
if (await raw('getGenesisHash', []) !== DEVNET) throw new Error('This script runs against devnet only.');
if (VAULT_PROGRAM !== programs.vaultProgram || HOOK_PROGRAM !== programs.hookProgram) throw new Error('Set COUNTERFLOW_VAULT_ID and COUNTERFLOW_HOOK_ID to the devnet programs.');

const deployer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync('.counterflow-devnet/devnet-deployer-keypair.json', 'utf8'))));
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));

async function send(name, instructions, extra = []) {
  const { value: life } = await raw('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const lifetime = { blockhash: life.blockhash, lastValidBlockHeight: BigInt(life.lastValidBlockHeight) };
  const signed = await signTransaction([deployer.keyPair, ...extra.map(s => s.keyPair)], compileNativeV1(deployer.address, instructions, lifetime));
  const wire = getBase64EncodedWireTransaction(signed);
  const signature = await raw('sendTransaction', [wire, { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  for (let i = 0; i < 240; i++) {
    if (i % 4 === 3) await raw('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]).catch(() => {});
    const status = (await raw('getSignatureStatuses', [[signature]])).value[0];
    if (status?.err) throw new Error(`${name} failed: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') { console.log(`${name}: ${signature}`); return signature; }
    await sleep(500);
  }
  throw new Error(`${name}: not confirmed`);
}

// 1. Archive anchor: a finalized block before anything the site must index.
if (!state.anchor) {
  const slot = await raw('getSlot', [{ commitment: 'finalized' }]);
  const block = await raw('getBlock', [slot, { commitment: 'finalized', transactionDetails: 'none', rewards: false, maxSupportedTransactionVersion: 1 }]);
  state.anchor = { slot, blockhash: block.blockhash }; save();
}
// 2. Test quote token, 6 decimals, minted only by the devnet deployer.
if (!state.quoteMint) {
  const mint = await generateKeyPairSigner();
  const space = token.getMintSize(), lamports = BigInt(await raw('getMinimumBalanceForRentExemption', [space]));
  await send('test USDC mint', [
    getCreateAccountInstruction({ payer: deployer, newAccount: mint, space, lamports, programAddress: TOKEN_PROGRAM }),
    token.getInitializeMint2Instruction({ mint: mint.address, decimals: 6, mintAuthority: deployer.address }),
  ], [mint]);
  state.quoteMint = mint.address; save();
}
// 3. One native market for the site to show.
if (!state.market) {
  const launch = await buildNativeLaunch({ creator: deployer.address, quoteMint: state.quoteMint, nonce: crypto.getRandomValues(new Uint8Array(32)),
    name: 'Counterflow Devnet', symbol: 'CFDEV', uri: 'https://counterflow.tech/devnet.json' });
  await send('CFDEV launch', [launch.instruction]);
  state.market = launch.accounts.market; state.baseMint = launch.accounts.baseMint; save();
}
// 4. Optional: send test USDC to a wallet.
const recipient = option('--recipient');
if (recipient) {
  const amount = BigInt(option('--amount') ?? '1000') * SCALE;
  const [ata] = await token.findAssociatedTokenPda({ owner: recipient, mint: state.quoteMint, tokenProgram: TOKEN_PROGRAM });
  await send(`send ${amount / SCALE} tUSDC`, [
    token.getCreateAssociatedTokenIdempotentInstruction({ payer: deployer, owner: recipient, mint: state.quoteMint, ata }),
    token.getMintToCheckedInstruction({ mint: state.quoteMint, token: ata, mintAuthority: deployer, amount, decimals: 6 }),
  ]);
}
// 5. Site and indexer configuration, pinned to the reviewed devnet programs.
writeFileSync(configPath, JSON.stringify({
  version: 1, enabled: true,
  deployment: {
    endpoint, genesis: DEVNET, programs: REVIEWED_PUBLIC_DEPLOYMENTS[DEVNET],
    transactionVersions: ['legacy', 0, 1],
    v1RuntimeEvidence: 'Devnet, 7 Dec 2026: connected native flow (35 stages, v1 envelopes up to 3,152 bytes) and governed upgrade passed against these pinned programs.',
    rewardPublisher: programs.rewardPublisher, protocolTreasury: programs.protocolTreasury,
  },
  indexer: { enabled: true, anchor: state.anchor },
  ingestion: { mode: 'sparse' },
  markets: [{ baseMint: state.baseMint, quoteMint: state.quoteMint, symbol: 'CFDEV', quoteSymbol: 'tUSDC', epochs: [] }],
}, null, 2) + '\n');
console.log(`Site configuration written to ${configPath}.`);
