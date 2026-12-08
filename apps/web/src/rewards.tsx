import { useEffect, useRef, useState } from 'react';
import { address } from '@solana/kit';
import { RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { claimCreatorRewards, claimHolderRewards } from '../../../packages/solana/native-rewards.ts';
import { useApp } from './state.tsx';
import { Address, Dialog, Empty, Notice, PageHeader, Tag } from './ui.tsx';
import { Skeleton } from './effects.tsx';
import { TokenMark } from './vault-move.tsx';
import { loadRewardConfiguration, loadRewardMarkets, rewardAmount, type HolderDistribution, type RewardConfiguration, type RewardMarket } from './rewards-data.ts';

type Review = { market: RewardMarket; distribution?: HolderDistribution };
export function Rewards({ creator = false }: { creator?: boolean }) {
  const { wallet, openWallet, nativeBusy, sendNativeInstructions, nativeReceipts, reconcileNativeReceipt } = useApp();
  const [configuration, setConfiguration] = useState<RewardConfiguration>();
  const [markets, setMarkets] = useState<RewardMarket[]>([]);
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0), [review, setReview] = useState<Review>();
  const [submitting, setSubmitting] = useState(false), [checking, setChecking] = useState('');
  const generation = useRef(0), submitLock = useRef(false);
  useEffect(() => {
    const abort = new AbortController(), current = ++generation.current;
    setLoading(true); setError(''); setMarkets([]); setReview(undefined); setConfiguration(undefined);
    (async () => {
      try {
        const config = await loadRewardConfiguration(abort.signal);
        const next = wallet ? await loadRewardMarkets(config, address(wallet.address), abort.signal) : [];
        if (abort.signal.aborted || current !== generation.current) return;
        setConfiguration(config); setMarkets(next);
      } catch (issue) {
        if (!abort.signal.aborted) setError(issue instanceof Error ? issue.message : 'Rewards could not load. Refresh to retry.');
      } finally { if (!abort.signal.aborted) setLoading(false); }
    })();
    return () => { abort.abort(); ++generation.current; };
  }, [wallet?.address, refresh]);
  const visible = creator ? markets.filter(m => m.rewards.creator === wallet?.address) : markets;
  const history = nativeReceipts.filter(r => r.owner === wallet?.address && r.label === (creator ? 'Creator rewards' : 'Holder rewards'));
  const refreshData = () => setRefresh(n => n + 1);
  async function claim() {
    if (!review || !configuration?.deployment || !wallet || submitting || nativeBusy || submitLock.current) return;
    submitLock.current = true; setSubmitting(true); setError('');
    const captured = generation.current;
    try {
      const { market, distribution } = review;
      if (market.accounts.owner !== wallet.address) throw new Error('Your wallet changed. Refresh and review the claim again.');
      const instruction = creator ? claimCreatorRewards(market.accounts, market.rewards.creatorPaid) :
        await claimHolderRewards(market.accounts, distribution!.endSlot, distribution!.quote, distribution!.base, distribution!.proof);
      const result = await sendNativeInstructions([instruction], configuration.deployment, creator ? 'Creator rewards' : 'Holder rewards');
      if (generation.current !== captured) return;
      setReview(undefined);
      if (result.status === 'confirmed' || result.status === 'finalized') refreshData();
      // Submitted/unknown receipts remain visible and block a replacement until reconciled.
    } catch (issue) {
      if (generation.current !== captured) return;
      const message = issue instanceof Error ? issue.message : 'Claim could not be submitted. Check the receipt before retrying.';
      setError(message); toast.error('Claim unavailable', { description: message });
    } finally { submitLock.current = false; setSubmitting(false); }
  }
  const rows = visible.map(market => {
    const pending = market.distributions.filter(d => d.proofAvailable && !d.claimed && (d.quote || d.base));
    const amount = creator ? market.rewards.creatorClaimable : pending.reduce((sum, d) => ({ quote: sum.quote + d.quote, base: sum.base + d.base }), { quote: 0n, base: 0n });
    const unverified = !creator && market.distributions.some(d => !d.proofAvailable && !d.claimed);
    return { market, amount, next: creator ? { market } : pending[0] && { market, distribution: pending[0] }, unverified };
  });
  const totals = new Map<string, bigint>();
  for (const { market, amount } of rows) {
    if (amount.quote) totals.set(market.config.quoteSymbol, (totals.get(market.config.quoteSymbol) ?? 0n) + amount.quote);
    if (amount.base) totals.set(market.config.symbol, (totals.get(market.config.symbol) ?? 0n) + amount.base);
  }
  const live = configuration?.enabled && wallet && !loading;
  const amountParts = (amount: { quote: bigint; base: bigint }, market: RewardMarket) =>
    [amount.quote ? `${rewardAmount(amount.quote)} ${market.config.quoteSymbol}` : '', amount.base ? `${rewardAmount(amount.base)} ${market.config.symbol}` : ''].filter(Boolean);
  return <div className="page-wrap rewards-page">
    <div className="rewards-column">
      <PageHeader title="Rewards" actions={<button type="button" className="button button-secondary" onClick={refreshData} disabled={loading || nativeBusy || submitting}><RefreshCw size={16} />{loading ? 'Refreshing…' : 'Refresh'}</button>} />
      <nav className="segmented reward-navigation" aria-label="Reward type"><a href="/rewards" aria-current={!creator ? 'page' : undefined} className={!creator ? 'active' : ''}>Holder</a><a href="/creator" aria-current={creator ? 'page' : undefined} className={creator ? 'active' : ''}>Creator</a></nav>
      {error && <Notice error>{error}</Notice>}
      {wallet && configuration?.enabled && !wallet.nativeLocalReady && <Notice>This wallet can't sign claims. Try another wallet.</Notice>}
      {loading ? <Skeleton page /> : !configuration?.enabled && !error ? <section className="panel reward-card"><Empty title="Rewards aren't live yet" /></section>
        : configuration?.enabled && !wallet ? <section className="panel reward-card"><Empty title="Connect your wallet to see rewards" /><button type="button" className="button button-primary" onClick={openWallet}>Connect wallet</button></section>
        : live && <section className="panel reward-card" aria-label={creator ? 'Creator rewards' : 'Holder rewards'}>
          <div className="reward-total"><span>Claimable</span>{totals.size ? [...totals].map(([symbol, value]) => <strong key={symbol}>{rewardAmount(value)} <small>{symbol}</small></strong>) : <strong>0</strong>}</div>
          {!rows.length ? <p className="reward-none">{creator ? 'No tokens created with this wallet.' : 'No rewards yet.'}</p> : <ul className="reward-rows">{rows.map(({ market, amount, next, unverified }) => {
            const parts = amountParts(amount, market);
            return <li key={market.accounts.market}>
              <a className="reward-project" href={'/markets/native-' + market.accounts.market}><TokenMark symbol={market.config.symbol} size={32} /><strong>{market.config.symbol}</strong></a>
              <span className="reward-amount">{parts.length ? parts.map(part => <span key={part}>{part}</span>) : <span className="muted">{unverified ? 'Unverified' : '0'}</span>}</span>
              {!market.activeProfile ? <a className="button button-secondary" href="/vault">Set up vault</a>
                : <button type="button" className="button button-primary" disabled={!next || !parts.length || nativeBusy || submitting} onClick={() => next && setReview(next)}>Claim</button>}
            </li>;
          })}</ul>}
        </section>}
      {history.length > 0 && <section className="panel reward-card"><h2>Recent claims</h2><ul className="reward-rows">{history.map(receipt => <li key={receipt.signature}>
        <Address value={receipt.signature} label="claim signature" /><Tag>{receipt.status.replaceAll('-', ' ')}</Tag>
        <button type="button" className="button button-secondary" disabled={!!checking || nativeBusy} onClick={async () => { setChecking(receipt.signature); try { const result = await reconcileNativeReceipt(receipt.signature); if (result.status === 'confirmed' || result.status === 'finalized') refreshData(); } catch (issue) { toast.error(issue instanceof Error ? issue.message : 'Status lookup failed. Retry this signature.'); } finally { setChecking(''); } }}>{checking === receipt.signature ? 'Checking…' : 'Check'}</button>
        {receipt.error && <Notice error>{receipt.error}</Notice>}
      </li>)}</ul></section>}
      <nav className="reward-links" aria-label="Learn more"><a className="text-link" href={creator ? '/docs?topic=creator-rewards' : '/docs?topic=holder-rewards'}>How {creator ? 'creator' : 'holder'} rewards work</a><a className="text-link" href="/vault">Your vault</a></nav>
    </div>
    {review && <Dialog title="Claim rewards" onClose={() => { if (!submitting && !nativeBusy) setReview(undefined); }}><dl className="quote-details"><div><dt>{review.market.config.quoteSymbol}</dt><dd>{rewardAmount(creator ? review.market.rewards.creatorClaimable.quote : review.distribution!.quote)}</dd></div><div><dt>{review.market.config.symbol}</dt><dd>{rewardAmount(creator ? review.market.rewards.creatorClaimable.base : review.distribution!.base)}</dd></div><div><dt>Goes to</dt><dd>Your vault</dd></div></dl>{error && <Notice error>{error}</Notice>}<button className="button button-primary" type="button" disabled={submitting || nativeBusy} onClick={claim}>{submitting || nativeBusy ? 'Waiting for wallet…' : 'Approve in wallet'}</button></Dialog>}
  </div>;
}
