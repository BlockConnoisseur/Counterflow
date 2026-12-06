// Probe: does a public RPC parse, simulate and (on devnet, optionally) land a signed v1
// transaction larger than the 1,232-byte legacy/v0 envelope?
// Usage: node scripts/development/probe-v1-network.mjs <rpc-url> [--submit] [--bytes N]
// Uses a throwaway in-memory key. --submit requests a devnet airdrop and sends the packet;
// never point --submit at mainnet.
import {
  appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, generateKeyPairSigner,
  getBase64EncodedWireTransaction, getTransactionEncoder, setTransactionMessageConfig, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, signTransaction, address,
} from '@solana/kit';

const [url, ...flags] = process.argv.slice(2);
if (!url) throw new Error('RPC URL required.');
const submit = flags.includes('--submit');
if (submit && /mainnet/.test(url)) throw new Error('Refusing to submit on mainnet.');
const target = Number(flags[flags.indexOf('--bytes') + 1]) || 3152;
const MEMO = address('MemoSq4gqABAXKGQ7r3MSJ3t8GdT7Kgj9zEJ3Wd7nF8');

const rpc = async (method, params) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return response.json();
};

const payer = await generateKeyPairSigner();
const { result: { value: lifetime } } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
const build = memoLength => {
  const message = setTransactionMessageConfig({ computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 1024 * 1024 },
    setTransactionMessageFeePayer(payer.address, createTransactionMessage({ version: 1 })));
  return compileTransaction(appendTransactionMessageInstructions([{
    programAddress: MEMO, accounts: [], data: new TextEncoder().encode('cf-v1-probe:'.padEnd(memoLength, 'x')),
  }], setTransactionMessageLifetimeUsingBlockhash({ blockhash: lifetime.blockhash, lastValidBlockHeight: BigInt(lifetime.lastValidBlockHeight) }, message)));
};
const base = getTransactionEncoder().encode(build(16)).length;
const unsigned = build(16 + target - base);
const signed = await signTransaction([payer.keyPair], unsigned);
const wire = getBase64EncodedWireTransaction(signed);
const size = getTransactionEncoder().encode(signed).length;
const versionByte = new Uint8Array(signed.messageBytes)[0];
console.log(JSON.stringify({ url, size, versionByte: '0x' + versionByte.toString(16), payer: payer.address }));

const simulation = await rpc('simulateTransaction', [wire, { encoding: 'base64', sigVerify: true, commitment: 'confirmed' }]);
console.log('simulate', JSON.stringify(simulation.error ?? simulation.result?.value?.err ?? 'ok'));

if (submit) {
  const airdrop = await rpc('requestAirdrop', [payer.address, 1_000_000_000, { commitment: 'confirmed' }]);
  if (airdrop.error) { console.log('airdrop', JSON.stringify(airdrop.error)); process.exit(2); }
  for (let i = 0; i < 40; i++) {
    const { result } = await rpc('getBalance', [payer.address, { commitment: 'confirmed' }]);
    if (result?.value > 0) break;
    await new Promise(r => setTimeout(r, 1500));
  }
  const { result: { value: fresh } } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const message = setTransactionMessageConfig({ computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 1024 * 1024 },
    setTransactionMessageFeePayer(payer.address, createTransactionMessage({ version: 1 })));
  const tx = await signTransaction([payer.keyPair], compileTransaction(appendTransactionMessageInstructions([{
    programAddress: MEMO, accounts: [], data: new TextEncoder().encode('cf-v1-probe:'.padEnd(16 + target - base, 'x')),
  }], setTransactionMessageLifetimeUsingBlockhash({ blockhash: fresh.blockhash, lastValidBlockHeight: BigInt(fresh.lastValidBlockHeight) }, message))));
  const sent = await rpc('sendTransaction', [getBase64EncodedWireTransaction(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  console.log('send', JSON.stringify(sent.error ?? sent.result));
  if (sent.result) {
    for (let i = 0; i < 60; i++) {
      const { result } = await rpc('getSignatureStatuses', [[sent.result], { searchTransactionHistory: true }]);
      const status = result?.value?.[0];
      if (status?.confirmationStatus === 'finalized' || status?.err) { console.log('status', JSON.stringify(status)); break; }
      await new Promise(r => setTimeout(r, 2000));
    }
    const fetched = await rpc('getTransaction', [sent.result, { encoding: 'base64', maxSupportedTransactionVersion: 1, commitment: 'finalized' }]);
    console.log('fetched', JSON.stringify({ version: fetched.result?.version, err: fetched.result?.meta?.err, fee: fetched.result?.meta?.fee,
      cu: fetched.result?.meta?.computeUnitsConsumed, bytes: fetched.result ? Buffer.from(fetched.result.transaction[0], 'base64').length : null, error: fetched.error }));
  }
}
