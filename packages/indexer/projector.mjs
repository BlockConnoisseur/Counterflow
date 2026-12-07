import { address, getProgramDerivedAddress, isOffCurveAddress } from '@solana/kit';
import { SUPPLY, initialCurve, swap, graduate, progress } from '../protocol/curve.ts';
import { allocateFees } from '../protocol/fees.ts';
import { associatedToken, deriveNativeMarketAccounts, VAULT_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../solana/native-market.ts';
import { deriveRewardEpoch, PROTOCOL_TREASURY, REWARD_PUBLISHER } from '../solana/native-rewards.ts';
import { publicKey, utf8 } from '../solana/native-wire.ts';
import { nativeEvents, nativeInstructions, transactionKeys } from './events.mjs';
import { digest, integer } from './source.mjs';

export const json = value => JSON.parse(JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v));
export function initialProjection(config) {
  return { markets: {}, profiles: {}, tokens: {}, trades: [], claims: [], epochs: [], custodyTransfers: [], changes: [], signatures: {}, governance: [],
    lastSlot: config.anchor.slot, lastHash: config.anchor.blockhash, blockHashes: {}, transactions: 0, failedTransactions: 0,
    rewardPublisher: config.deployment?.rewardPublisher ?? REWARD_PUBLISHER,
    protocolTreasury: config.deployment?.protocolTreasury ?? PROTOCOL_TREASURY };
}
function amount(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value) || BigInt(value) > 18446744073709551615n) throw new Error('Invalid raw token amount.');
  return BigInt(value);
}
function tokenRows(rows, keys) {
  if (!Array.isArray(rows)) throw new Error('Token balance metadata is unavailable; ingestion cannot prove holdings.');
  const result = new Map();
  for (const row of rows) {
    const account = keys[integer(row.accountIndex)];
    if (!account || result.has(account) || !row.owner || !row.programId) throw new Error('Token account ownership metadata is incomplete or duplicated.');
    address(account); address(row.mint); address(row.owner);
    result.set(account, { account, mint: row.mint, authority: row.owner, balance: amount(row.uiTokenAmount?.amount), decimals: row.uiTokenAmount.decimals, program: row.programId });
  }
  return result;
}
function attribute(state, market, row) {
  const authority = row.authority;
  const profileOwner = state.profiles[authority];
  const excluded = authority === market.market || authority === (state.rewardPublisher ?? REWARD_PUBLISHER) || authority === (state.protocolTreasury ?? PROTOCOL_TREASURY) || authority === '11111111111111111111111111111111';
  return { account: row.account, authority, owner: profileOwner ?? authority, balance: row.balance,
    custody: excluded ? 'excluded' : profileOwner ? 'protected-profile' : isOffCurveAddress(address(authority)) ? 'excluded' : 'wallet' };
}
async function launch(state, event, slot, signature, config) {
  const derived = await deriveNativeMarketAccounts(address(event.creator), address(event.baseMint), address(event.quoteMint));
  if (event.nonce) {
    const [mint] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-launch-mint'), publicKey(address(event.creator)), Buffer.from(event.nonce, 'hex')] });
    if (mint !== event.baseMint) throw new Error('Native launch mint does not match its creator and nonce.');
    event = { ...event, baseVault: derived.baseVault, quoteVault: derived.quoteVault, supply: SUPPLY };
  }
  if (['market', 'baseVault', 'quoteVault'].some(field => derived[field] !== event[field]) || event.supply !== SUPPLY) throw new Error('Launch identities or supply conflict with the native template.');
  if (state.markets[event.market]) throw new Error('Duplicate native market initialization.');
  if (Object.values(state.markets).some(m => m.baseMint === event.baseMint)) throw new Error('One native base mint cannot have ambiguous market attribution.');
  const metadata = config.markets?.find(m => m.baseMint === event.baseMint && m.quoteMint === event.quoteMint);
  const record = { ...event, createdSlot: slot, creationSignature: signature, symbol: event.symbol ?? metadata?.symbol ?? null, quoteSymbol: metadata?.quoteSymbol ?? null,
    metadataSource: event.nonce ? 'creator-on-chain' : metadata ? 'local-configuration' : null, decimals: 6, quoteDecimals: 6, state: initialCurve(), supply: SUPPLY,
    creatorPaid: { quote: 0n, base: 0n }, holderPaid: { quote: 0n, base: 0n }, reserved: { quote: 0n, base: 0n }, protocolPaid: { quote: 0n, base: 0n }, epochEnd: BigInt(slot) };
  state.markets[event.market] = record;
  state.tokens[event.baseVault] = { account: event.baseVault, mint: event.baseMint, authority: event.market, balance: SUPPLY, decimals: 6, program: TOKEN_2022_PROGRAM };
  record.initialHoldings = [attribute(state, record, state.tokens[event.baseVault])];
}
function governanceProjection(state, event, context) {
  const record = { ...event, signature: context.signature, slot: String(context.slot), logIndex: event.logIndex, timestamp: context.timestamp, commitment: 'finalized' };
  delete record.kind;
  if (event.status !== 'proposed') {
    // Approvals update the open proposal; the timelock starts once the threshold is met.
    const open = state.governance.findLast(g => g.status === 'proposed' && g.target === event.target && g.buffer === event.buffer && !g.closedBy);
    if (!open) throw new Error('Governance event has no matching proposal in the indexed history.');
    if (event.status === 'executed' && (open.bufferHash !== event.bufferHash || open.action !== event.action)) throw new Error('Executed upgrade conflicts with its proposal.');
    if (event.status === 'approved') {
      open.approvals = event.approvals;
      open.approvalCount = [...event.approvals.toString(2)].filter(bit => bit === '1').length;
      open.dueSlot = event.dueSlot;
    } else open.closedBy = context.signature;
  }
  state.governance.push(record);
}
/** Proposals not yet executed or cancelled: what users must see during the timelock. */
export function pendingGovernance(state) {
  return json((state.governance ?? []).filter(g => g.status === 'proposed' && !g.closedBy));
}
async function eventProjection(state, event, context) {
  if (event.kind === 'governance') return governanceProjection(state, event, context);
  const market = state.markets[event.market];
  if (!market) throw new Error('Native event precedes complete market creation history. Backfill from an earlier anchor.');
  const provenance = { id: `${context.signature}:${event.logIndex}`, signature: context.signature, slot: String(context.slot), transactionIndex: context.transactionIndex, logIndex: event.logIndex, timestamp: context.timestamp, commitment: 'finalized' };
  if (event.kind === 'attest') {
    if (event.owner !== market.creator || market.attestation) throw new Error('Creator attestation conflicts with the recorded creator.');
    market.attestation = { creator: event.owner, keyEpoch: event.keyEpoch, ...provenance };
  } else if (event.kind === 'custody') {
    const accounts = await deriveNativeMarketAccounts(address(event.owner), address(market.baseMint), address(market.quoteMint));
    const walletQuote = await associatedToken(address(event.owner), address(market.quoteMint), TOKEN_PROGRAM);
    const expected = event.direction === 'deposit' ? [walletQuote, accounts.quoteUser] : [accounts.quoteUser, walletQuote];
    if (event.profile !== accounts.profile || event.quoteMint !== market.quoteMint || event.amount === 0n || event.source !== expected[0] || event.destination !== expected[1]) throw new Error('Custody event conflicts with native account attribution.');
    state.custodyTransfers.push({ ...event, ...provenance });
  } else if (event.kind === 'trade') {
    const side = event.operation % 2 === 0 ? 'buy' : 'sell';
    const phase = event.operation < 6 ? 'curve' : 'amm';
    if (market.state.phase !== phase) throw new Error('Trade phase conflicts with projected market state.');
    const quoted = swap(market.state, side, event.input);
    if (quoted.input !== event.input || quoted.output !== event.output || quoted.fee !== event.fee ||
        ['creator', 'holders', 'protocol'].some(k => quoted.feeAllocation[k] !== event.allocation[k])) throw new Error('Trade amount or fee event conflicts with deterministic native settlement.');
    market.state = quoted.next;
    const baseAmount = side === 'buy' ? event.output : event.input;
    const quoteAmount = side === 'buy' ? event.input : event.output;
    state.trades.push({ ...provenance, market: event.market, owner: event.owner, phase, side, input: event.input, output: event.output,
      baseAmount, quoteAmount, fee: event.fee, feeMint: phase === 'amm' && side === 'sell' ? market.baseMint : market.quoteMint, allocation: event.allocation });
  } else if (event.kind === 'graduation') {
    const next = graduate(market.state);
    if (next.ammBase !== event.base || next.ammQuote !== event.quote || next.unallocatedBase !== event.surplus) throw new Error('Graduation event conflicts with funded seed.');
    market.state = next;
  } else if (event.kind === 'epoch') {
    if (await deriveRewardEpoch(address(event.market), event.end) !== event.epoch || event.start !== market.epochEnd || event.end - event.start < 150n || event.end + 32n > BigInt(context.slot) || /^0+$/.test(event.root) || /^0+$/.test(event.sourceHash) || (!event.quote && !event.base) || state.epochs.some(e => e.epoch === event.epoch)) throw new Error('Reward epoch conflicts with publication rules.');
    for (const asset of ['quote', 'base']) {
      const fees = allocateFees(asset === 'quote' ? market.state.fees : market.state.baseFees);
      if (event[asset] > fees.holders - market.holderPaid[asset] - market.reserved[asset]) throw new Error('Reward epoch exceeds collected fee funding.');
      market.reserved[asset] += event[asset];
    }
    market.epochEnd = event.end;
    state.epochs.push({ ...event, ...provenance, paid: { quote: 0n, base: 0n } });
  } else if (event.kind.endsWith('-claim')) {
    if (!event.quote && !event.base) throw new Error('Empty reward claim.');
    if (event.kind === 'creator-claim') {
      if (event.owner !== market.creator) throw new Error('Creator claim has the wrong beneficiary.');
      for (const asset of ['quote', 'base']) {
        const allocated = allocateFees(asset === 'quote' ? market.state.fees : market.state.baseFees).creator;
        if (event[asset] !== allocated - market.creatorPaid[asset]) throw new Error('Creator claim does not reconcile with accrued fees.');
        market.creatorPaid[asset] += event[asset];
      }
    } else if (event.kind === 'protocol-claim') {
      if (event.owner !== (state.protocolTreasury ?? PROTOCOL_TREASURY)) throw new Error('Protocol claim has the wrong beneficiary.');
      market.protocolPaid ??= { quote: 0n, base: 0n };
      for (const asset of ['quote', 'base']) {
        const allocated = allocateFees(asset === 'quote' ? market.state.fees : market.state.baseFees).protocol;
        if (event[asset] !== allocated - market.protocolPaid[asset]) throw new Error('Protocol claim does not reconcile with accrued fees.');
        market.protocolPaid[asset] += event[asset];
      }
    } else {
      const epoch = state.epochs.find(e => e.epoch === event.epoch);
      if (!epoch || epoch.market !== event.market || [market.creator, market.market, state.rewardPublisher ?? REWARD_PUBLISHER, state.protocolTreasury ?? PROTOCOL_TREASURY].includes(event.owner) || state.claims.some(c => c.epoch === event.epoch && c.owner === event.owner)) throw new Error('Duplicate or unauthorized holder claim.');
      for (const asset of ['quote', 'base']) {
        epoch.paid[asset] += event[asset];
        if (epoch.paid[asset] > epoch[asset] || market.reserved[asset] < event[asset]) throw new Error('Holder claim exceeds reserved funds.');
        market.reserved[asset] -= event[asset]; market.holderPaid[asset] += event[asset];
      }
    }
    state.claims.push({ ...event, ...provenance });
  }
}

function applyBalances(state, pre, post, context, newMarkets) {
  for (const market of Object.values(state.markets)) {
    const accounts = new Set([...pre.keys(), ...post.keys()].filter(account => (pre.get(account) ?? post.get(account)).mint === market.baseMint));
    const changes = [];
    for (const account of accounts) {
      const before = pre.get(account), after = post.get(account);
      const row = after ?? before;
      if (row.decimals !== 6 || row.program !== TOKEN_2022_PROGRAM || (before && after && (before.mint !== after.mint || before.program !== after.program))) throw new Error('Native token identity or decimals changed.');
      const prior = state.tokens[account];
      if (!newMarkets.has(market.market) && ((prior?.balance ?? 0n) !== (before?.balance ?? 0n) || (prior && before && prior.authority !== before.authority))) throw new Error('Pre-token state conflicts with the durable ownership journal.');
      const opening = prior ?? { ...row, balance: 0n };
      const closing = after ?? { ...opening, balance: 0n };
      changes.push({ before: attribute(state, market, opening), after: attribute(state, market, closing) });
      state.tokens[account] = closing;
    }
    if (changes.length) {
      const supply = Object.values(state.tokens).filter(t => t.mint === market.baseMint).reduce((sum, t) => sum + t.balance, 0n);
      if (supply > market.supply) throw new Error('Native immutable supply increased or token history is incomplete.');
      state.changes.push({ market: market.market, slot: context.slot, signature: context.signature, transactionIndex: context.transactionIndex, changes, burned: market.supply - supply });
      market.supply = supply;
    }
    const base = state.tokens[market.baseVault];
    const quote = post.get(market.quoteVault);
    const ledger = market.state;
    const expectedBase = (ledger.phase === 'amm' ? ledger.ammBase + ledger.unallocatedBase : SUPPLY - ledger.sold) + ledger.baseFees - market.creatorPaid.base - market.holderPaid.base - (market.protocolPaid?.base ?? 0n);
    const expectedQuote = (ledger.phase === 'amm' ? ledger.ammQuote : ledger.reserve) + ledger.fees - market.creatorPaid.quote - market.holderPaid.quote - (market.protocolPaid?.quote ?? 0n);
    if ((base && base.balance < expectedBase) || (quote && (quote.program !== TOKEN_PROGRAM || quote.authority !== market.market || quote.balance < expectedQuote))) throw new Error('Native vault balances do not back principal and fee liabilities.');
  }
}

export async function applyBlock(state, slot, block, config) {
  integer(slot); integer(block.parentSlot); address(block.blockhash); address(block.previousBlockhash);
  // Sparse ingestion skips blocks without Counterflow transactions; an adjacent parent must still chain exactly.
  const gapAllowed = config?.ingestion?.mode === 'sparse' && block.parentSlot > state.lastSlot && block.parentSlot < slot;
  if (slot <= state.lastSlot || (!gapAllowed && (block.parentSlot !== state.lastSlot || block.previousBlockhash !== state.lastHash))) throw new Error('Finalized fork, omitted parent, or out-of-order block.');
  if (!Array.isArray(block.transactions) || (block.blockTime !== null && (!Number.isSafeInteger(block.blockTime) || block.blockTime < 0))) throw new Error('Missing full finalized block data.');
  for (let transactionIndex = 0; transactionIndex < block.transactions.length; transactionIndex++) {
    const transaction = block.transactions[transactionIndex], meta = transaction.meta;
    if (!meta || !Object.hasOwn(meta, 'err')) throw new Error('Transaction execution outcome is unavailable.');
    const signature = transaction.transaction?.signatures?.[0];
    if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new Error('Missing transaction signature.');
    if (state.signatures[signature]) throw new Error('Duplicate finalized transaction signature.');
    state.signatures[signature] = slot; state.transactions++;
    if (meta.err !== null) { state.failedTransactions++; continue; }
    const keys = transactionKeys(transaction);
    const pre = tokenRows(meta.preTokenBalances, keys), post = tokenRows(meta.postTokenBalances, keys);
    const relevant = keys.includes(VAULT_PROGRAM);
    const events = relevant ? nativeEvents(meta.logMessages) : [];
    const instructions = relevant ? nativeInstructions(transaction, keys) : [];
    for (const instruction of instructions.filter(i => i.tag === 'CFENR002')) {
      const [owner, profile] = instruction.accounts;
      const [expected] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-profile'), publicKey(address(owner))] });
      if (profile !== expected) throw new Error('Profile attribution conflicts with its canonical owner.');
      state.profiles[profile] = owner;
    }
    const newMarkets = new Set();
    for (const event of events.filter(e => e.kind === 'launch')) {
      await launch(state, event, slot, signature, config); newMarkets.add(event.market);
    }
    for (const instruction of instructions.filter(i => i.tag === 'CFMKINI3')) {
      const [creator, market, baseMint, quoteMint, baseVault, quoteVault] = instruction.accounts;
      if (!newMarkets.has(market)) { await launch(state, { kind: 'launch', market, creator, baseMint, quoteMint, baseVault, quoteVault, supply: SUPPLY }, slot, signature, config); newMarkets.add(market); }
    }
    // Filtered sources carry the transaction's true position within the finalized block.
    const position = transaction.blockIndex === undefined ? transactionIndex : integer(transaction.blockIndex);
    const context = { slot, signature, transactionIndex: position, timestamp: block.blockTime === null ? null : new Date(block.blockTime * 1000).toISOString() };
    for (const event of events.filter(e => e.kind !== 'launch')) await eventProjection(state, event, context);
    applyBalances(state, pre, post, context, newMarkets);
  }
  state.lastSlot = slot; state.lastHash = block.blockhash; state.blockHashes[slot] = digest(block);
}

export function marketView(market, state) {
  const { state: ledger } = market;
  const trades = state.trades.filter(t => t.market === market.market);
  const allocations = { quote: allocateFees(ledger.fees), base: allocateFees(ledger.baseFees) };
  return json({ market: market.market, creator: market.creator, baseMint: market.baseMint, quoteMint: market.quoteMint,
    baseVault: market.baseVault, quoteVault: market.quoteVault, symbol: market.symbol, quoteSymbol: market.quoteSymbol,
    name: market.name ?? null, uri: market.uri ?? null, metadataSource: market.metadataSource, decimals: 6, quoteDecimals: 6, phase: ledger.phase,
    creationSlot: market.createdSlot, creationSignature: market.creationSignature, supply: market.supply,
    state: ledger, progress: progress(ledger), tradeCount: trades.length,
    volumeQuote: trades.reduce((n, t) => n + t.quoteAmount, 0n), allocations,
    creatorPaid: market.creatorPaid, holderPaid: market.holderPaid, reserved: market.reserved,
    creatorClaimable: { quote: allocations.quote.creator - market.creatorPaid.quote, base: allocations.base.creator - market.creatorPaid.base },
    protocolPaid: market.protocolPaid ?? { quote: 0n, base: 0n },
    // Set only by the creator's ML-DSA proof; a launch signed with Ed25519 alone is not verified.
    creatorVerified: Boolean(market.attestation), creatorAttestation: market.attestation ?? null,
    lastTrade: trades.at(-1) ?? null });
}
export function holdingsView(state, { market: marketKey, owner } = {}) {
  const totals = new Map();
  for (const market of Object.values(state.markets).filter(m => !marketKey || m.market === marketKey)) {
    for (const row of Object.values(state.tokens).filter(t => t.mint === market.baseMint && t.balance > 0n)) {
      const holding = attribute(state, market, row);
      if (owner && holding.owner !== owner) continue;
      const id = `${market.market}:${holding.owner}:${holding.custody}`;
      const item = totals.get(id) ?? { market: market.market, mint: market.baseMint, owner: holding.owner, custody: holding.custody, balance: 0n, decimals: 6, accounts: [], eligible: holding.custody !== 'excluded' && holding.owner !== market.creator,
        eligibilityReason: holding.custody === 'excluded' ? 'Excluded protocol, pool, burn or unattributed program authority.' : holding.owner === market.creator ? 'Creator holdings are excluded by reward policy.' : 'Holding time may qualify in a funded, published epoch.' };
      item.balance += holding.balance; item.accounts.push(row.account); totals.set(id, item);
    }
  }
  return json([...totals.values()]);
}
