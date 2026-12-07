// Connected native rehearsal against a real solana-test-validator (not LiteSVM/Mollusk).
// Requires: COUNTERFLOW_RPC=http://127.0.0.1:<port>/ with the vault/hook ELFs preloaded at their
// program IDs, and COUNTERFLOW_PUBLISHER_KEYPAIR=<path to a 64-byte JSON key> whose public key was
// compiled into the vault via COUNTERFLOW_REWARD_PUBLISHER. Writes evidence to COUNTERFLOW_EVIDENCE.
// Source requirements: checklist items 2 (v1 envelopes on a real runtime), 4 (connected flow),
// 7 (hook/permit enforcement, replay, rollback) and 10 (reward publish/claim reconciliation).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
  createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder, signTransaction,
} from '@solana/kit';
import { getCreateAccountInstruction, getTransferSolInstruction } from '@solana-program/system';
import * as token from '@solana-program/token';
import * as token2022 from '@solana-program/token-2022';
import { SolanaSignTransaction } from '@solana/wallet-standard-features';
import { GRADUATION_RESERVE, SCALE, SUPPLY, graduate, swap } from '../../packages/protocol/curve.ts';
import { allocateFees } from '../../packages/protocol/fees.ts';
import {
  HOOK_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_PROGRAM, activateProfile, buildNativeOrder, buildNativeTransfer,
  decodeActiveProfile, decodeNativeMarket, enrollProfile, enrollmentMessage, graduateMarket, prepareProfile,
} from '../../packages/solana/native-market.ts';
import { buildNativeLaunch } from '../../packages/solana/native-launch.ts';
import { buildNativeQuoteWithdrawal, deriveNativeFundingAccounts, depositNativeQuote, prepareVaultTokenAccounts } from '../../packages/solana/native-funding.ts';
import {
  claimCreatorRewards, claimHolderRewards, claimProtocolFees, decodeHolderClaim, decodeNativeRewards, decodeRewardEpoch,
  deriveHolderClaim, deriveRewardEpoch, holderRewardLeaf, publishRewardEpoch, rewardEpochSigningBytes, rewardEpochTerms, rewardNode, verifyHolderProof,
} from '../../packages/solana/native-rewards.ts';
import { deriveNativeMarketAccounts } from '../../packages/solana/native-market.ts';
import { UpgradeAction, decodeUpgradeProposal, executeUpgrade, governedBufferHash, programDataAddress, proposeUpgrade, upgradeAuthority, upgradeProposalAddress, upgradeSigningBytes } from '../../packages/solana/native-governance.ts';
import { LOCAL_CHAIN, chainForGenesis, compileNativeV1, signNativeLocalTransaction } from '../../packages/solana/native-transaction.ts';
import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';

const endpoint = process.env.COUNTERFLOW_RPC;
const publisherPath = process.env.COUNTERFLOW_PUBLISHER_KEYPAIR;
const treasuryPath = process.env.COUNTERFLOW_TREASURY_KEYPAIR;
const evidencePath = process.env.COUNTERFLOW_EVIDENCE ?? 'target/connected/evidence.json';
// Public clusters have no faucet: a funder key pays each participant, and leftovers return to it.
// Throwaway participant seeds are written beside the evidence so an interrupted run strands nothing.
const funderPath = process.env.COUNTERFLOW_FUNDER_KEYPAIR;
// Long-lived identities (a public cluster's compiled publisher and treasury) keep their profile across runs.
// Their ML-DSA seeds and deployment id are written here before enrollment, so a failed run cannot strand a profile.
const identityPath = process.env.COUNTERFLOW_IDENTITY_STATE;
const fundLamports = BigInt(process.env.COUNTERFLOW_FUND_LAMPORTS ?? '1500000000');
const encoder = getTransactionEncoder(), decoder = getTransactionDecoder();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);

async function raw(method, params) {
  let response;
  for (let attempt = 0; ; attempt++) {
    response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    // A 429 means the gateway refused the request. Resending identical signed bytes is safe: one signature lands at most once.
    if (response.status !== 429 || attempt >= 6) break;
    await sleep(500 * 2 ** attempt);
  }
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

// Set from the validator's genesis before anything is signed: devnet signs for solana:devnet.
let chain = LOCAL_CHAIN;
function fixtureWallet(signer) {
  const account = { address: signer.address, publicKey: Uint8Array.from(getAddressEncoder().encode(signer.address)),
    chains: [chain], features: [SolanaSignTransaction] };
  const feature = { version: '1.0.0', supportedTransactionVersions: [1],
    async signTransaction(...inputs) {
      return Promise.all(inputs.map(async ({ transaction }) => ({
        signedTransaction: Uint8Array.from(encoder.encode(await signTransaction([signer.keyPair], decoder.decode(transaction)))),
      })));
    } };
  return { account, wallet: { accounts: [account], chains: [chain], features: { [SolanaSignTransaction]: feature } } };
}

const wallets = new Map();
async function signWith(signer, unsigned) {
  if (!wallets.has(signer.address)) wallets.set(signer.address, fixtureWallet(signer));
  const { wallet, account } = wallets.get(signer.address);
  return signNativeLocalTransaction(wallet, account, unsigned, [1], chain);
}

test('connected native flow on a real validator', { skip: !endpoint && 'COUNTERFLOW_RPC not set', timeout: 30 * 60_000 }, async t => {
  assert.ok(publisherPath, 'COUNTERFLOW_PUBLISHER_KEYPAIR is required');
  const genesis = await raw('getGenesisHash', []);
  chain = chainForGenesis(genesis);
  const rpc = createLocalNativeRpc(endpoint, genesis);
  const evidence = { endpoint, genesis, chain, version: await raw('getVersion', []), stages: [], checks: [] };
  const note = (check, detail = {}) => { evidence.checks.push({ check, ...detail }); };

  // Programs must be the executables under test, not placeholders.
  for (const program of [VAULT_PROGRAM, HOOK_PROGRAM]) {
    const info = await raw('getAccountInfo', [program, { encoding: 'base64' }]);
    assert.ok(info.value?.executable, `${program} must be deployed and executable`);
  }
  const feature = await raw('getAccountInfo', ['txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL', { encoding: 'base64' }]);
  note('enable_tx_v1 feature account present', { present: Boolean(feature.value) });

  const publisher = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(publisherPath, 'utf8'))));
  assert.ok(treasuryPath, 'COUNTERFLOW_TREASURY_KEYPAIR is required');
  const treasury = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(treasuryPath, 'utf8'))));
  assert.notEqual(publisher.address, '92CudvFbL7Tyw2RkWC7NU1ehdNBSjy8FEG1TsJaN8wgz', 'connected tests never use the public fixture publisher');
  const seeds = funderPath ? [randomBytes(32), randomBytes(32)] : null;
  if (seeds) writeFileSync(`${evidencePath}.participants.json`, JSON.stringify(seeds.map(seed => [...seed])), { mode: 0o600 });
  const [creator, holder, quoteMint] = await Promise.all(seeds
    ? [createKeyPairSignerFromPrivateKeyBytes(seeds[0], true), createKeyPairSignerFromPrivateKeyBytes(seeds[1], true), generateKeyPairSigner()]
    : [generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
  const funder = funderPath && await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(funderPath, 'utf8'))));
  // Governance runs when the harness supplies the compiled governor and a buffer owned by the governance PDA.
  const governor = process.env.COUNTERFLOW_GOVERNOR_KEYPAIR && await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.COUNTERFLOW_GOVERNOR_KEYPAIR, 'utf8'))));
  const upgradeBuffer = process.env.COUNTERFLOW_UPGRADE_BUFFER;
  assert.equal(!governor, !upgradeBuffer, 'set COUNTERFLOW_GOVERNOR_KEYPAIR and COUNTERFLOW_UPGRADE_BUFFER together');
  const participants = [creator, holder, publisher, treasury, ...(governor ? [governor] : [])];
  if (!funder) for (const who of participants) {
    const signature = await raw('requestAirdrop', [who.address, 20_000_000_000, { commitment: 'confirmed' }]);
    for (let i = 0; i < 60 && !(await raw('getSignatureStatuses', [[signature]])).value[0]?.confirmationStatus; i++) await sleep(500);
  }

  let lastBlockhash = '';
  async function freshLifetime() {
    for (;;) { const life = await rpc.lifetime(); if (life.blockhash !== lastBlockhash) { lastBlockhash = life.blockhash; return life; } await sleep(200); }
  }
  // `wire`: rebroadcast the identical signed bytes while unconfirmed. Public RPCs drop packets;
  // the same signature can execute at most once, so this never duplicates an effect.
  async function waitFor(signature, level = 'confirmed', wire) {
    for (let i = 0; i < 240; i++) {
      if (wire && i % 4 === 3) await raw('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]).catch(() => {});
      const status = await rpc.status(signature);
      if (status?.err) return status;
      if (status && (status.confirmationStatus === level || status.confirmationStatus === 'finalized')) return status;
      await sleep(500);
    }
    throw new Error(`Timed out waiting for ${signature}`);
  }
  if (funder) {
    await stage('fund participants', funder, participants.map(who =>
      getTransferSolInstruction({ source: funder, destination: who.address, amount: fundLamports })));
    // Return leftovers whether the run passes or fails. Drain to zero: a remainder below rent exemption is refused.
    t.after(async () => {
      for (const who of participants) {
        try {
          const left = BigInt((await raw('getBalance', [who.address, { commitment: 'confirmed' }])).value) - 5_000n;
          if (left > 0n) await stage('return leftover SOL', who, [getTransferSolInstruction({ source: who, destination: funder.address, amount: left })]);
        } catch (error) { console.error('leftover return failed for', who.address, error.message); }
      }
    });
  }
  async function landed(signature) {
    // A load-balanced public RPC may confirm a status on one node before another serves the transaction.
    for (let i = 0; i < 20; i++) {
      const tx = await raw('getTransaction', [signature, { encoding: 'base64', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
      if (tx) return tx;
      await sleep(1500);
    }
    throw new Error(`Confirmed transaction ${signature} was not served by getTransaction`);
  }
  // Every stage goes through the production client path: v1 compile, exact-message wallet check,
  // genesis-pinned simulation, broadcast, then a confirmed receipt with logs, fee and CU.
  async function stage(name, feePayer, instructions, extraSigners = []) {
    const unsigned = compileNativeV1(feePayer.address, instructions, await freshLifetime());
    const signed = extraSigners.length
      ? await signTransaction([feePayer.keyPair, ...extraSigners.map(s => s.keyPair)], unsigned)
      : await signWith(feePayer, unsigned);
    assert.equal(getCompiledTransactionMessageDecoder().decode(signed.messageBytes).version, 1);
    const bytes = encoder.encode(signed).length;
    const receipt = await rpc.submit(signed);
    assert.notEqual(receipt.status, 'simulation-failed', `${name}: ${JSON.stringify(receipt.simulation?.err, (_, v) => typeof v === 'bigint' ? v.toString() : v)}\n${receipt.simulation?.logs?.join('\n')}`);
    const status = await waitFor(receipt.signature, 'confirmed', getBase64EncodedWireTransaction(signed));
    assert.equal(status.err, null, name);
    const tx = await landed(receipt.signature);
    assert.equal(tx.version, 1, `${name} landed as v1`);
    const record = { name, signature: receipt.signature, bytes, slot: tx.slot, fee: tx.meta.fee, cu: tx.meta.computeUnitsConsumed };
    evidence.stages.push(record);
    return { ...record, logs: tx.meta.logMessages, signed };
  }
  // A signed transaction that must be rejected in preflight with the expected custom error.
  async function rejected(name, feePayer, instructions, code) {
    const unsigned = compileNativeV1(feePayer.address, instructions, await freshLifetime());
    const signed = await signWith(feePayer, unsigned);
    const result = await rpc.submit(signed);
    assert.equal(result.status, 'simulation-failed', `${name} must fail preflight`);
    if (code !== undefined) assert.deepEqual(result.simulation.err, { InstructionError: [0n, { Custom: BigInt(code) }] }, name);
    note(`rejected: ${name}`, { err: JSON.stringify(result.simulation.err, (_, v) => typeof v === 'bigint' ? v.toString() : v) });
    return signed;
  }
  // Forces an on-chain failure (no preflight) to prove the runtime rolls back all state but the fee.
  async function landedFailure(name, signed, snapshot) {
    const before = await snapshot();
    const signature = await raw('sendTransaction', [getBase64EncodedWireTransaction(signed), { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]);
    const status = await waitFor(signature);
    assert.ok(status.err, `${name} must fail on chain`);
    const tx = await landed(signature);
    assert.deepEqual(await snapshot(), before, `${name} must roll back`);
    note(`landed failure rolled back: ${name}`, { signature, err: json(status.err), fee: tx.meta.fee });
  }
  const account = async address => {
    const value = await rpc.account(address);
    assert.ok(value, `${address} missing`);
    return value;
  };
  const tokenAmount = async address => {
    const value = await rpc.account(address);
    return value ? new DataView(value.data.buffer, value.data.byteOffset, value.data.byteLength).getBigUint64(64, true) : 0n;
  };
  const slot = async () => BigInt(await raw('getSlot', [{ commitment: 'confirmed' }]));
  const rent = async size => BigInt(await raw('getMinimumBalanceForRentExemption', [size]));

  evidence.anchorSlot = String(await raw('getSlot', [{ commitment: 'finalized' }]));
  // 1. Quote asset: an ordinary SPL mint funded to both wallets.
  const quoteAta = owner => token.findAssociatedTokenPda({ owner, mint: quoteMint.address, tokenProgram: TOKEN_PROGRAM }).then(([a]) => a);
  const [creatorQuote, holderQuote] = await Promise.all([quoteAta(creator.address), quoteAta(holder.address)]);
  await stage('quote mint and wallets', creator, [
    getCreateAccountInstruction({ payer: creator, newAccount: quoteMint, space: token.getMintSize(), lamports: await rent(token.getMintSize()), programAddress: TOKEN_PROGRAM }),
    token.getInitializeMint2Instruction({ mint: quoteMint.address, decimals: 6, mintAuthority: creator.address }),
    token.getCreateAssociatedTokenIdempotentInstruction({ payer: creator, owner: creator.address, mint: quoteMint.address, ata: creatorQuote }),
    token.getCreateAssociatedTokenIdempotentInstruction({ payer: creator, owner: holder.address, mint: quoteMint.address, ata: holderQuote }),
    token.getMintToCheckedInstruction({ mint: quoteMint.address, token: creatorQuote, mintAuthority: creator, amount: 5_000n * SCALE, decimals: 6 }),
    token.getMintToCheckedInstruction({ mint: quoteMint.address, token: holderQuote, mintAuthority: creator, amount: 40_000n * SCALE, decimals: 6 }),
  ], [quoteMint]);

  // 2. Creation: atomic launch; verify supply, authorities, hook and metadata from chain state.
  const launch = await buildNativeLaunch({ creator: creator.address, quoteMint: quoteMint.address,
    nonce: crypto.getRandomValues(new Uint8Array(32)), name: 'Counterflow Rehearsal', symbol: 'CFTEST', uri: 'https://counterflow.tech/rehearsal.json' });
  const launchStage = await stage('launch (CFLNCH01)', creator, [launch.instruction]);
  const c = launch.accounts, baseMint = c.baseMint;
  const mint = token2022.getMintDecoder().decode((await account(baseMint)).data);
  assert.equal(mint.supply, SUPPLY); assert.equal(mint.decimals, 6);
  assert.equal(mint.mintAuthority.__option, 'None'); assert.equal(mint.freezeAuthority.__option, 'None');
  const hookExt = mint.extensions.value.find(e => e.__kind === 'TransferHook');
  assert.equal(hookExt.programId, HOOK_PROGRAM); assert.equal(hookExt.authority, '11111111111111111111111111111111', 'hook authority revoked');
  const metadata = mint.extensions.value.find(e => e.__kind === 'TokenMetadata');
  assert.equal(metadata.name, 'Counterflow Rehearsal'); assert.equal(metadata.symbol, 'CFTEST');
  assert.equal(await tokenAmount(c.baseVault), SUPPLY);
  assert.equal(await tokenAmount(c.quoteVault), 0n);
  assert.ok(launchStage.logs.some(l => l.startsWith('Program data: Q0ZfTEFVTkNIXzE=')));
  note('launch verified', { baseMint, market: c.market, supply: SUPPLY.toString(), hook: HOOK_PROGRAM });
  Object.assign(evidence, { publisher: publisher.address, treasury: treasury.address, market: c.market, baseMint, quoteMint: quoteMint.address, creator: creator.address, holder: holder.address });

  // 3. Enrollment: independent ML-DSA-44 credential per user, prepared verifier rows, proof of possession.
  const hex = bytes => Buffer.from(bytes).toString('hex');
  const identity = identityPath ? (existsSync(identityPath) ? JSON.parse(readFileSync(identityPath, 'utf8')) : { genesis, deployment: hex(randomBytes(32)), seeds: {} }) : null;
  if (identity) assert.equal(identity.genesis, genesis, 'COUNTERFLOW_IDENTITY_STATE belongs to another cluster');
  const deployment = identity ? Uint8Array.from(Buffer.from(identity.deployment, 'hex')) : crypto.getRandomValues(new Uint8Array(32));
  const saveIdentity = () => writeFileSync(identityPath, JSON.stringify(identity, null, 2), { mode: 0o600 });
  if (identity && !existsSync(identityPath)) saveIdentity();
  const longLivedCredential = (label, owner) => {
    if (!identity) return ml_dsa44.keygen();
    let entry = identity.seeds[label];
    if (entry && entry.owner !== owner) throw new Error(`${label} identity state belongs to ${entry.owner}, not ${owner}`);
    if (!entry) { entry = identity.seeds[label] = { owner, seed: hex(randomBytes(32)) }; saveIdentity(); }
    return ml_dsa44.keygen(Uint8Array.from(Buffer.from(entry.seed, 'hex')));
  };
  // Enrolls once; afterwards verifies the existing profile holds this deployment and exactly this ML-DSA key.
  const enrollLongLived = async (label, signer, a, credential) => {
    const existing = (await raw('getAccountInfo', [a.profile, { encoding: 'base64', commitment: 'confirmed' }])).value;
    if (existing) {
      const data = Uint8Array.from(Buffer.from(existing.data[0], 'base64'));
      const active = decodeActiveProfile(a, { address: a.profile, programAddress: existing.owner, data });
      assert.deepEqual(active.deployment, deployment, `${label} profile is bound to another deployment id`);
      assert.deepEqual(data.slice(88, 88 + 1312), Uint8Array.from(credential.publicKey), `${label} profile holds a different ML-DSA key`);
      note(`${label} profile reused`, { profile: a.profile, epoch: String(active.epoch), nonce: String(active.nonce) });
      return;
    }
    await stage(`${label} enrollment`, signer, [enrollProfile(a, deployment, credential.publicKey)]);
    for (let row = 0; row < 4; row++) await stage(`${label} verifier row ${row + 1}`, signer, [prepareProfile(a)]);
    await stage(`${label} activation`, signer, [activateProfile(a, ml_dsa44.sign(enrollmentMessage(a, deployment, credential.publicKey), credential.secretKey))]);
  };
  const users = {};
  for (const [label, signer] of [['creator', creator], ['holder', holder]]) {
    const a = await deriveNativeMarketAccounts(signer.address, baseMint, quoteMint.address);
    const credential = ml_dsa44.keygen();
    await stage(`${label} enrollment`, signer, [enrollProfile(a, deployment, credential.publicKey)]);
    for (let row = 0; row < 4; row++) await stage(`${label} verifier row ${row + 1}`, signer, [prepareProfile(a)]);
    await stage(`${label} activation`, signer, [activateProfile(a, ml_dsa44.sign(enrollmentMessage(a, deployment, credential.publicKey), credential.secretKey))]);
    const profile = async () => decodeActiveProfile(a, await account(a.profile));
    assert.equal((await profile()).nonce, 0n);
    // 4. Funding: canonical custody accounts, then an ordinary deposit from the wallet.
    await stage(`${label} custody accounts (CFATAS01)`, signer, [await prepareVaultTokenAccounts(a)]);
    const deposit = label === 'holder' ? 35_000n * SCALE : 2_000n * SCALE;
    await stage(`${label} quote deposit`, signer, [await depositNativeQuote(a, deposit)]);
    assert.equal(await tokenAmount(a.quoteUser), deposit);
    users[label] = { signer, a, credential, profile, funding: await deriveNativeFundingAccounts(a) };
  }  // The reward publisher enrolls its own ML-DSA-44 key: publication needs it as well as Ed25519.
  const pub = { a: await deriveNativeMarketAccounts(publisher.address, baseMint, quoteMint.address), credential: longLivedCredential('publisher', publisher.address) };
  await enrollLongLived('publisher', publisher, pub.a, pub.credential);

  const h = users.holder;
  const market = async () => decodeNativeMarket(h.a, await account(c.market));

  // 5. Trading: every order is ML-DSA signed over the exact intent and checked against the model.
  async function order(user, side, amount, minBps = 10_000n) {
    const state = await market();
    const quote = swap(state, side, amount);
    const p = await user.profile();
    const terms = { ...p, phase: state.phase, side, expirySlot: (await slot()) + 150n,
      maxInput: amount, minOutput: quote.output * minBps / 10_000n, maxFee: quote.fee + 1n };
    const built = buildNativeOrder(user.a, terms);
    return { quote, terms, built, proof: ml_dsa44.sign(built.intent, user.credential.secretKey) };
  }
  async function settle(name, user, prepared) {
    const before = { base: await tokenAmount(user.a.baseUser), quote: await tokenAmount(user.a.quoteUser) };
    const result = await stage(name, user.signer, [prepared.built.instruction(prepared.proof)]);
    assert.ok(result.logs.includes(`Program ${HOOK_PROGRAM} success`), `${name}: hook executed`);
    assert.equal((await user.profile()).nonce, prepared.terms.nonce + 1n, `${name}: nonce advanced`);
    assert.deepEqual(await market(), prepared.quote.next, `${name}: market equals model`);
    const buy = prepared.terms.side === 'buy';
    assert.equal(await tokenAmount(user.a.baseUser), buy ? before.base + prepared.quote.output : before.base - prepared.quote.input);
    assert.equal(await tokenAmount(user.a.quoteUser), buy ? before.quote - prepared.quote.input : before.quote + prepared.quote.output);
    assert.ok(!(await rpc.account(buy ? user.a.buyPermit : user.a.sellPermit))?.data.some(Boolean), `${name}: permit cleared`);
    return result;
  }
  const firstBuy = await order(h, 'buy', 1_000n * SCALE, 6_000n);
  await settle('curve buy', h, firstBuy);
  await settle('creator curve buy', users.creator, await order(users.creator, 'buy', 500n * SCALE, 6_000n));

  // Replay, tamper, forged signature and rollback on a real runtime.
  const sell = await order(h, 'sell', (await tokenAmount(h.a.baseUser)) / 5n);
  // Same-owner substitute account reaches the ML-DSA intent binding (Custom 6); a foreign account fails ownership first.
  const alternate = await generateKeyPairSigner();
  await stage('alternate quote account owned by the holder profile', holder, [
    getCreateAccountInstruction({ payer: holder, newAccount: alternate, space: token.getTokenSize(), lamports: await rent(token.getTokenSize()), programAddress: TOKEN_PROGRAM }),
    token.getInitializeAccount3Instruction({ account: alternate.address, mint: quoteMint.address, owner: h.a.profile }),
  ], [alternate]);
  const tampered = buildNativeOrder({ ...h.a, quoteUser: alternate.address }, sell.terms).instruction(sell.proof);
  const tamperSigned = await rejected('changed destination under the same ML-DSA proof', h.signer, [tampered], 6);
  const foreign = buildNativeOrder({ ...h.a, quoteUser: users.creator.a.quoteUser }, sell.terms).instruction(sell.proof);
  await rejected('destination owned by another profile', h.signer, [foreign]);
  const replaySigned = await rejected('replayed curve buy (consumed nonce)', h.signer, [firstBuy.built.instruction(firstBuy.proof)], 2);
  const snapshot = async () => ({ market: await market(), base: await tokenAmount(h.a.baseUser), quote: await tokenAmount(h.a.quoteUser),
    nonce: (await h.profile()).nonce, other: await tokenAmount(users.creator.a.quoteUser), alternate: await tokenAmount(alternate.address) });
  await landedFailure('replayed order', replaySigned, snapshot);
  await landedFailure('tampered order', tamperSigned, snapshot);
  const forged = { ...tamperSigned, signatures: { [h.signer.address]: new Uint8Array(64).fill(42) } };
  let forgedOutcome;
  try { const r = await rpc.submit(forged); forgedOutcome = r.status === 'simulation-failed' ? json(r.simulation.err) : r.status; }
  catch (error) { forgedOutcome = String(error.message ?? error); }
  assert.match(forgedOutcome, /signature/i, `forged signature outcome: ${forgedOutcome}`);
  assert.equal((await h.profile()).nonce, sell.terms.nonce, 'forged signature consumed nothing');
  note('forged conventional signature rejected', { outcome: forgedOutcome });
  const wrongKey = ml_dsa44.keygen();
  const wrongProof = buildNativeOrder(h.a, sell.terms).instruction(ml_dsa44.sign(sell.built.intent, wrongKey.secretKey));
  await rejected('order signed by an unenrolled ML-DSA key', h.signer, [wrongProof]);
  await settle('curve sell', h, sell);

  // 6. Graduation: threshold-crossing buy, then permissionless migration that keeps the same mint.
  const finalBuy = await order(h, 'buy', 22_000n * SCALE);
  assert.ok(finalBuy.quote.unspent > 0n, 'final buy clips at the threshold');
  await settle('threshold-crossing curve buy', h, finalBuy);
  const ready = await market();
  assert.equal(ready.phase, 'ready'); assert.equal(ready.reserve, GRADUATION_RESERVE);
  assert.equal(await tokenAmount(c.quoteVault), ready.reserve + ready.fees);
  const mintBefore = Uint8Array.from((await account(baseMint)).data);
  const migration = await stage('permissionless graduation', holder, [graduateMarket(h.a)]);
  assert.deepEqual(await market(), graduate(ready));
  assert.deepEqual(Uint8Array.from((await account(baseMint)).data), mintBefore, 'mint and hook unchanged by graduation');
  assert.ok(migration.logs.some(l => l.startsWith(`Program data: ${Buffer.from('CF_MIGRATE_1').toString('base64')} `)));

  // 7. Native AMM.
  await settle('AMM buy', h, await order(h, 'buy', 100n * SCALE));
  await settle('AMM sell', h, await order(h, 'sell', (await tokenAmount(h.a.baseUser)) / 10n));
  const amm = await market();
  assert.equal(await tokenAmount(c.quoteVault), amm.ammQuote + amm.fees);
  assert.equal(await tokenAmount(c.baseVault), amm.ammBase + amm.baseFees + amm.unallocatedBase);

  // Expiry, concurrency and interrupted submission on the real runtime.
  const stale = await order(h, 'buy', 10n * SCALE);
  const expired = buildNativeOrder(h.a, { ...stale.terms, expirySlot: (await slot()) - 1n });
  await rejected('order past its expiry slot', h.signer, [expired.instruction(ml_dsa44.sign(expired.intent, h.credential.secretKey))]);
  const raceA = await order(h, 'buy', 10n * SCALE), raceB = await order(h, 'buy', 11n * SCALE);
  assert.equal(raceA.terms.nonce, raceB.terms.nonce);
  const raceSigned = [];
  for (const prepared of [raceA, raceB]) raceSigned.push(await signWith(holder, compileNativeV1(holder.address, [prepared.built.instruction(prepared.proof)], await freshLifetime())));
  const raceSigs = await Promise.all(raceSigned.map(tx => raw('sendTransaction', [getBase64EncodedWireTransaction(tx), { encoding: 'base64', skipPreflight: true, maxRetries: 0 }])));
  const raceStatus = await Promise.all(raceSigs.map(sig => waitFor(sig)));
  assert.equal(raceStatus.filter(st => st.err === null).length, 1, 'exactly one same-nonce order lands');
  assert.equal((await h.profile()).nonce, raceA.terms.nonce + 1n);
  note('concurrent same-nonce orders: exactly one landed', { errors: raceStatus.map(st => json(st.err)) });
  const winner = raceSigned[raceStatus.findIndex(st => st.err === null)];
  evidence.extraTrades = [raceSigs[raceStatus.findIndex(st => st.err === null)]];
  const beforeResend = await snapshot();
  const resend = await raw('sendTransaction', [getBase64EncodedWireTransaction(winner), { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]).catch(error => error.message);
  await sleep(3000);
  assert.deepEqual(await snapshot(), beforeResend, 'resubmitting a landed transaction executes nothing');
  note('resubmission of a landed transaction is a no-op', { response: String(resend).slice(0, 120) });

  // 8. Withdrawals: protected quote and base exits to the owner's wallet.
  const quoteOut = 1_000n * SCALE, baseOut = (await tokenAmount(h.a.baseUser)) / 4n;
  let p = await h.profile();
  const qw = await buildNativeQuoteWithdrawal(h.a, { ...p, amount: quoteOut, expirySlot: (await slot()) + 150n });
  const walletQuoteBefore = await tokenAmount(h.funding.walletQuote);
  await stage('protected quote withdrawal', holder, [qw.instruction(ml_dsa44.sign(qw.intent, h.credential.secretKey))]);
  assert.equal(await tokenAmount(h.funding.walletQuote), walletQuoteBefore + quoteOut);
  p = await h.profile();
  const bw = await buildNativeTransfer(h.a, { ...p, operation: 'withdraw', source: h.a.baseUser, destination: h.funding.walletBase,
    amount: baseOut, expirySlot: (await slot()) + 150n });
  await stage('protected base withdrawal', holder, [bw.instruction(ml_dsa44.sign(bw.intent, h.credential.secretKey))]);
  assert.equal(await tokenAmount(h.funding.walletBase), baseOut);

  // Hook enforcement: an ordinary owner-signed Token-2022 transfer without a vault permit must fail.
  const [creatorWalletBase] = await token.findAssociatedTokenPda({ owner: creator.address, mint: baseMint, tokenProgram: TOKEN_2022_PROGRAM });
  const [permit] = await (await import('@solana/kit')).getProgramDerivedAddress({ programAddress: VAULT_PROGRAM,
    seeds: [new TextEncoder().encode('transfer-permit'), getAddressEncoder().encode(h.funding.walletBase), getAddressEncoder().encode(creatorWalletBase)] });
  const direct = token2022.getTransferCheckedInstruction({ source: h.funding.walletBase, mint: baseMint, destination: creatorWalletBase,
    authority: holder, amount: 1n, decimals: 6 });
  const withHookAccounts = { ...direct, accounts: [...direct.accounts,
    { address: h.a.extra, role: 0 }, { address: h.a.policy, role: 0 }, { address: VAULT_PROGRAM, role: 0 }, { address: permit, role: 0 }, { address: HOOK_PROGRAM, role: 0 }] };
  const unsignedDirect = compileNativeV1(holder.address, [withHookAccounts], await freshLifetime());
  const directSigned = await signWith(holder, unsignedDirect);
  const directResult = await rpc.submit(directSigned);
  assert.equal(directResult.status, 'simulation-failed', 'unpermitted hooked transfer must fail');
  assert.ok(directResult.simulation.logs.some(l => l.includes(`Program ${HOOK_PROGRAM} failed`) || l.includes(`Program ${HOOK_PROGRAM} consumed`)), 'failure comes from the hook');
  note('direct Token-2022 transfer without permit rejected by hook', { logs: directResult.simulation.logs.filter(l => l.includes(HOOK_PROGRAM) || l.includes('Error')).slice(-4) });
  note('withdrawn base tokens in an ordinary wallet cannot move without a vault permit (by design; see checklist item 7)');
  // Wallet-held tokens remain movable only through an ML-DSA-authorized vault transfer.
  p = await h.profile();
  const back = await buildNativeTransfer(h.a, { ...p, operation: 'transfer', source: h.funding.walletBase, destination: h.a.baseUser,
    amount: 1_000n, expirySlot: (await slot()) + 150n });
  const custodyBefore = await tokenAmount(h.a.baseUser);
  await stage('protected transfer from wallet back to custody', holder, [back.instruction(ml_dsa44.sign(back.intent, h.credential.secretKey))]);
  assert.equal(await tokenAmount(h.a.baseUser), custodyBefore + 1_000n);
  assert.equal(await tokenAmount(h.funding.walletBase), baseOut - 1_000n);

  // 9. Creator claim (both fee assets into the creator's protected custody).
  const cu = users.creator;
  const before = decodeNativeRewards(cu.a, await account(c.market));
  const creatorBase = await tokenAmount(cu.a.baseUser), creatorQuoteBal = await tokenAmount(cu.a.quoteUser);
  await stage('creator fee claim', creator, [claimCreatorRewards(cu.a, before.creatorPaid)]);
  assert.equal(await tokenAmount(cu.a.quoteUser), creatorQuoteBal + before.creatorClaimable.quote);
  assert.equal(await tokenAmount(cu.a.baseUser), creatorBase + before.creatorClaimable.base);
  await rejected('repeated creator claim with stale counters', creator, [claimCreatorRewards(cu.a, before.creatorPaid)]);

  // 9b. Protocol share: only the compiled treasury, only into its own active protected profile.
  await rejected('protocol claim by a non-treasury signer', creator, [claimProtocolFees(cu.a, before.protocolPaid)]);
  const tr = { a: await deriveNativeMarketAccounts(treasury.address, baseMint, quoteMint.address), credential: longLivedCredential('treasury', treasury.address) };
  await enrollLongLived('treasury', treasury, tr.a, tr.credential);
  const protocolBefore = decodeNativeRewards(tr.a, await account(c.market));
  assert.ok(protocolBefore.protocolClaimable.quote > 0n, 'trading produced a protocol share');
  await stage('protocol fee claim', treasury, [claimProtocolFees(tr.a, protocolBefore.protocolPaid)]);
  assert.equal(await tokenAmount(tr.a.quoteUser), protocolBefore.protocolClaimable.quote);
  assert.equal(await tokenAmount(tr.a.baseUser), protocolBefore.protocolClaimable.base);
  await rejected('repeated protocol claim with stale counters', treasury, [claimProtocolFees(tr.a, protocolBefore.protocolPaid)], 120);

  // 10. Holder epoch: publish an immutable root signed by the test publisher, then claim with a proof.
  const rewards = decodeNativeRewards(h.a, await account(c.market));
  const start = rewards.epochEnd, end = start + 150n;
  while ((await slot()) < end + 32n) await sleep(1000);
  const q = rewards.allocation.quote.holders - rewards.holderPaid.quote - rewards.reserved.quote;
  const b = rewards.allocation.base.holders - rewards.holderPaid.base - rewards.reserved.base;
  const leaf = await holderRewardLeaf(c.market, end, holder.address, q, b);
  const sibling = await holderRewardLeaf(c.market, end, creator.address, 0n, 0n);
  const root = await rewardNode(leaf, sibling);
  assert.ok(await verifyHolderProof(c.market, end, holder.address, q, b, [sibling], root));
  const sourceHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ market: c.market, start: String(start), end: String(end) }))));
  const epochBytes = await rewardEpochSigningBytes(publisher.address, c.market, decodeActiveProfile(pub.a, await account(pub.a.profile)), rewardEpochTerms(start, end, q, b, root, sourceHash));
  const intruder = ml_dsa44.keygen();
  await rejected('epoch publish with a forged ML-DSA proof (valid Ed25519)', publisher,
    [await publishRewardEpoch(publisher.address, c.market, start, end, q, b, root, sourceHash, ml_dsa44.sign(epochBytes, intruder.secretKey))], 6);
  const alteredSource = Uint8Array.from(sourceHash); alteredSource[0] ^= 1;
  await rejected('epoch publish whose ML-DSA proof covers different terms', publisher,
    [await publishRewardEpoch(publisher.address, c.market, start, end, q, b, root, alteredSource, ml_dsa44.sign(epochBytes, pub.credential.secretKey))], 6);
  await stage('publish holder epoch', publisher, [await publishRewardEpoch(publisher.address, c.market, start, end, q, b, root, sourceHash, ml_dsa44.sign(epochBytes, pub.credential.secretKey))]);
  const epoch = await deriveRewardEpoch(c.market, end);
  assert.deepEqual(decodeRewardEpoch(c.market, epoch, end, await account(epoch)).totals, { quote: q, base: b });
  const hb = await tokenAmount(h.a.baseUser), hq = await tokenAmount(h.a.quoteUser);
  const forgedClaim = await claimHolderRewards(h.a, end, q + 1n, b, [sibling]);
  await rejected('holder claim with inflated amount', holder, [forgedClaim]);
  await stage('holder reward claim', holder, [await claimHolderRewards(h.a, end, q, b, [sibling])]);
  assert.equal(await tokenAmount(h.a.baseUser), hb + b); assert.equal(await tokenAmount(h.a.quoteUser), hq + q);
  const receipt = await deriveHolderClaim(epoch, holder.address);
  assert.deepEqual(decodeHolderClaim(epoch, holder.address, receipt, await account(receipt)), { quote: q, base: b });
  await rejected('duplicate holder claim', holder, [await claimHolderRewards(h.a, end, q, b, [sibling])]);

  // 11. Reconciliation: vault balances equal reserves plus unpaid fee liabilities.
  const final = decodeNativeRewards(h.a, await account(c.market));
  const s = final.state;
  const quoteLiability = s.fees - final.creatorPaid.quote - final.holderPaid.quote - final.protocolPaid.quote;
  const baseLiability = s.baseFees - final.creatorPaid.base - final.holderPaid.base - final.protocolPaid.base;
  assert.equal(await tokenAmount(c.quoteVault), s.ammQuote + quoteLiability, 'quote vault reconciles');
  assert.equal(await tokenAmount(c.baseVault), s.ammBase + s.unallocatedBase + baseLiability, 'base vault reconciles');
  const alloc = allocateFees(s.fees);
  note('reconciled', { quoteVault: String(await tokenAmount(c.quoteVault)), ammQuote: String(s.ammQuote), quoteFees: String(s.fees),
    protocolQuote: String(alloc.protocol), protocolPaid: String(final.protocolPaid.quote), creatorPaid: String(final.creatorPaid.quote), holderPaid: String(final.holderPaid.quote) });

  // Governance: the upgrade authority of a Counterflow program is the vault PDA, which signs only
  // for a proposal approved by the governor's ML-DSA key and only after the timelock.
  if (governor) {
    const gov = { a: await deriveNativeMarketAccounts(governor.address, baseMint, quoteMint.address), credential: longLivedCredential('governor', governor.address) };
    await enrollLongLived('governor', governor, gov.a, gov.credential);
    const target = HOOK_PROGRAM, buffer = upgradeBuffer;
    const programData = await programDataAddress(target);
    const authorityBytes = Buffer.from((await account(programData)).data).subarray(13, 45);
    assert.equal(getAddressDecoder().decode(authorityBytes), await upgradeAuthority(), 'hook upgrade authority is the governance PDA');
    const deployedSlot = Buffer.from((await account(programData)).data).readBigUInt64LE(4);
    const hash = await governedBufferHash(await account(buffer));
    const govProfile = decodeActiveProfile(gov.a, await account(gov.a.profile));
    const intent = await upgradeSigningBytes(governor.address, govProfile, UpgradeAction.Upgrade, target, buffer, hash);
    await rejected('upgrade proposal with a forged ML-DSA proof (valid Ed25519)', governor,
      [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, ml_dsa44.keygen().secretKey))], 6);
    await rejected('upgrade proposal by a non-governor signer', creator,
      [await proposeUpgrade(creator.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, gov.credential.secretKey))]);
    const otherTarget = await upgradeSigningBytes(governor.address, govProfile, UpgradeAction.Finalize, target, target, new Uint8Array(32));
    await rejected('governor proof for one action reused for another', governor,
      [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(otherTarget, gov.credential.secretKey))], 6);
    await stage('governed upgrade proposal (ML-DSA)', governor, [await proposeUpgrade(governor.address, UpgradeAction.Upgrade, target, buffer, ml_dsa44.sign(intent, gov.credential.secretKey))]);
    const proposal = decodeUpgradeProposal(await account(await upgradeProposalAddress(target, buffer)));
    assert.deepEqual(proposal.bufferHash, hash);
    assert.equal(decodeActiveProfile(gov.a, await account(gov.a.profile)).nonce, govProfile.nonce + 1n, 'governance consumes the profile nonce');
    await rejected('upgrade execution before the timelock', holder, [await executeUpgrade(holder.address, governor.address, target, buffer)], 130);
    note('upgrade proposal recorded', { dueSlot: String(proposal.dueSlot), bufferHash: hex(hash) });
    while ((await slot()) < proposal.dueSlot) await sleep(1000);
    // Permissionless: any account can execute a due proposal; only the approved bytes can land.
    await stage('governed upgrade execution (permissionless)', holder, [await executeUpgrade(holder.address, governor.address, target, buffer)]);
    const upgradedSlot = Buffer.from((await account(programData)).data).readBigUInt64LE(4);
    assert.ok(upgradedSlot > deployedSlot, 'program data records the new deployment slot');
    assert.equal(await rpc.account(buffer), null, 'the loader consumed the approved buffer');
    assert.equal(await rpc.account(await upgradeProposalAddress(target, buffer)), null, 'the executed proposal is closed');
    note('governed upgrade executed', { target, deployedSlot: String(deployedSlot), upgradedSlot: String(upgradedSlot) });
  }

  // Finality: the last stage reaches finalized commitment on this validator.
  await waitFor(evidence.stages.at(-1).signature, 'finalized');
  note('last stage finalized', { signature: evidence.stages.at(-1).signature });
  evidence.maxBytes = Math.max(...evidence.stages.map(s => s.bytes));
  writeFileSync(evidencePath, JSON.stringify(evidence, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
});
