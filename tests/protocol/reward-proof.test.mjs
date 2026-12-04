import test from 'node:test';
import assert from 'node:assert/strict';
import { getAddressDecoder } from '@solana/kit';
import { holderRewardLeaf } from '../../packages/solana/native-rewards.ts';
import { readHolderAllocation } from '../../apps/web/src/rewards-data.ts';
const key = n => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const hex = bytes => Buffer.from(bytes).toString('hex');
test('missing inclusion proof remains unverified, never a zero-eligibility assertion', async () => {
  const market = key(42), owner = key(43), endSlot = 150n;
  const distribution = {root:await holderRewardLeaf(market,endSlot,owner,300n,30n), sourceHash:new Uint8Array(32).fill(7)};
  const archive = {market, endSlot:'150', root:hex(distribution.root), sourceHash:hex(distribution.sourceHash), claims:[{owner,quote:'300',base:'30',proof:[]}]};
  assert.deepEqual(await readHolderAllocation(archive,market,endSlot,owner,distribution), {quote:300n,base:30n,proof:[],proofAvailable:true});
  assert.equal((await readHolderAllocation({...archive,claims:[]},market,endSlot,owner,distribution)).proofAvailable,false);
  await assert.rejects(readHolderAllocation({...archive,claims:[{...archive.claims[0],quote:'301'}]},market,endSlot,owner,distribution),/does not match/);
  await assert.rejects(readHolderAllocation({...archive,claims:[archive.claims[0],archive.claims[0]]},market,endSlot,owner,distribution),/duplicate/);
  await assert.rejects(readHolderAllocation({...archive,market:key(44)},market,endSlot,owner,distribution),/does not match/);
});
