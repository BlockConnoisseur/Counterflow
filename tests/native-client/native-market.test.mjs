import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
  AccountRole, generateKeyPairSigner, getAddressEncoder, getCompiledTransactionMessageDecoder,
  getTransactionDecoder, getTransactionEncoder, lamports, signTransaction,
} from '@solana/kit';
import { getCreateAccountInstruction } from '@solana-program/system';
import * as token from '@solana-program/token';
import * as token2022 from '@solana-program/token-2022';
import { SolanaSignTransaction } from '@solana/wallet-standard-features';
import { FailedTransactionMetadata, LiteSVM } from 'litesvm';
import { GRADUATION_RESERVE, SCALE, SUPPLY, graduate, swap } from '../../packages/protocol/curve.ts';
import {
  HOOK_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_PROGRAM, activateProfile, buildNativeOrder,
  associatedToken, buildCredentialRotation, buildNativeTransfer, candidatePossessionMessage, closeRotationCandidate,
  decodeActiveProfile, decodeNativeMarket,
  deriveNativeMarketAccounts, deriveRotationCandidate, enrollProfile, enrollmentMessage,
  graduateMarket, initializeHook, initializeMarket, openRotationCandidate, prepareProfile, prepareRotationCandidate,
  proveRotationCandidate,
} from '../../packages/solana/native-market.ts';
import {
  clearStaleRecovery, configureRecovery, decodeRecoveryPolicy, deriveRecoveryAccounts,
  finishRecovery, requestRecovery, vetoRecovery,
} from '../../packages/solana/native-recovery.ts';
import { LOCAL_CHAIN, compileNativeV1, signNativeLocalTransaction, supportsNativeLocalWallet } from '../../packages/solana/native-transaction.ts';

import { createLocalNativeRpc } from '../../packages/solana/local-rpc.ts';
import { startRpcFixture } from './rpc-fixture.mjs';

const encoder = getTransactionEncoder();
const decoder = getTransactionDecoder();

function fixtureWallet(signer) {
  const account = {
    address: signer.address,
    publicKey: Uint8Array.from(getAddressEncoder().encode(signer.address)),
    chains: [LOCAL_CHAIN],
    features: [SolanaSignTransaction],
  };
  const feature = {
    version: '1.0.0',
    supportedTransactionVersions: [1],
    async signTransaction(...inputs) {
      return Promise.all(inputs.map(async ({ transaction, account: provided, chain }) => {
        assert.equal(provided, account);
        assert.equal(chain, LOCAL_CHAIN);
        const signed = await signTransaction([signer.keyPair], decoder.decode(transaction));
        return { signedTransaction: Uint8Array.from(encoder.encode(signed)) };
      }));
    },
  };
  return { account, feature, wallet: { accounts: [account], chains: [LOCAL_CHAIN], features: { [SolanaSignTransaction]: feature } } };
}

function compiled(vm, payer, instructions) {
  return compileNativeV1(payer.address, instructions, { blockhash: vm.latestBlockhash(), lastValidBlockHeight: 150n });
}

function success(result, state) {
  if (result instanceof FailedTransactionMetadata) {
    assert.fail(`${state} failed: ${result.toString()}\n${result.meta().logs().join('\n')}`);
  }
  return result;
}

function tokenAmount(vm, account) {
  const stored = vm.getAccount(account);
  assert.ok(stored.exists);
  return new DataView(stored.data.buffer, stored.data.byteOffset, stored.data.byteLength).getBigUint64(64, true);
}

test('wallet must support v1 and return one valid signature over the exact approved message', async () => {
  const vm = new LiteSVM();
  const payer = await generateKeyPairSigner();
  const { wallet, account, feature } = fixtureWallet(payer);
  const a = await deriveNativeMarketAccounts(payer.address, (await generateKeyPairSigner()).address,
    (await generateKeyPairSigner()).address);
  const tx = compiled(vm, payer, [prepareProfile(a)]);
  assert.ok(supportsNativeLocalWallet(wallet, account));
  const signed = await signNativeLocalTransaction(wallet, account, tx);
  assert.ok(signed.signatures[payer.address]);
  assert.deepEqual(signed.messageBytes, tx.messageBytes);

  feature.supportedTransactionVersions = [0];
  await assert.rejects(signNativeLocalTransaction(wallet, account, tx), /v1 transaction signing/);
  feature.supportedTransactionVersions = [1];
  const alteredData = prepareProfile(a);
  const data = Uint8Array.from(alteredData.data);
  data[0] ^= 1;
  const altered = compiled(vm, payer, [{ ...alteredData, data }]);
  feature.signTransaction = async () => [{ signedTransaction: Uint8Array.from(encoder.encode(
    await signTransaction([payer.keyPair], altered),
  )) }];
  await assert.rejects(signNativeLocalTransaction(wallet, account, tx), /changed the approved transaction/);

  const forged = Uint8Array.from(signed.signatures[payer.address]);
  forged[0] ^= 1;
  const invalidSignature = { ...signed, signatures: { [payer.address]: forged } };
  feature.signTransaction = async () => [{ signedTransaction: Uint8Array.from(encoder.encode(invalidSignature)) }];
  await assert.rejects(signNativeLocalTransaction(wallet, account, tx), /invalid signature/);
});

test('signed v1 trades preserve the hook through graduation, credential rotation and delayed recovery', async t => {
  const artifacts = process.env.COUNTERFLOW_SBF_DIR ?? 'target/sbf-runtime';
  const vm = new LiteSVM().withSigverify(true).withBlockhashCheck(true);
  vm.addProgramFromFile(VAULT_PROGRAM, resolve(artifacts, 'counterflow_vault.so'));
  vm.addProgramFromFile(HOOK_PROGRAM, resolve(artifacts, 'counterflow_transfer_hook.so'));
  const rpcFixture = await startRpcFixture(t, vm);
  const rpc = createLocalNativeRpc(rpcFixture.url, rpcFixture.genesis);
  assert.throws(() => createLocalNativeRpc('https://api.mainnet-beta.solana.com', rpcFixture.genesis), /loopback/);
  const wrongGenesis = createLocalNativeRpc(rpcFixture.url, '11111111111111111111111111111111');
  await assert.rejects(wrongGenesis.lifetime(), /genesis does not match/);
  assert.deepEqual(rpcFixture.calls.map(call => call.method), ['getGenesisHash']);
  const [payer, base, quote, alternate] = await Promise.all(Array.from({ length: 4 }, () => generateKeyPairSigner()));
  success(vm.airdrop(payer.address, lamports(10_000_000_000n)), 'local fixture airdrop');
  const { wallet, account } = fixtureWallet(payer);
  const a = await deriveNativeMarketAccounts(payer.address, base.address, quote.address);
  const credential = ml_dsa44.keygen();
  const deployment = crypto.getRandomValues(new Uint8Array(32));
  const stage = async (name, instructions, extraSigners = [], feePayer = payer) => {
    const unsigned = compileNativeV1(feePayer.address, instructions, await rpc.lifetime());
    const signing = feePayer === payer ? { wallet, account } : fixtureWallet(feePayer);
    const signed = extraSigners.length > 0
      ? await signTransaction([feePayer.keyPair, ...extraSigners.map(signer => signer.keyPair)], unsigned)
      : await signNativeLocalTransaction(signing.wallet, signing.account, unsigned);
    const wire = encoder.encode(signed);
    const decoded = decoder.decode(wire);
    assert.equal(getCompiledTransactionMessageDecoder().decode(decoded.messageBytes).version, 1);
    const receipt = await rpc.submit(decoded);
    assert.ok(receipt.status === 'submitted' || receipt.status === 'submission-unknown', name);
    const status = await rpc.status(receipt.signature);
    assert.equal(status?.err, null, name);
    assert.equal(status.confirmationStatus, 'confirmed');
    const settled = success(vm.getTransaction(receipt.signature), name);
    if (receipt.status === 'submitted') assert.equal(receipt.simulation.unitsConsumed, settled.computeUnitsConsumed());
    return { settled, wire, receipt, decoded };
  };

  const create = (newAccount, space, programAddress) => getCreateAccountInstruction({
    payer, newAccount, space, lamports: vm.minimumBalanceForRentExemption(BigInt(space)), programAddress,
  });
  const baseMintSize = token2022.getMintSize([token2022.extension('TransferHook', { authority: SYSTEM_PROGRAM, programId: HOOK_PROGRAM })]);
  await stage('mint setup', [
    create(base, baseMintSize, TOKEN_2022_PROGRAM),
    token2022.getInitializeTransferHookInstruction({ mint: base.address, authority: null, programId: HOOK_PROGRAM }),
    token2022.getInitializeMint2Instruction({ mint: base.address, decimals: 6, mintAuthority: payer.address }),
    initializeHook(a),
    create(quote, token.getMintSize(), TOKEN_PROGRAM),
    token.getInitializeMint2Instruction({ mint: quote.address, decimals: 6, mintAuthority: payer.address }),
  ], [base, quote]);
  const baseMintData = () => vm.getAccount(base.address).data;
  const hook = token2022.getMintDecoder().decode(baseMintData()).extensions.value.find(entry => entry.__kind === 'TransferHook');
  assert.equal(hook.programId, HOOK_PROGRAM);
  assert.equal(hook.authority, SYSTEM_PROGRAM);

  const ata = (owner, mint, tokenProgram, ata) =>
    token.getCreateAssociatedTokenIdempotentInstruction({ payer, owner, mint, tokenProgram, ata });
  await stage('canonical vault and custody accounts', [
    ata(a.market, base.address, TOKEN_2022_PROGRAM, a.baseVault),
    ata(a.profile, base.address, TOKEN_2022_PROGRAM, a.baseUser),
    ata(a.market, quote.address, TOKEN_PROGRAM, a.quoteVault),
    ata(a.profile, quote.address, TOKEN_PROGRAM, a.quoteUser),
    create(alternate, token.getTokenSize(), TOKEN_PROGRAM),
    token.getInitializeAccount3Instruction({ account: alternate.address, mint: quote.address, owner: a.profile }),
  ], [alternate]);
  await stage('inventory and market', [
    token2022.getMintToCheckedInstruction({ mint: base.address, token: a.baseVault, mintAuthority: payer, amount: SUPPLY, decimals: 6 }),
    token.getMintToCheckedInstruction({ mint: quote.address, token: a.quoteUser, mintAuthority: payer, amount: 30_000n * SCALE, decimals: 6 }),
    initializeMarket(a),
  ]);
  assert.equal(tokenAmount(vm, a.quoteVault), 0n);
  assert.equal(token2022.getMintDecoder().decode(baseMintData()).mintAuthority.__option, 'None');

  await stage('enrollment', [enrollProfile(a, deployment, credential.publicKey)]);
  for (let row = 0; row < 4; row++) {
    vm.expireBlockhash();
    await stage(`verifier preparation row ${row + 1}`, [prepareProfile(a)]);
  }
  const pop = ml_dsa44.sign(enrollmentMessage(a, deployment, credential.publicKey), credential.secretKey);
  const activation = await stage('proof of possession', [activateProfile(a, pop)]);
  const profile = () => decodeActiveProfile(a, vm.getAccount(a.profile));
  const market = () => decodeNativeMarket(a, vm.getAccount(a.market));
  assert.deepEqual(decodeActiveProfile(a, await rpc.account(a.profile)), profile());
  assert.deepEqual(decodeNativeMarket(a, await rpc.account(a.market)), market());
  assert.equal(profile().nonce, 0n);
  assert.deepEqual(profile().deployment, deployment);

  const makeOrder = (side, amount, minimumOutputBps = 10_000n, key = credential.secretKey) => {
    const state = market();
    assert.notEqual(state.phase, 'ready');
    const quote = swap(state, side, amount);
    const terms = { ...profile(), phase: state.phase, side, expirySlot: vm.getClock().slot + 100n,
      maxInput: amount, minOutput: quote.output * minimumOutputBps / 10_000n, maxFee: quote.fee + 1n };
    const order = buildNativeOrder(a, terms);
    return { quote, terms, proof: ml_dsa44.sign(order.intent, key), order };
  };
  async function settleOrder(name, prepared) {
    const before = { base: tokenAmount(vm, a.baseUser), quote: tokenAmount(vm, a.quoteUser) };
    const { terms, quote, order, proof } = prepared;
    const result = await stage(name, [order.instruction(proof)]);
    assert.ok(result.settled.logs().includes(`Program ${HOOK_PROGRAM} success`), name);
    const event = Buffer.from('CF_SWAP_2').toString('base64');
    const eventLog = result.settled.logs().find(log => log.startsWith(`Program data: ${event} `));
    assert.ok(eventLog);
    const fields = eventLog.slice('Program data: '.length).split(' ');
    const amountAt = index => Buffer.from(fields[index], 'base64').readBigUInt64LE();
    assert.equal(amountAt(8), quote.feeAllocation.creator);
    assert.equal(amountAt(9), quote.feeAllocation.holders);
    assert.equal(amountAt(10), quote.feeAllocation.protocol);
    assert.equal(amountAt(8) + amountAt(9) + amountAt(10), quote.fee);
    assert.equal(profile().nonce, terms.nonce + 1n);
    assert.deepEqual(market(), quote.next);
    assert.equal(tokenAmount(vm, a.baseUser), terms.side === 'buy' ? before.base + quote.output : before.base - quote.input);
    assert.equal(tokenAmount(vm, a.quoteUser), terms.side === 'buy' ? before.quote - quote.input : before.quote + quote.output);
    return result;
  }

  const buy = makeOrder('buy', 1_000n * SCALE, 6_000n);
  const first = await settleOrder('curve buy', buy);
  const methodsBeforeWrongGenesis = rpcFixture.calls.length;
  await assert.rejects(wrongGenesis.submit(first.decoded), /genesis does not match/);
  assert.deepEqual(rpcFixture.calls.slice(methodsBeforeWrongGenesis).map(call => call.method), ['getGenesisHash']);
  const sell = makeOrder('sell', tokenAmount(vm, a.baseUser) / 5n);
  const changedDestination = buildNativeOrder({ ...a, quoteUser: alternate.address }, sell.terms).instruction(sell.proof);
  const oldInstruction = buy.order.instruction(buy.proof);
  vm.expireBlockhash();
  const signedTamper = await signNativeLocalTransaction(wallet, account, compiled(vm, payer, [changedDestination]));
  const signedReplay = await signNativeLocalTransaction(wallet, account, compiled(vm, payer, [oldInstruction]));
  const beforeFailures = market();
  const protectedBalance = () => [tokenAmount(vm, a.baseUser), tokenAmount(vm, a.quoteUser)];
  const beforeBalance = protectedBalance();
  const broadcasts = () => rpcFixture.calls.filter(call => call.method === 'sendTransaction').length;
  const sendsBeforeFailure = broadcasts();
  for (const [transaction, code] of [[signedTamper, 6], [signedReplay, 2]]) {
    const preflight = await rpc.submit(transaction);
    assert.equal(preflight.status, 'simulation-failed');
    assert.deepEqual(preflight.simulation.err, { InstructionError: [0n, { Custom: BigInt(code) }] });
    assert.equal(broadcasts(), sendsBeforeFailure);
    const result = vm.sendTransaction(transaction);
    assert.ok(result instanceof FailedTransactionMetadata, 'protected mutation must fail');
    assert.ok(result.meta().logs().some(log => log.includes('custom program error: 0x')));
    assert.deepEqual(market(), beforeFailures);
    assert.deepEqual(protectedBalance(), beforeBalance);
    assert.equal(profile().nonce, 1n);
    assert.equal(tokenAmount(vm, alternate.address), 0n);
  }
  const forged = { ...signedTamper, signatures: { [payer.address]: new Uint8Array(64).fill(42) } };
  const invalidConventionalSignature = await rpc.submit(forged);
  assert.equal(invalidConventionalSignature.status, 'simulation-failed');
  assert.equal(invalidConventionalSignature.simulation.err, 'SignatureFailure');
  assert.equal(broadcasts(), sendsBeforeFailure);
  assert.equal(profile().nonce, 1n);

  const second = await settleOrder('curve sell', sell);
  const finalOrder = makeOrder('buy', 22_000n * SCALE);
  assert.ok(finalOrder.quote.unspent > 0n);
  const final = await settleOrder('final curve buy', finalOrder);
  const ready = market();
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.reserve, GRADUATION_RESERVE);
  assert.equal(tokenAmount(vm, a.quoteVault), ready.reserve + ready.fees);
  const mintBeforeMigration = Uint8Array.from(baseMintData());
  rpcFixture.loseNextSendResponse();
  const migration = await stage('permissionless graduation', [graduateMarket(a)]);
  assert.equal(migration.receipt.status, 'submission-unknown');
  assert.deepEqual(market(), graduate(ready));
  assert.deepEqual(Uint8Array.from(baseMintData()), mintBeforeMigration);
  assert.ok(migration.settled.logs().some(log => log.startsWith(`Program data: ${Buffer.from('CF_MIGRATE_1').toString('base64')} `)));
  const after = await settleOrder('AMM buy', makeOrder('buy', 100n * SCALE));
  const last = await settleOrder('AMM sell', makeOrder('sell', tokenAmount(vm, a.baseUser) / 10n));
  const state = market();
  assert.equal(tokenAmount(vm, a.quoteVault), state.ammQuote + state.fees);
  assert.equal(tokenAmount(vm, a.baseVault), state.ammBase + state.baseFees + state.unallocatedBase);
  assert.equal(profile().nonce, 5n);

  const next = ml_dsa44.keygen();
  const other = ml_dsa44.keygen();
  const initialRotationProfile = profile();
  assert.equal(initialRotationProfile.epoch, 0n);
  const slot = vm.getClock().slot;
  const aNext = await deriveRotationCandidate(a, next.publicKey, initialRotationProfile.epoch, slot + 100n);
  const aOther = await deriveRotationCandidate(a, other.publicKey, initialRotationProfile.epoch, slot + 200n);
  const aExpired = await deriveRotationCandidate(a, next.publicKey, initialRotationProfile.epoch, slot + 2n);
  const balancesAtStaging = protectedBalance();
  const marketAtStaging = market();

  async function rejectInstruction(instruction, expected, feePayer = payer) {
    const count = broadcasts();
    const signing = feePayer === payer ? { wallet, account } : fixtureWallet(feePayer);
    const signed = await signNativeLocalTransaction(signing.wallet, signing.account, compiled(vm, feePayer, [instruction]));
    const rejected = await rpc.submit(signed);
    assert.equal(rejected.status, 'simulation-failed');
    const failure = typeof expected === 'number' ? { Custom: BigInt(expected) } : expected;
    assert.deepEqual(rejected.simulation.err, { InstructionError: [0n, failure] });
    assert.equal(broadcasts(), count);
    return rejected;
  }

  await stage('open two independent candidates', [
    openRotationCandidate(aNext, next.publicKey, slot + 100n),
    openRotationCandidate(aOther, other.publicKey, slot + 200n),
  ]);
  await stage('open short-lived candidate', [openRotationCandidate(aExpired, next.publicKey, slot + 2n)]);
  await rejectInstruction(closeRotationCandidate(aNext), 'InvalidArgument');
  vm.warpToSlot(slot + 2n);
  await rejectInstruction(prepareRotationCandidate(aExpired), 3);
  await stage('close expired candidate', [closeRotationCandidate(aExpired)]);
  assert.equal(vm.getAccount(aExpired.candidate).exists, false);
  vm.expireBlockhash();
  await rejectInstruction(openRotationCandidate(aExpired, next.publicKey, slot + 2n), 3);
  for (let row = 0; row < 4; row++) {
    vm.expireBlockhash();
    await stage(`prepare replacement verifier row ${row + 1}`, [
      prepareRotationCandidate(aNext), prepareRotationCandidate(aOther),
    ]);
  }
  const possession = ml_dsa44.sign(candidatePossessionMessage(aNext, deployment, next.publicKey), next.secretKey);
  const otherPossession = ml_dsa44.sign(candidatePossessionMessage(aOther, deployment, other.publicKey), other.secretKey);
  const terms = { ...initialRotationProfile, expirySlot: slot + 60n };
  const rotate = buildCredentialRotation(aNext, terms);
  const approval = ml_dsa44.sign(rotate.intent, credential.secretKey);
  await rejectInstruction(rotate.instruction(approval), 'InvalidAccountData');
  await rejectInstruction(proveRotationCandidate(aNext, ml_dsa44.sign(
    candidatePossessionMessage(aNext, deployment, next.publicKey), credential.secretKey,
  )), 6);
  const candidateProof = await stage('prove replacement key possession', [proveRotationCandidate(aNext, possession)]);
  await stage('prove other key possession', [proveRotationCandidate(aOther, otherPossession)]);
  await rejectInstruction(rotate.instruction(new Uint8Array(2420)), 6);
  await rejectInstruction(rotate.instruction(ml_dsa44.sign(rotate.intent, next.secretKey)), 6);
  await rejectInstruction(buildCredentialRotation(aOther, terms).instruction(approval), 6);
  await rejectInstruction(buildCredentialRotation(aNext, { ...terms, expirySlot: slot + 1n }).instruction(approval), 3);
  assert.deepEqual(profile(), initialRotationProfile);
  assert.deepEqual(protectedBalance(), balancesAtStaging);
  assert.deepEqual(market(), marketAtStaging);

  const approved = rotate.instruction(approval);
  const sponsor = await generateKeyPairSigner();
  success(vm.airdrop(sponsor.address, lamports(1_000_000_000n)), 'local signature test payer');
  const noOwnerSignature = { ...approved, accounts: approved.accounts.map((meta, index) =>
    index === 0 ? { ...meta, role: AccountRole.WRITABLE } : meta) };
  const sponsorTx = await signTransaction([sponsor.keyPair], compiled(vm, sponsor, [noOwnerSignature]));
  const ownerMissing = await rpc.submit(sponsorTx);
  assert.equal(ownerMissing.status, 'simulation-failed');
  assert.deepEqual(ownerMissing.simulation.err, { InstructionError: [0n, 'MissingRequiredSignature'] });

  await settleOrder('AMM buy while a replacement is staged', makeOrder('buy', 100n * SCALE));
  await rejectInstruction(approved, 2);
  const beforeRotation = profile();
  const balanceBeforeRotation = protectedBalance();
  const marketBeforeRotation = market();
  const refreshed = buildCredentialRotation(aNext, { ...beforeRotation, expirySlot: terms.expirySlot });
  const refreshedProof = ml_dsa44.sign(refreshed.intent, credential.secretKey);
  const originalRent = vm.getBalance(aNext.candidate);
  const payerAtRotation = vm.getBalance(payer.address);
  const rotation = await stage('commit approved credential rotation', [refreshed.instruction(refreshedProof)]);
  const rotationEvent = Buffer.from('CF_KEY_ROTATED_1').toString('base64');
  assert.ok(rotation.settled.logs().some(log => log.startsWith(`Program data: ${rotationEvent} `)));
  assert.equal(profile().epoch, 1n);
  assert.equal(profile().nonce, beforeRotation.nonce + 1n);
  assert.equal(vm.getAccount(aNext.candidate).exists, false);
  assert.ok(originalRent && vm.getBalance(payer.address) > payerAtRotation, 'candidate rent must return to the owner');
  assert.deepEqual(protectedBalance(), balanceBeforeRotation);
  assert.deepEqual(market(), marketBeforeRotation);
  vm.expireBlockhash();
  await rejectInstruction(refreshed.instruction(refreshedProof), 'InvalidAccountData');
  await rejectInstruction(buildCredentialRotation(aOther, { ...profile(), expirySlot: slot + 60n }).instruction(approval), 2);
  await stage('close stale candidate', [closeRotationCandidate(aOther)]);
  assert.equal(vm.getAccount(aOther.candidate).exists, false);
  await rejectInstruction(openRotationCandidate(aNext, next.publicKey, slot + 100n), 'InvalidInstructionData');
  const oldKeyBuy = makeOrder('buy', 100n * SCALE);
  await rejectInstruction(oldKeyBuy.order.instruction(oldKeyBuy.proof), 6);
  const outdatedEpoch = buildNativeOrder(a, { ...oldKeyBuy.terms, epoch: initialRotationProfile.epoch });
  await rejectInstruction(outdatedEpoch.instruction(ml_dsa44.sign(outdatedEpoch.intent, next.secretKey)), 6);
  const postRotationBuy = await settleOrder('AMM buy with rotated key', makeOrder('buy', 100n * SCALE, 10_000n, next.secretKey));
  assert.equal(profile().epoch, 1n);
  assert.equal(profile().nonce, beforeRotation.nonce + 2n);

  const walletBase = await associatedToken(payer.address, base.address, TOKEN_2022_PROGRAM);
  await stage('recipient account for protected withdrawal', [ata(payer.address, base.address, TOKEN_2022_PROGRAM, walletBase)]);
  const amount = 10n * SCALE;
  const withdrawal = await buildNativeTransfer(a, {
    ...profile(), operation: 'withdraw', source: a.baseUser, destination: walletBase, amount,
    expirySlot: vm.getClock().slot + 50n,
  });
  await rejectInstruction(withdrawal.instruction(ml_dsa44.sign(withdrawal.intent, credential.secretKey)), 6);
  const custodyBefore = tokenAmount(vm, a.baseUser);
  const marketBeforeWithdrawal = market();
  const postRotationWithdrawal = await stage('protected withdrawal with rotated key', [
    withdrawal.instruction(ml_dsa44.sign(withdrawal.intent, next.secretKey)),
  ]);
  assert.ok(postRotationWithdrawal.settled.logs().includes(`Program ${HOOK_PROGRAM} success`));
  assert.equal(tokenAmount(vm, walletBase), amount);
  assert.equal(tokenAmount(vm, a.baseUser), custodyBefore - amount);
  assert.deepEqual(market(), marketBeforeWithdrawal);
  assert.equal(profile().nonce, beforeRotation.nonce + 3n);

  const recovery = await deriveRecoveryAccounts(a);
  const backup = ml_dsa44.keygen();
  const backupReplacement = ml_dsa44.keygen();
  const restored = ml_dsa44.keygen();
  const candidateDeadline = () => vm.getClock().slot + 1_500n;
  async function stageCandidate(key, label, expiresAt = candidateDeadline()) {
    const derived = await deriveRotationCandidate(a, key.publicKey, profile().epoch, expiresAt);
    await stage(`open ${label}`, [openRotationCandidate(derived, key.publicKey, expiresAt)]);
    for (let row = 0; row < 4; row++) {
      vm.expireBlockhash();
      await stage(`prepare ${label} row ${row + 1}`, [prepareRotationCandidate(derived)]);
    }
    const possession = ml_dsa44.sign(candidatePossessionMessage(derived, deployment, key.publicKey), key.secretKey);
    await stage(`prove ${label}`, [proveRotationCandidate(derived, possession)]);
    return derived;
  }

  const backupAccount = await stageCandidate(backup, 'first backup');
  const replacementAccount = await stageCandidate(restored, 'recovery replacement');
  const secondBackupExpiry = candidateDeadline();
  const secondBackupAccount = await stageCandidate(backupReplacement, 'replacement backup', secondBackupExpiry);
  const duplicateBackup = await stageCandidate(backup, 'duplicate backup', candidateDeadline() + 1n);
  const now = () => vm.getClock().slot;
  const policy = () => decodeRecoveryPolicy(recovery, vm.getAccount(recovery.policy));
  const attachProof = (action, credential) => action.instruction(ml_dsa44.sign(action.intent, credential.secretKey));
  const setBackup = configureRecovery(recovery, profile(), null, backupAccount.candidate, now() + 50n);
  await rejectInstruction(attachProof(setBackup, backup), 6);
  const backupEnrollment = await stage('enroll backup with the active key', [attachProof(setBackup, next)]);
  assert.equal(profile().recoveryEnabled, true);
  assert.equal(policy().revision, 1n);
  assert.equal(policy().sequence, 0n);
  assert.equal(policy().backup, backupAccount.candidate);
  assert.deepEqual(decodeRecoveryPolicy(recovery, await rpc.account(recovery.policy)), policy());
  await rejectInstruction(closeRotationCandidate(backupAccount), 'InvalidArgument');

  const duplicate = buildCredentialRotation(duplicateBackup, { ...profile(), expirySlot: now() + 50n }, recovery.policy);
  await rejectInstruction(attachProof(duplicate, next), 'InvalidArgument');
  const policyOmitted = buildCredentialRotation(duplicateBackup, { ...profile(), expirySlot: now() + 50n });
  await rejectInstruction(attachProof(policyOmitted, next), 'InvalidAccountData');
  await rejectInstruction(attachProof(buildNativeOrder(a, makeOrder('buy', 100n * SCALE).terms), backup), 6);

  const start = (state = policy(), candidate = replacementAccount.candidate) =>
    requestRecovery(recovery, profile(), state, candidate, now() + 120n, now() + 45n);
  const originalRequest = start();
  const firstRequest = attachProof(originalRequest, backup);
  await rejectInstruction(attachProof(originalRequest, next), 6);
  const candidateSwap = start(policy(), secondBackupAccount.candidate);
  await rejectInstruction(candidateSwap.instruction(ml_dsa44.sign(originalRequest.intent, backup.secretKey)), 6);
  await rejectInstruction(attachProof(start(policy(), duplicateBackup.candidate), backup), 'InvalidArgument');
  const profileBeforeRequest = profile();
  const balancesBeforeRequest = protectedBalance();
  const recoveryRequest = await stage('request recovery with wallet and backup', [firstRequest]);
  assert.deepEqual(profile(), profileBeforeRequest);
  assert.deepEqual(protectedBalance(), balancesBeforeRequest);
  assert.equal(policy().pending.eligibleAt, now() + 64n);
  assert.equal(policy().sequence, 1n);
  await rejectInstruction(attachProof(start(), backup), 201);
  await rejectInstruction(clearStaleRecovery(recovery), 201, sponsor);
  const tooEarly = attachProof(finishRecovery(recovery, profile(), policy(), now() + 45n), backup);
  await rejectInstruction(tooEarly, 202);

  await settleOrder('primary credential can still trade during recovery', makeOrder('buy', 100n * SCALE, 10_000n, next.secretKey));
  const veto = vetoRecovery(recovery, profile(), policy(), now() + 45n);
  await rejectInstruction(attachProof(veto, backup), 6, sponsor);
  const sponsoredVeto = await stage('veto from the primary key and unrelated fee payer', [attachProof(veto, next)], [], sponsor);
  assert.deepEqual(Object.keys(sponsoredVeto.decoded.signatures), [sponsor.address]);
  assert.equal(policy().pending, null);
  assert.equal(policy().sequence, 1n);
  vm.expireBlockhash();
  await rejectInstruction(firstRequest, 6);
  await rejectInstruction(tooEarly, 'InvalidAccountData');
  await rejectInstruction(attachProof(veto, next), 'InvalidAccountData', sponsor);

  await stage('request with an expiry', [attachProof(start(), backup)]);
  vm.warpToSlot(policy().pending.expiresAt);
  const expired = attachProof(finishRecovery(recovery, profile(), policy(), now() + 45n), backup);
  await rejectInstruction(expired, 3);
  await stage('permissionless clear of an expired request', [clearStaleRecovery(recovery)], [], sponsor);
  assert.equal(policy().pending, null);
  assert.equal(policy().sequence, 2n);

  await stage('request before backup replacement', [attachProof(start(), backup)]);
  const outdatedPolicy = policy();
  const replaceBackup = configureRecovery(recovery, profile(), outdatedPolicy, secondBackupAccount.candidate, now() + 45n);
  await rejectInstruction(attachProof(replaceBackup, backup), 6);
  await stage('replace backup and invalidate pending request', [attachProof(replaceBackup, next)]);
  assert.equal(policy().revision, 2n);
  assert.equal(policy().pending, null);
  assert.equal(vm.getAccount(backupAccount.candidate).exists, false);
  await rejectInstruction(attachProof(start(outdatedPolicy), backup), 'InvalidSeeds');

  const lastStart = start();
  const lastStartProof = ml_dsa44.sign(lastStart.intent, backupReplacement.secretKey);
  await stage('request recovery with the new backup', [lastStart.instruction(lastStartProof)]);
  const lastRequest = policy();
  const finalApproval = lastRequest.pending.eligibleAt + 50n;
  vm.warpToSlot(lastRequest.pending.eligibleAt - 1n);
  const finish = finishRecovery(recovery, profile(), lastRequest, finalApproval);
  const finishInstruction = attachProof(finish, backupReplacement);
  await rejectInstruction(finishInstruction, 202);
  vm.warpToSlot(lastRequest.pending.eligibleAt);
  await rejectInstruction(finish.instruction(lastStartProof), 6);
  await rejectInstruction(attachProof(finish, restored), 6);
  const swapped = { ...lastRequest, pending: { ...lastRequest.pending, candidate: duplicateBackup.candidate } };
  await rejectInstruction(attachProof(finishRecovery(recovery, profile(), swapped, finalApproval), backupReplacement), 'InvalidSeeds');
  const sponsorFinish = { ...finishInstruction, accounts: finishInstruction.accounts.map((meta, index) =>
    index === 0 ? { ...meta, role: AccountRole.WRITABLE } : meta) };
  await rejectInstruction(sponsorFinish, 'MissingRequiredSignature', sponsor);
  const custodyBeforeRecovery = protectedBalance();
  const marketBeforeRecovery = market();
  const beforeRecovery = profile();
  const recoveryFinish = await stage('finalize matured backup recovery', [finishInstruction]);
  assert.equal(now(), lastRequest.pending.eligibleAt);
  assert.deepEqual(protectedBalance(), custodyBeforeRecovery);
  assert.deepEqual(market(), marketBeforeRecovery);
  assert.equal(profile().epoch, beforeRecovery.epoch + 1n);
  assert.equal(profile().nonce, beforeRecovery.nonce + 1n);
  assert.equal(vm.getAccount(replacementAccount.candidate).exists, false);
  assert.equal(policy().sequence, lastRequest.sequence);
  assert.equal(policy().pending, null);
  vm.expireBlockhash();
  await rejectInstruction(finishInstruction, 'InvalidAccountData');
  await rejectInstruction(attachProof(buildNativeOrder(a, makeOrder('buy', 100n * SCALE).terms), next), 6);
  await rejectInstruction(attachProof(buildNativeOrder(a, makeOrder('buy', 100n * SCALE).terms), backupReplacement), 6);
  const postRecoveryBuy = await settleOrder('protected trade with recovered key', makeOrder('buy', 100n * SCALE, 10_000n, restored.secretKey));
  const recoveredWithdrawal = await buildNativeTransfer(a, {
    ...profile(), operation: 'withdraw', source: a.baseUser, destination: walletBase, amount,
    expirySlot: now() + 50n,
  });
  await rejectInstruction(attachProof(recoveredWithdrawal, next), 6);
  const originalWalletBalance = tokenAmount(vm, walletBase);
  const postRecoveryWithdrawal = await stage('protected withdrawal with recovered key', [attachProof(recoveredWithdrawal, restored)]);
  assert.equal(tokenAmount(vm, walletBase), originalWalletBalance + amount);
  assert.ok(postRecoveryWithdrawal.settled.logs().includes(`Program ${HOOK_PROGRAM} success`));

  vm.warpToSlot(secondBackupExpiry + 1n);
  await rejectInstruction(closeRotationCandidate(secondBackupAccount), 'InvalidArgument');
  const abandoned = await stageCandidate(ml_dsa44.keygen(), 'later recovery candidate');
  const advanced = await stageCandidate(ml_dsa44.keygen(), 'voluntary replacement with recovery enabled');
  await stage('registered backup remains valid after its original staging expiry', [
    attachProof(start(policy(), abandoned.candidate), backupReplacement),
  ]);
  const staleAfterRotation = attachProof(finishRecovery(recovery, profile(), policy(), now() + 50n), backupReplacement);
  const oldEpoch = profile().epoch;
  const voluntary = buildCredentialRotation(advanced, { ...profile(), expirySlot: now() + 50n }, recovery.policy);
  await stage('rotate primary while recovery is pending', [attachProof(voluntary, restored)]);
  assert.equal(profile().epoch, oldEpoch + 1n);
  assert.equal(policy().pending.epoch, oldEpoch);
  await rejectInstruction(staleAfterRotation, 3);
  await stage('clear request under the retired epoch', [clearStaleRecovery(recovery)], [], sponsor);
  assert.equal(policy().pending, null);

  for (const [label, { settled, wire }] of Object.entries({
    activation, first, second, final, migration, after, last, candidateProof, rotation, postRotationBuy, postRotationWithdrawal,
    backupEnrollment, recoveryRequest, sponsoredVeto, recoveryFinish, postRecoveryBuy, postRecoveryWithdrawal,
  })) {
    t.diagnostic(`${label} ${wire.length} bytes, ${settled.computeUnitsConsumed()} CU`);
  }
});
