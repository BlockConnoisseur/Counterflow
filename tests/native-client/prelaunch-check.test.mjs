import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';
import { checkLaunch, readyToLaunch, LOADER_V3, TOKEN_2022 } from '../../packages/solana/prelaunch-check.ts';

const vault = address('J9PeGgdi31v786HfQx1jAzEdPuZadtci7tmLMzhJdXhb');
const hook = address('7L3JceJ9mLHzoqPMKw47orrHvhZbQ4QUuBFwB3zQngwR');
const mint = address('HChGsWEYMYmjpE8FdrYZpTwgW4QtM4UdPk8YMGteNrSg');
const stranger = address('BxsZxh4oDFoDxCPfzoJPqUXEMQhgU7cH9821sibEY98R');
const enc = getAddressEncoder();
const utf8 = text => new TextEncoder().encode(text);
const pda = async (program, seeds) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0];
const governance = await pda(vault, [utf8('cf-upgrade-authority')]);
const code = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3]);
const codeSha = createHash('sha256').update(code).digest('hex');

function programData(authority) {
  const data = new Uint8Array(45 + code.length + 16);
  data[0] = 3;
  if (authority) { data[12] = 1; data.set(enc.encode(authority), 13); }
  data.set(code, 45);
  return data;
}
function mintData({ mintAuthority = null, freeze = null, hookAuthority = null, hookProgram = hook, extra = [], supply = 1_000_000_000n * 10n ** 6n, noHook = false } = {}) {
  const hookBody = new Uint8Array(64);
  if (hookAuthority) hookBody.set(enc.encode(hookAuthority), 0);
  if (hookProgram) hookBody.set(enc.encode(hookProgram), 32);
  const tlv = [...(noHook ? [] : [[14, hookBody]]), [18, new Uint8Array(64)], ...extra];
  const size = 166 + tlv.reduce((sum, [, body]) => sum + 4 + body.length, 0);
  const data = new Uint8Array(size), view = new DataView(data.buffer);
  if (mintAuthority) { view.setUint32(0, 1, true); data.set(enc.encode(mintAuthority), 4); }
  view.setBigUint64(36, supply, true); data[44] = 6; data[45] = 1;
  if (freeze) { view.setUint32(46, 1, true); data.set(enc.encode(freeze), 50); }
  data[165] = 1;
  let at = 166;
  for (const [type, body] of tlv) { view.setUint16(at, type, true); view.setUint16(at + 2, body.length, true); data.set(body, at + 4); at += 4 + body.length; }
  return data;
}
async function chain({ authority = governance, mint: mintOptions = {}, drop = [] } = {}) {
  const accounts = new Map();
  for (const program of [vault, hook]) {
    const dataAddress = await pda(LOADER_V3, [enc.encode(program)]);
    const pointer = new Uint8Array(36); pointer[0] = 2; pointer.set(enc.encode(dataAddress), 4);
    accounts.set(program, { owner: LOADER_V3, executable: true, data: pointer });
    accounts.set(dataAddress, { owner: LOADER_V3, executable: false, data: programData(authority) });
  }
  accounts.set(mint, { owner: TOKEN_2022, executable: false, data: mintData(mintOptions) });
  for (const seed of ['extra-account-metas', 'mint-policy'])
    accounts.set(await pda(hook, [utf8(seed), enc.encode(mint)]), { owner: hook, executable: false, data: new Uint8Array(8) });
  for (const key of drop) accounts.delete(key);
  return async key => accounts.get(key) ?? null;
}
const expected = (extra = {}) => ({ vault, hook, mint, codeSha256: { vault: codeSha, hook: codeSha }, decimals: 6, totalSupply: 1_000_000_000n, ...extra });
const failed = results => results.filter(result => !result.ok).map(result => result.check);

test('a token and programs in launch state pass', async () => {
  const results = await checkLaunch(await chain(), expected());
  assert.deepEqual(failed(results), []);
  assert.equal(readyToLaunch(results), true);
});

test('a hook that can still be changed or cleared fails', async () => {
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { hookAuthority: stranger } }), expected())), ['hook authority revoked']);
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { hookProgram: null } }), expected())), ['hook points at Counterflow hook']);
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { hookProgram: stranger } }), expected())), ['hook points at Counterflow hook']);
});

test('freeze authority, unknown extensions and missing hook accounts fail', async () => {
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { freeze: stranger } }), expected())), ['freeze authority revoked']);
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { extra: [[12, new Uint8Array(32)]] } }), expected())), ['mint extensions allowed']);
  const list = await pda(hook, [utf8('extra-account-metas'), enc.encode(mint)]);
  assert.deepEqual(failed(await checkLaunch(await chain({ drop: [list] }), expected())), ['hook account list']);
});

test('a single-key or immutable upgrade authority and unreviewed code fail', async () => {
  assert.deepEqual(failed(await checkLaunch(await chain({ authority: stranger }), expected())),
    ['vault upgrade authority is governance', 'hook upgrade authority is governance']);
  assert.deepEqual(failed(await checkLaunch(await chain({ authority: null }), expected())),
    ['vault upgrade authority is governance', 'hook upgrade authority is governance']);
  assert.deepEqual(failed(await checkLaunch(await chain(), expected({ codeSha256: { vault: codeSha } }))), ['hook code matches reviewed build']);
  assert.deepEqual(failed(await checkLaunch(await chain(), expected({ codeSha256: { vault: '00'.repeat(32), hook: codeSha } }))), ['vault code matches reviewed build']);
});

test('mint authority blocks launch, even the known issuance key', async () => {
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { mintAuthority: stranger } }), expected())), ['mint authority revoked']);
  const pending = await checkLaunch(await chain({ mint: { mintAuthority: stranger } }), expected({ issuingAuthority: stranger }));
  assert.deepEqual(failed(pending), []);
  assert.equal(readyToLaunch(pending), false);
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { supply: 5n } }), expected())), ['total supply']);
});

test('flagship mode: a two-way token must have no hook, and needs no hook accounts', async () => {
  const flagship = expected({ mode: 'flagship' });
  const passing = await checkLaunch(await chain({ mint: { noHook: true } }), flagship);
  assert.deepEqual(failed(passing), []);
  assert.equal(readyToLaunch(passing), true);
  assert.deepEqual(failed(await checkLaunch(await chain(), flagship)), ['mint extensions allowed', 'no transfer hook (two-way token)']);
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { noHook: true, freeze: stranger } }), flagship)), ['freeze authority revoked']);
  assert.deepEqual(failed(await checkLaunch(await chain({ mint: { noHook: true } }), expected())), ['transfer hook present']);
});
