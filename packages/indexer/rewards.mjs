import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { address } from '@solana/kit';
import { compileRewardEpoch } from '../protocol/reward-epoch.ts';
import { allocateFees } from '../protocol/fees.ts';
import { rewardEpochTerms, REWARD_PUBLISHER, verifyHolderProof } from '../solana/native-rewards.ts';
import { digest, integer } from './source.mjs';
import { json } from './projector.mjs';

export async function buildRewardProposal(store, marketKey, requestedEnd) {
  if (store.blocked) throw new Error('A blocked archive cannot build rewards.');
  const market = store.state.markets[marketKey], end = BigInt(integer(requestedEnd));
  if (!market || end > BigInt(store.state.lastSlot)) throw new Error('Reward period is not covered by the finalized archive.');
  const start = market.epochEnd;
  const changes = store.state.changes.filter(c => c.market === marketKey && BigInt(c.slot) < end);
  const records = new Map(market.initialHoldings.map(h => [h.account, structuredClone(h)]));
  // The compiler uses a fixed account inventory. Accounts created later start at zero.
  for (const change of changes) for (const item of change.changes) {
    if (!records.has(item.before.account)) records.set(item.before.account, { ...item.before, balance: 0n });
  }
  for (const change of changes.filter(c => BigInt(c.slot) < start)) for (const item of change.changes) records.set(item.after.account, structuredClone(item.after));
  const opening = structuredClone([...records.values()]);
  const journal = [];
  let currentSlot = -1, index = 0;
  for (const group of changes.filter(c => BigInt(c.slot) >= start)) {
    if (group.slot !== currentSlot) { currentSlot = group.slot; index = 0; }
    const at = () => ({ slot: BigInt(group.slot), index: index++, signature: group.signature });
    const negative = [], positive = [];
    for (const item of [...group.changes].sort((a, b) => a.before.account.localeCompare(b.before.account))) {
      const before = records.get(item.before.account), after = item.after;
      if (before.balance !== item.before.balance) throw new Error('Reward ownership journal does not reconcile.');
      if (before.authority !== after.authority || before.owner !== after.owner || before.custody !== after.custody) {
        journal.push({ ...at(), kind: 'authority', account: after.account, authority: after.authority, owner: after.owner, custody: after.custody });
      }
      const delta = after.balance - before.balance;
      if (delta < 0n) negative.push({ account: after.account, amount: -delta });
      if (delta > 0n) positive.push({ account: after.account, amount: delta });
      records.set(after.account, structuredClone(after));
    }
    // Intra-transaction order has zero slot-duration. Net deltas preserve all slot-weighted rights.
    for (const debit of negative) for (const credit of positive) {
      const amount = debit.amount < credit.amount ? debit.amount : credit.amount;
      if (!amount) continue;
      journal.push({ ...at(), kind: 'transfer', source: debit.account, destination: credit.account, amount });
      debit.amount -= amount; credit.amount -= amount;
    }
    if (positive.some(item => item.amount)) throw new Error('Unexplained mint increase prevents reward publication.');
    for (const debit of negative.filter(item => item.amount)) journal.push({ ...at(), kind: 'burn', account: debit.account, amount: debit.amount });
  }
  // A later trade must not be reassigned to an already-ended eligibility period.
  const accrued = { quote: 0n, base: 0n };
  for (const trade of store.state.trades.filter(t => t.market === marketKey && BigInt(t.slot) < end)) accrued[trade.feeMint === market.quoteMint ? 'quote' : 'base'] += trade.fee;
  const quoteBudget = allocateFees(accrued.quote).holders - market.holderPaid.quote - market.reserved.quote;
  const baseBudget = allocateFees(accrued.base).holders - market.holderPaid.base - market.reserved.base;
  if (quoteBudget < 0n || baseBudget < 0n) throw new Error('Previously allocated rewards exceed the fee funding available at the requested epoch boundary.');
  const sourceHash = digest({ genesis: store.config.deployment.genesis, config: digest(store.config), market: marketKey,
    start: String(start), end: String(end), archive: store.digest, opening: json(opening), journal: json(journal), closing: json([...records.values()]) });
  const epoch = await compileRewardEpoch({ market: address(marketKey), creator: address(market.creator), start, end,
    supply: opening.reduce((n, h) => n + h.balance, 0n), holdings: opening, journal,
    closingSupply: [...records.values()].reduce((n, h) => n + h.balance, 0n), closing: [...records.values()], quoteBudget, baseBudget,
    source: { commitment: 'finalized', complete: true, archiveHash: Buffer.from(sourceHash, 'hex') } });
  const root = Buffer.from(epoch.root).toString('hex');
  const terms = rewardEpochTerms(start, end, epoch.quote, epoch.base, epoch.root, epoch.sourceHash);
  const publisher = address(store.config.deployment.rewardPublisher ?? REWARD_PUBLISHER);
  const proposal = json({ version: 1, status: 'unsigned-proposal', market: marketKey, startSlot: start, endSlot: end,
    root, sourceHash, totalWeight: epoch.totalWeight, quote: epoch.quote, base: epoch.base, dust: epoch.dust,
    claims: epoch.leaves.map(l => ({ owner: l.owner, quote: l.quote, base: l.base, proof: l.proof.map(p => Buffer.from(p).toString('hex')) })),
    // Publication needs the publisher's Ed25519 signature and an ML-DSA-44 signature from its active
    // profile key over rewardEpochSigningBytes(publisher, market, profile, terms); neither is made here.
    publication: { publisher, termsBase64: Buffer.from(terms).toString('base64'), requires: 'publisher Ed25519 + ML-DSA-44 (counterflow.epoch)' },
    source: { commitment: 'finalized', genesis: store.config.deployment.genesis, archiveDigest: store.digest, throughSlot: String(store.state.lastSlot) },
    limitation: 'Eligibility is derived from this pinned RPC archive; the on-chain publisher remains trusted. Publication requires separate Ed25519 and ML-DSA-44 authorization by the publisher. Only fees collected before the exclusive epoch end fund the period; rounding dust stays undistributed.' });
  const folder = join(store.root, 'proposals'); await mkdir(folder, { recursive: true });
  const path = join(folder, `${marketKey}-${end}.json`);
  // Immutable local proposal: do not silently replace a reviewed root for an existing period.
  try { await writeFile(path, JSON.stringify(proposal, null, 2), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = JSON.parse(await readFile(path, 'utf8'));
    if (previous.root !== proposal.root || previous.sourceHash !== proposal.sourceHash) throw new Error('An existing proposal for this epoch conflicts with the current archive. Review it explicitly.');
    return { path, proposal: previous };
  }
  return { path, proposal };
}

export async function publishedProof(store, market, end) {
  address(market); integer(end);
  const epoch = store.state.epochs.find(e => e.market === market && e.end === BigInt(end));
  if (!epoch) return null;
  let proposal;
  try { proposal = JSON.parse(await readFile(join(store.root, 'proposals', `${market}-${end}.json`), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (proposal.market !== market || proposal.endSlot !== String(end) || proposal.root !== epoch.root || proposal.sourceHash !== epoch.sourceHash || !Array.isArray(proposal.claims)) throw new Error('Proof archive conflicts with the finalized published epoch.');
  const owners = new Set(); let quote = 0n, base = 0n;
  for (const claim of proposal.claims) {
    if (owners.has(claim.owner) || !Array.isArray(claim.proof) || claim.proof.some(p => !/^[a-f0-9]{64}$/.test(p)) || !/^\d{1,20}$/.test(claim.quote) || !/^\d{1,20}$/.test(claim.base) ||
        !await verifyHolderProof(address(market), BigInt(end), address(claim.owner), BigInt(claim.quote), BigInt(claim.base), claim.proof.map(p => Buffer.from(p, 'hex')), Buffer.from(epoch.root, 'hex'))) throw new Error('Invalid holder proof archive.');
    owners.add(claim.owner); quote += BigInt(claim.quote); base += BigInt(claim.base);
  }
  if (quote !== epoch.quote || base !== epoch.base) throw new Error('Proof archive totals conflict with the funded epoch.');
  return proposal;
}
