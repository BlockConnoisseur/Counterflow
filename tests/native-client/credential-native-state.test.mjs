import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { generateKeyPairSigner, getAddressEncoder } from '@solana/kit';
import { extension, getMintEncoder, getTokenEncoder } from '@solana-program/token-2022';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { credentialBinding, credentialDeployment, createLocalCredential } from '../../packages/solana/local-credential.ts';
import { enrollmentMessage, VAULT_PROGRAM, HOOK_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from '../../packages/solana/native-market.ts';
import { checkedNativeMint, checkedTokenBalance, decodeEnrollmentProfile, nextEnrollmentInstruction, enrollNativeProfile, NativeCredentialSession, reviewNativeTrade } from '../../apps/web/src/native-security.ts';
import { initialCurve } from '../../packages/protocol/curve.ts';

const text = new TextEncoder(), passphrase = 'independent local credential fixture';
async function identity() {
  const owner = (await generateKeyPairSigner()).address, genesis = (await generateKeyPairSigner()).address;
  const binding = await credentialBinding(owner, genesis), deployment = await credentialDeployment(genesis);
  return { owner, genesis, binding, deployment };
}
function profileAccount(context, key, rows, active = false) {
  const data = new Uint8Array(1400 + rows * 5120 + (rows === 4 ? 64 : 0));
  data.set(text.encode('CFVLT002')); data.set(getAddressEncoder().encode(context.owner), 8); data.set(context.deployment, 40);
  data[80] = rows; data[81] = active ? 1 : 0; data.set(key, 88);
  return { address: context.binding.profile, programAddress: VAULT_PROGRAM, data, slot: 10n };
}

test('enrollment resumes each actual row and activation signs the exact deployment-bound possession message', async () => {
  const context = await identity(), created = await createLocalCredential(context.binding, passphrase);
  const key = created.credential.publicKey;
  const first = nextEnrollmentInstruction(context.binding, context.deployment, null, created.credential);
  assert.equal(new TextDecoder().decode(first.instruction.data.slice(0, 8)), 'CFENR002');
  for (let rows = 0; rows <= 4; rows++) {
    const state = decodeEnrollmentProfile(context.binding, context.deployment, profileAccount(context, key, rows));
    const next = nextEnrollmentInstruction(context.binding, context.deployment, state, created.credential);
    assert.equal(new TextDecoder().decode(next.instruction.data.slice(0, 8)), rows < 4 ? 'CFPRE002' : 'CFACT002');
    if (rows === 4) assert.equal(ml_dsa44.verify(next.instruction.data.slice(8), enrollmentMessage(context.binding, context.deployment, key), key), true);
  }
  const active = decodeEnrollmentProfile(context.binding, context.deployment, profileAccount(context, key, 4, true));
  assert.equal(nextEnrollmentInstruction(context.binding, context.deployment, active, created.credential), null);
  const wrong = profileAccount(context, key, 0); wrong.data[40] ^= 1;
  assert.throws(() => decodeEnrollmentProfile(context.binding, context.deployment, wrong), /does not match/);
  assert.throws(() => decodeEnrollmentProfile(context.binding, context.deployment, { ...profileAccount(context, key, 1), data: new Uint8Array(1400) }), /does not match/);
  const foreignKey = profileAccount(context, new Uint8Array(1312), 0);
  assert.throws(() => nextEnrollmentInstruction(context.binding, context.deployment, decodeEnrollmentProfile(context.binding, context.deployment, foreignKey), created.credential), /does not match/);
  created.credential.lock();
});

test('actual serialized launch metadata mints are accepted; mutable or unrelated extensions are rejected', async () => {
  const mint = (await generateKeyPairSigner()).address, owner = (await generateKeyPairSigner()).address;
  const hooks = [extension('TransferHook', { authority: SYSTEM_PROGRAM, programId: HOOK_PROGRAM }),
    extension('MetadataPointer', { authority: null, metadataAddress: mint }),
    extension('TokenMetadata', { updateAuthority: null, mint, name: 'Counterflow test', symbol: 'TEST', uri: 'https://example.invalid/metadata.json', additionalMetadata: new Map() })];
  const serialize = extensions => ({ address: mint, programAddress: TOKEN_2022_PROGRAM, slot: 4n, data: getMintEncoder().encode({ mintAuthority: null, supply: 1_000_000_000_000_000n, decimals: 6, isInitialized: true, freezeAuthority: null, extensions }) });
  assert.doesNotThrow(() => checkedNativeMint(serialize(hooks), mint, TOKEN_2022_PROGRAM));
  for (const extensions of [
    [...hooks, extension('PermanentDelegate', { delegate: owner })],
    [hooks[0], extension('MetadataPointer', { authority: owner, metadataAddress: mint }), hooks[2]],
    [hooks[0], hooks[1], extension('TokenMetadata', { updateAuthority: owner, mint, name: 'Bad', symbol: 'BAD', uri: '', additionalMetadata: new Map() })],
    [extension('TransferHook', { authority: SYSTEM_PROGRAM, programId: owner }), hooks[1], hooks[2]],
    [hooks[0], extension('MetadataPointer', { authority: null, metadataAddress: owner }), hooks[2]],
  ]) assert.throws(() => checkedNativeMint(serialize(extensions), mint, TOKEN_2022_PROGRAM), /immutable native/);
});

test('token balances require exact mint, owner, initialization and approved token extensions', async () => {
  const mint = (await generateKeyPairSigner()).address, owner = (await generateKeyPairSigner()).address, token = (await generateKeyPairSigner()).address;
  const values = { mint, owner, amount: 123n, delegate: null, state: 1, isNative: null, delegatedAmount: 0n, closeAuthority: null,
    extensions: [extension('ImmutableOwner'), extension('TransferHookAccount', { transferring: false })] };
  const account = patch => ({ address: token, programAddress: TOKEN_2022_PROGRAM, slot: 4n, data: getTokenEncoder().encode({ ...values, ...patch }) });
  assert.equal(checkedTokenBalance(account({}), token, mint, owner, TOKEN_2022_PROGRAM), 123n);
  assert.equal(checkedTokenBalance(null, token, mint, owner, TOKEN_2022_PROGRAM), null);
  for (const patch of [{ owner: mint }, { state: 2 }, { delegate: owner, delegatedAmount: 1n }, { closeAuthority: owner }, { extensions: [...values.extensions, extension('CpiGuard', { lockCpi: true })] }]) {
    assert.throws(() => checkedTokenBalance(account(patch), token, mint, owner, TOKEN_2022_PROGRAM), /does not match/);
  }
  const quote = { ...account({ extensions: null }), programAddress: TOKEN_PROGRAM };
  assert.equal(checkedTokenBalance(quote, token, mint, owner, TOKEN_PROGRAM), 123n);
});

test('quote review rejects inactive or unfunded custody and keeps explicit execution bounds', () => {
  const state = { state: initialCurve(), profile: { active: true }, balances: { protectedBase: 0n, protectedQuote: 10_000_000n } };
  const review = reviewNativeTrade(state, 'buy', 1_000_000n, 50);
  assert.ok(review.quote.output > review.minimum && review.minimum > 0n);
  assert.equal(review.amount, 1_000_000n); assert.equal(review.slippageBps, 50);
  assert.throws(() => reviewNativeTrade({ ...state, profile: null }, 'buy', 1n, 50), /activate/);
  assert.throws(() => reviewNativeTrade({ ...state, balances: { protectedBase: null, protectedQuote: null } }, 'buy', 1_000_000n, 50), /Set up/);
  assert.throws(() => reviewNativeTrade(state, 'buy', 100_000_000n, 50), /insufficient/);
});

test('enrollment transport sequence rereads every completed step and pauses unknown submissions', async t => {
  // This fixture tests the coordinator against RPC state changes; compiled program execution is tested separately.
  const context = await identity(), values = new Map(), session = new NativeCredentialSession({ getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) });
  await session.configure(context.binding); await session.create(passphrase);
  const key = session.lease().credential.publicKey, programData = new Uint8Array([11, 22, 33]);
  let current = null, slot = 10, submissions = [], pause = true;
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    let result;
    if (method === 'getGenesisHash') result = context.genesis;
    else if (method === 'getAccountInfo') {
      const isProgram = [VAULT_PROGRAM, HOOK_PROGRAM].includes(params[0]);
      if (params[1].minContextSlot) assert.ok(slot >= params[1].minContextSlot);
      result = { context: { slot }, value: isProgram ? { owner: 'BPFLoader2111111111111111111111111111111111', executable: true, lamports: 1, rentEpoch: 0, data: [Buffer.from(programData).toString('base64'), 'base64'] } : current ? { owner: VAULT_PROGRAM, executable: false, lamports: 1, rentEpoch: 0, data: [Buffer.from(current.data).toString('base64'), 'base64'] } : null };
    } else throw new Error('Unexpected RPC method');
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { session.lock(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', programData)).toString('hex');
  const config = { endpoint: 'http://127.0.0.1:' + server.address().port + '/', genesis: context.genesis,
    programs: [VAULT_PROGRAM, HOOK_PROGRAM].map(address => ({ address, loader: 'BPFLoader2111111111111111111111111111111111', dataSha256: hash })), transactionVersions: [1], v1RuntimeEvidence: 'Transport fixture only' };
  const sender = async ([instruction]) => {
    const tag = new TextDecoder().decode(instruction.data.slice(0, 8)); submissions.push(tag); slot++;
    if (tag === 'CFENR002') current = profileAccount(context, key, 0);
    if (tag === 'CFPRE002') current = profileAccount(context, key, current.data[80] + 1);
    if (tag === 'CFACT002') { assert.equal(ml_dsa44.verify(instruction.data.slice(8), enrollmentMessage(context.binding, context.deployment, key), key), true); current = profileAccount(context, key, 4, true); }
    return { status: pause ? 'submission-unknown' : 'confirmed', slot: String(slot) };
  };
  await assert.rejects(enrollNativeProfile(config, context.owner, sender, () => {}, session), /Enrollment paused/);
  assert.deepEqual(submissions, ['CFENR002']);
  pause = false;
  const result = await enrollNativeProfile(config, context.owner, sender, () => {}, session);
  assert.equal(result.profile.active, true);
  assert.deepEqual(submissions, ['CFENR002', 'CFPRE002', 'CFPRE002', 'CFPRE002', 'CFPRE002', 'CFACT002']);
});
