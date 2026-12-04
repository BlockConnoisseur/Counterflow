import { getProgramDerivedAddress, type Address } from '@solana/kit';
import { checkedAmount } from './fees.ts';
import { VAULT_PROGRAM } from '../solana/native-market.ts';
import { holderRewardLeaf, rewardNode, REWARD_PUBLISHER } from '../solana/native-rewards.ts';
import { publicKey, utf8 } from '../solana/native-wire.ts';

export type Holding = { account: Address; authority: Address; owner: Address; balance: bigint;
  custody: 'wallet' | 'protected-profile' | 'excluded' };
type EventPosition = { slot: bigint; index: number; signature: string };
export type HoldingEvent = EventPosition & ({ kind: 'transfer'; source: Address; destination: Address; amount: bigint } |
  { kind: 'burn'; account: Address; amount: bigint } |
  { kind: 'authority'; account: Address; authority: Address; owner: Address; custody: Holding['custody'] });
export type EpochInput = { market: Address; creator: Address; start: bigint; end: bigint;
  supply: bigint; holdings: Holding[]; journal: HoldingEvent[]; closingSupply: bigint; closing: Holding[]; quoteBudget: bigint; baseBudget: bigint;
  source: { commitment: 'finalized'; complete: true; archiveHash: Uint8Array } };

/** Deterministic distribution compiler. The caller must independently verify the source
 * archive's completeness, finalized chain identity, mint and fee-funding provenance.
 * This function validates reconciliation; it does not turn JSON into chain evidence. */
export async function compileRewardEpoch(input: EpochInput) {
  const { market, creator, start, end, source } = input;
  if (end - start < 150n || start < 0n || source.commitment !== 'finalized' || source.complete !== true ||
      source.archiveHash.length !== 32 || !source.archiveHash.some(Boolean)) throw new Error('A complete finalized source archive and a full reward period are required.');
  for (const n of [start, end, input.supply, input.closingSupply, input.quoteBudget, input.baseBudget]) checkedAmount(n);
  const records = new Map<Address, Holding & { last: bigint }>();
  const checkOwner = async (holding: Pick<Holding, 'authority' | 'owner' | 'custody'>) => {
    if (holding.custody === 'wallet' && holding.authority !== holding.owner) throw new Error('Wallet ownership does not match token authority.');
    if (holding.custody === 'protected-profile') {
      const [profile] = await getProgramDerivedAddress({ programAddress: VAULT_PROGRAM, seeds: [utf8('cf-profile'), publicKey(holding.owner)] });
      if (profile !== holding.authority) throw new Error('Protected holdings are not attributed to the canonical owner.');
    }
    if (!['wallet', 'protected-profile', 'excluded'].includes(holding.custody)) throw new Error('Unrecognized custody attribution.');
  };
  for (const holding of input.holdings) {
    if (records.has(holding.account)) throw new Error('Duplicate token account in opening snapshot.');
    checkedAmount(holding.balance); await checkOwner(holding);
    records.set(holding.account, { ...holding, last: start });
  }
  if ([...records.values()].reduce((n, h) => n + h.balance, 0n) !== input.supply) throw new Error('Opening balances do not reconcile with the mint supply.');
  let previousSlot = start, previousIndex = -1;
  const seen = new Set<string>();
  const weights = new Map<Address, bigint>();
  let supply = input.supply;
  const checkpoint = (h: NonNullable<ReturnType<typeof records.get>>, slot: bigint) => {
    if (h.custody !== 'excluded' && h.owner !== creator && h.owner !== REWARD_PUBLISHER && h.owner !== market &&
        h.owner !== '11111111111111111111111111111111') weights.set(h.owner, (weights.get(h.owner) ?? 0n) + h.balance * (slot - h.last));
    h.last = slot;
  };
  for (const transfer of input.journal) {
    const key = `${transfer.signature}:${transfer.index}`;
    if (!transfer.signature || !Number.isSafeInteger(transfer.index) || transfer.index < 0 || seen.has(key) ||
        transfer.slot < start || transfer.slot >= end || transfer.slot < previousSlot ||
        (transfer.slot === previousSlot && transfer.index <= previousIndex)) throw new Error('Transfer journal has duplicate, out-of-period or unordered events.');
    seen.add(key); previousSlot = transfer.slot; previousIndex = transfer.index;
    if (transfer.kind === 'authority' || transfer.kind === 'burn') {
      const account = records.get(transfer.account);
      if (!account) throw new Error('Balance or ownership change refers to an unknown account.');
      checkpoint(account, transfer.slot);
      if (transfer.kind === 'authority') {
        await checkOwner(transfer);
        account.owner = transfer.owner; account.authority = transfer.authority; account.custody = transfer.custody;
      } else {
        checkedAmount(transfer.amount);
        if (transfer.amount === 0n || transfer.amount > account.balance) throw new Error('Burn exceeds the recorded token balance.');
        account.balance -= transfer.amount; supply -= transfer.amount;
      }
      continue;
    }
    if (transfer.kind !== 'transfer') throw new Error('Unsupported token event. The epoch cannot be published.');
    const from = records.get(transfer.source), to = records.get(transfer.destination);
    if (!from || !to || from === to) throw new Error('Transfer refers to an unknown or identical token account.');
    checkedAmount(transfer.amount);
    if (transfer.amount <= 0n || transfer.amount > from.balance) throw new Error('Transfer journal would overdraw a token balance.');
    checkpoint(from, transfer.slot); checkpoint(to, transfer.slot);
    from.balance -= transfer.amount; to.balance += transfer.amount; checkedAmount(to.balance);
  }
  const closingKeys = new Set<Address>();
  if (supply !== input.closingSupply || input.closing.length !== records.size) throw new Error('Closing supply or account inventory does not reconcile.');
  for (const closing of input.closing) {
    const h = records.get(closing.account);
    if (!h || closingKeys.has(closing.account) || h.balance !== closing.balance || h.authority !== closing.authority ||
        h.owner !== closing.owner || h.custody !== closing.custody) throw new Error('Closing balances or ownership do not reconcile with the journal.');
    closingKeys.add(closing.account); checkpoint(h, end);
  }
  const totalWeight = [...weights.values()].reduce((a, b) => a + b, 0n);
  if (!totalWeight) throw new Error('No eligible holding time in this period. Fees remain undistributed.');
  const leaves = await Promise.all([...weights].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(async ([owner, weight]) => {
    const quote = input.quoteBudget * weight / totalWeight, base = input.baseBudget * weight / totalWeight;
    return { owner, weight, quote, base, hash: await holderRewardLeaf(market, end, owner, quote, base), proof: [] as Uint8Array[] };
  }));
  const eligible = leaves.filter(l => l.quote > 0n || l.base > 0n);
  if (!eligible.length) throw new Error('Available fees are below one raw reward unit per eligible holder.');
  let level = eligible.map((l, index) => ({ hash: l.hash, indexes: [index] }));
  while (level.length > 1) {
    const next: typeof level = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i], right = level[i + 1] ?? left;
      for (const j of left.indexes) eligible[j].proof.push(right.hash);
      if (right !== left) for (const j of right.indexes) eligible[j].proof.push(left.hash);
      next.push({ hash: await rewardNode(left.hash, right.hash), indexes: right === left ? left.indexes : [...left.indexes, ...right.indexes] });
    }
    level = next;
  }
  const quote = eligible.reduce((n, l) => n + l.quote, 0n), base = eligible.reduce((n, l) => n + l.base, 0n);
  return { market, start, end, root: level[0].hash, sourceHash: Uint8Array.from(source.archiveHash), totalWeight,
    quote, base, dust: { quote: input.quoteBudget - quote, base: input.baseBudget - base }, leaves: eligible };
}
