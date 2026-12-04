import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';
import { buildNativeLaunch } from '../../packages/solana/native-launch.ts';
import { VAULT_PROGRAM, HOOK_PROGRAM, TOKEN_2022_PROGRAM } from '../../packages/solana/native-market.ts';

const input = { creator: address('11111111111111111111111111111112'), quoteMint: address('11111111111111111111111111111113'),
  nonce: new Uint8Array(32).fill(93), name: 'Counterflow Launch', symbol: 'CFL', uri: 'https://example.invalid/counterflow.json' };

test('native launch derives its mint from creator + public nonce and encodes a single-signer immutable template', async () => {
  const { accounts, instruction } = await buildNativeLaunch(input);
  const [expected] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM,
    seeds: [new TextEncoder().encode('cf-launch-mint'), getAddressEncoder().encode(input.creator), input.nonce] });
  assert.equal(accounts.baseMint, expected);
  assert.equal(instruction.programAddress, VAULT_PROGRAM);
  assert.deepEqual(instruction.accounts.filter(a => a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER),
    [{ address: input.creator, role: AccountRole.WRITABLE_SIGNER }]);
  assert.equal(instruction.accounts[8].address, HOOK_PROGRAM);
  assert.equal(instruction.accounts[10].address, TOKEN_2022_PROGRAM);
  assert.equal(instruction.accounts.length, 14);
  const bytes = instruction.data;
  assert.equal(new TextDecoder().decode(bytes.slice(0, 8)), 'CFLNCH01');
  assert.deepEqual(bytes.slice(8, 40), input.nonce);
  assert.deepEqual(bytes.slice(40, 44), Uint8Array.of(input.name.length, input.symbol.length, input.uri.length, 0));
  assert.equal(new TextDecoder().decode(bytes.slice(44)), input.name + input.symbol + input.uri);
  const repeated = await buildNativeLaunch(input);
  assert.equal(repeated.accounts.baseMint, accounts.baseMint);
  assert.notEqual((await buildNativeLaunch({ ...input, nonce: new Uint8Array(32).fill(94) })).accounts.baseMint, accounts.baseMint);
});

test('native launch rejects metadata outside the reviewed template before signing', async () => {
  for (const invalid of [
    { nonce: new Uint8Array(31) }, { name: '' }, { name: ' x' }, { name: 'x\u0000' }, { name: 'é'.repeat(17) },
    { symbol: 'x' }, { symbol: 'bad' }, { symbol: 'ABCDEFGHIJK' }, { symbol: 'AA!' },
    { uri: 'javascript:alert(1)' }, { uri: 'https://' }, { uri: 'https://x y' }, { uri: 'https://' + 'x'.repeat(193) },
  ]) await assert.rejects(buildNativeLaunch({ ...input, ...invalid }));
  for (const uri of ['ipfs://bafytest', 'ar://test']) assert.ok((await buildNativeLaunch({ ...input, uri })).instruction);
});
