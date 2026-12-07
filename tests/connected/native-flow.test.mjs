// Connected native rehearsal against a real solana-test-validator (not LiteSVM/Mollusk).
// Requires: COUNTERFLOW_RPC=http://127.0.0.1:<port>/ with the vault/hook ELFs preloaded at their
// program IDs, and COUNTERFLOW_PUBLISHER_KEYPAIR=<path to a 64-byte JSON key> whose public key was
// compiled into the vault via COUNTERFLOW_REWARD_PUBLISHER. Writes evidence to COUNTERFLOW_EVIDENCE.
// Source requirements: checklist items 2 (v1 envelopes on a real runtime), 4 (connected flow),
// 7 (hook/permit enforcement, replay, rollback) and 10 (reward publish/claim reconciliation).
// COUNTERFLOW_VALIDATOR_CONTROL=<connected-validator-control.sh> is required: the flow restarts the
// validator on the same ledger.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
  createKeyPairSignerFromBytes, generateKeyPairSigner, getAddressEncoder, getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder, signTransaction,
} from '@solana/kit';
import { getCreateAccountInstruction } from '@solana-program/system';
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
  claimCreatorRewards, claimHolderRewards, decodeHolderClaim, decodeNativeRewards, decodeRewardEpoch,
  deriveHolderClaim, deriveRewardEpoch, holderRewardLeaf, publishRewardEpoch, rewardNode, verifyHolderProof,
} from '../../packages/solana/native-rewards.ts';
import { deriveNativeMarketAccounts } from '../../packages/solana/native-market.ts';
import { LOCAL_CHAIN, compileNativeV1, signNativeLocalTransaction } from '../../packages/solana/native-transaction.ts';
import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';

const endpoint = process.env.COUNTERFLOW_RPC;
const publisherPath = process.env.COUNTERFLOW_PUBLISHER_KEYPAIR;
const evidencePath = process.env.COUNTERFLOW_EVIDENCE ?? 'target/connected/evidence.json';
const encoder = getTransactionEncoder(), decoder = getTransactionDecoder();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);

// Same bounded retry as the client transport: only reads whose connection failed before any response
// (a pooled socket to a restarted validator); never sends, HTTP or JSON-RPC errors.
async function raw(method, params) {
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      break;
    } catch (error) {
      if (attempt >= 2 || method === 'sendTransaction' || !(error instanceof TypeError)) throw error;
      await sleep(250 * (attempt + 1));
    }
  }
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

function fixtureWallet(signer) {
  const account = { address: signer.address, publicKey: Uint8Array.from(getAddressEncoder().encode(signer.address)),
    chains: [LOCAL_CHAIN], features: [SolanaSignTransaction] };
  const feature = { version: '1.0.0', supportedTransactionVersions: [1],
    async signTransaction(...inputs) {
      return Promise.all(inputs.map(async ({ transaction }) => ({
        signedTransaction: Uint8Array.from(encoder.encode(await signTransaction([signer.keyPair], decoder.decode(transaction)))),
      })));
    } };
  return { account, wallet: { accounts: [account], chains: [LOCAL_CHAIN], features: { [SolanaSignTransaction]: feature } } };
}

const wallets = new Map();
async function signWith(signer, unsigned) {
  if (!wallets.has(signer.address)) wallets.set(signer.address, fixtureWallet(signer));
  const { wallet, account } = wallets.get(signer.address);
  return signNativeLocalTransaction(wallet, account, unsigned);
}

test('connected native flow on a real validator', { skip: !endpoint && 'COUNTERFLOW_RPC not set', timeout: 30 * 60_000 }, async () => {
  assert.ok(publisherPath, 'COUNTERFLOW_PUBLISHER_KEYPAIR is required');
  const genesis = await raw('getGenesisHash', []);
  const rpc = createLocalNativeRpc(endpoint, genesis);
  const evidence = { endpoint, genesis, version: await raw('getVersion', []), stages: [], checks: [] };
  const note = (check, detail = {}) => { evidence.checks.push({ check, ...detail }); };

  // Programs must be the executables under test, not placeholders.
  for (const program of [VAULT_PROGRAM, HOOK_PROGRAM]) {
    const info = await raw('getAccountInfo', [program, { encoding: 'base64' }]);
    assert.ok(info.value?.executable, `${program} must be deployed and executable`);
  }
  const feature = await raw('getAccountInfo', ['txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL', { encoding: 'base64' }]);
  note('enable_tx_v1 feature account present', { present: Boolean(feature.value) });

  const publisher = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(publisherPath, 'utf8'))));
  assert.notEqual(publisher.address, '92CudvFbL7Tyw2RkWC7NU1ehdNBSjy8FEG1TsJaN8wgz', 'connected tests never use the public fixture publisher');
  const [creator, holder, quoteMint] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
  for (const who of [creator, holder, publisher]) {
    const signature = await raw('requestAirdrop', [who.address, 20_000_000_000, { commitment: 'confirmed' }]);
    for (let i = 0; i < 60 && !(await raw('getSignatureStatuses', [[signature]])).value[0]?.confirmationStatus; i++) await sleep(500);
  }

  let lastBlockhash = '';
  async function freshLifetime() {
    for (;;) { const life = await rpc.lifetime(); if (life.blockhash !== lastBlockhash) { lastBlockhash = life.blockhash; return life; } await sleep(200); }
  }
  async function waitFor(signature, level = 'confirmed') {
    for (let i = 0; i < 240; i++) {
      const status = await rpc.status(signature);
      if (status?.err) return status;
      if (status && (status.confirmationStatus === level || status.confirmationStatus === 'finalized')) return status;
      await sleep(500);
    }
    throw new Error(`Timed out waiting for ${signature}`);
  }
  async function landed(signature) {
    return raw('getTransaction', [signature, { encoding: 'base64', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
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
    const status = await waitFor(receipt.signature);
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
  Object.assign(evidence, { publisher: publisher.address, market: c.market, baseMint, quoteMint: quoteMint.address, creator: creator.address, holder: holder.address });

  // 3. Enrollment: independent ML-DSA-44 credential per user, prepared verifier rows, proof of possession.
  const deployment = crypto.getRandomValues(new Uint8Array(32));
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
  }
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
  await stage('publish holder epoch', publisher, [await publishRewardEpoch(publisher.address, c.market, start, end, q, b, root, sourceHash)]);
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

  // 11a. Interrupted submission: a loopback proxy forwards the client's sendTransaction to the
  // validator and then drops the response, so the client cannot know whether it was accepted.
  // The client path must report submission-unknown without a duplicate send, and recovery follows
  // the client's reconcile rules (native-client.ts): read the signature status; declare expiry only
  // once the confirmed block height passes lastValidBlockHeight, then check status once more.
  let proxiedSends = 0;
  const upstream = new URL(endpoint);
  const proxy = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', async () => {
      const forwarded = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      const text = await forwarded.text();
      if (JSON.parse(body).method === 'sendTransaction') { proxiedSends++; request.socket.destroy(); return; }
      response.setHeader('content-type', 'application/json'); response.end(text);
    });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const preInterrupt = await snapshot();
  const pending = await order(h, 'sell', (await tokenAmount(h.a.baseUser)) / 10n);
  const pendingLife = await freshLifetime();
  const pendingSigned = await signWith(holder, compileNativeV1(holder.address, [pending.built.instruction(pending.proof)], pendingLife));
  let submitted;
  try { submitted = await createLocalNativeRpc(`http://127.0.0.1:${proxy.address().port}/`, genesis).submit(pendingSigned); }
  finally { proxy.close(); proxy.closeAllConnections(); }
  assert.equal(submitted.status, 'submission-unknown', 'a dropped send response is reported as unknown, never as success');
  assert.equal(proxiedSends, 1, 'the client sent the interrupted order exactly once');
  const pendingSig = submitted.signature;
  let interruption, lookups = 0;
  for (;;) {
    assert.ok(++lookups < 600, 'interrupted order never resolved');
    const st = await rpc.status(pendingSig);
    if (st?.err) assert.fail(`interrupted order failed on chain: ${json(st.err)}`);
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) { interruption = 'landed'; break; }
    if (!st && await rpc.blockHeight() > pendingLife.lastValidBlockHeight && !(await rpc.status(pendingSig))) { interruption = 'expired'; break; }
    await sleep(500);
  }
  assert.equal(interruption, 'landed', 'the validator accepted the forwarded order, so reconcile must find it');
  assert.equal((await h.profile()).nonce, preInterrupt.nonce + 1n, 'interrupted order consumed one nonce');
  assert.deepEqual(await market(), pending.quote.next, 'interrupted order applied exactly once');
  assert.equal(await tokenAmount(h.a.baseUser), preInterrupt.base - pending.quote.input);
  assert.equal(await tokenAmount(h.a.quoteUser), preInterrupt.quote + pending.quote.output);
  evidence.extraTrades.push(pendingSig);
  const pendingWire = getBase64EncodedWireTransaction(pendingSigned);
  const afterRecovery = await snapshot();
  await raw('sendTransaction', [pendingWire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]).catch(() => {});
  await sleep(3000);
  assert.deepEqual(await snapshot(), afterRecovery, 'rebroadcasting the interrupted bytes after recovery executes nothing');
  note('interrupted submission reconciled without a duplicate send', { signature: pendingSig, sends: proxiedSends, lookups });

  // 11b. Restart: graceful validator exit and restart on the same ledger. Finalized history and
  // state must be unchanged and trading must resume.
  const control = process.env.COUNTERFLOW_VALIDATOR_CONTROL;
  assert.ok(control, 'COUNTERFLOW_VALIDATOR_CONTROL is required: the restart check is part of this flow');
  await waitFor(pendingSig, 'finalized');
  const durable = await snapshot();
  const durableSlot = BigInt(await raw('getSlot', [{ commitment: 'finalized' }]));
  // -32004 (block not yet available) is transient right after a root or a restart; retry only that.
  const finalizedBlock = async target => {
    for (let i = 0; ; i++) {
      try { return await raw('getBlock', [Number(target), { commitment: 'finalized', transactionDetails: 'none', rewards: false }]); }
      catch (error) { if (i >= 120 || !String(error.message).includes('-32004')) throw error; await sleep(500); }
    }
  };
  const durableBlock = await finalizedBlock(durableSlot);
  execFileSync('bash', [control, 'restart'], { stdio: 'inherit' });
  assert.equal(await raw('getGenesisHash', []), genesis, 'restart keeps the same ledger and genesis');
  let caughtUp = false;
  for (let i = 0; i < 240 && !caughtUp; i++) {
    caughtUp = BigInt(await raw('getSlot', [{ commitment: 'finalized' }])) >= durableSlot;
    if (!caughtUp) await sleep(500);
  }
  assert.ok(caughtUp, `restarted node must recover its pre-restart finalized slot ${durableSlot}`);
  const replayedBlock = await finalizedBlock(durableSlot);
  assert.equal(replayedBlock.blockhash, durableBlock.blockhash, 'finalized history is unchanged across the restart');
  assert.deepEqual(await snapshot(), durable, 'state after restart equals the pre-restart finalized state');
  const resumed = await settle('AMM buy after validator restart', h, await order(h, 'buy', 1n * SCALE));
  assert.ok(BigInt(resumed.slot) > durableSlot, 'post-restart order lands in a later slot');
  note('graceful restart on the same ledger', { durableSlot: String(durableSlot), blockhash: durableBlock.blockhash, resumedSlot: String(resumed.slot) });

  // 12. Reconciliation: vault balances equal reserves plus unpaid fee liabilities.
  const final = decodeNativeRewards(h.a, await account(c.market));
  const s = final.state;
  const quoteLiability = s.fees - final.creatorPaid.quote - final.holderPaid.quote;
  const baseLiability = s.baseFees - final.creatorPaid.base - final.holderPaid.base;
  assert.equal(await tokenAmount(c.quoteVault), s.ammQuote + quoteLiability, 'quote vault reconciles');
  assert.equal(await tokenAmount(c.baseVault), s.ammBase + s.unallocatedBase + baseLiability, 'base vault reconciles');
  const alloc = allocateFees(s.fees);
  note('reconciled', { quoteVault: String(await tokenAmount(c.quoteVault)), ammQuote: String(s.ammQuote), quoteFees: String(s.fees),
    protocolQuote: String(alloc.protocol), creatorPaid: String(final.creatorPaid.quote), holderPaid: String(final.holderPaid.quote) });

  // Finality: the last stage reaches finalized commitment on this validator.
  await waitFor(evidence.stages.at(-1).signature, 'finalized');
  note('last stage finalized', { signature: evidence.stages.at(-1).signature });
  evidence.maxBytes = Math.max(...evidence.stages.map(s => s.bytes));
  writeFileSync(evidencePath, JSON.stringify(evidence, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
});
