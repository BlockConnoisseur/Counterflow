import { useEffect, useRef, useState } from 'react';
import { address } from '@solana/kit';
import { ArrowDownToLine, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { claimCreatorRewards, claimHolderRewards } from '../../../packages/solana/native-rewards.ts';
import { useApp } from './state.tsx';
import { Address, Dialog, Empty, Notice, PageHeader, Tag } from './ui.tsx';
import { Skeleton } from './effects.tsx';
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
  return <div className="page-wrap rewards-page">
    <PageHeader title={creator ? 'Creator rewards' : 'Holder rewards'} description={creator ? 'Your share of fees collected by the tokens you create.' : 'Your share of native trading fees, based on how long you hold.'}
      actions={<button type="button" className="button button-secondary" onClick={refreshData} disabled={loading || nativeBusy || submitting}><RefreshCw size={16} />{loading ? 'Refreshing…' : 'Refresh'}</button>} />
    <nav className="segmented reward-navigation" aria-label="Reward pages"><a href="/rewards" aria-current={!creator ? 'page' : undefined} className={!creator ? 'active' : ''}>Holder rewards</a><a href="/creator" aria-current={creator ? 'page' : undefined} className={creator ? 'active' : ''}>Creator rewards</a></nav>
    {error && <Notice error>{error}</Notice>}    {wallet && configuration?.enabled && !wallet.nativeLocalReady && <Notice>This wallet account does not expose the local transaction-signing capabilities required for claims. Choose a compatible Solana account in the wallet menu.</Notice>}
    {loading ? <Skeleton page /> : <>
      {!configuration?.enabled && !error && <section className="panel form-panel"><div className="section-heading"><h2>Claims await a verified deployment</h2><Tag>Local implementation</Tag></div><p className="muted">Native claim settlement is implemented locally. This preview has no configured live reward markets or distributions, so there are no verified balances to claim.</p><div className="button-row">{!wallet && <button type="button" className="button button-primary" onClick={openWallet}>Connect wallet</button>}<a href="/docs" className="button button-secondary">How rewards work</a></div></section>}
      {configuration?.enabled && !wallet && <section className="panel form-panel"><Empty title="Connect to see your rewards">Your connected wallet identifies your creator markets, eligible distributions and previous claims.</Empty><button type="button" className="button button-primary" onClick={openWallet}>Connect wallet</button></section>}
      {configuration?.enabled && wallet && !visible.length && !error && <section className="panel"><Empty title={creator ? 'No creator markets for this wallet' : 'No published reward markets'}>{creator ? 'Tokens whose mint-authority signature matches this wallet will appear here.' : 'Verified native market distributions will appear here after publication.'}</Empty></section>}
      {visible.map(market => <section className="panel form-panel reward-market" key={market.accounts.market}>
        <div className="section-heading"><div><h2>{market.config.symbol}</h2><Address value={market.accounts.baseMint} label="token mint" /></div><Tag>Confirmed · slot {market.slot.toLocaleString()}</Tag></div>
        <div className="reward-market-links"><a className="text-link" href="/creator">Creator</a><Address value={market.rewards.creator} label="creator wallet" /><a className="text-link" href="/markets/counterflow">Market status</a></div>
        {!market.activeProfile && <Notice>An active protected profile is required. Rewards are delivered into that profile; spending from it requires independent authorization. <a href="/vault">View your vault</a>.</Notice>}
        {creator ? <><dl className="quote-details"><div><dt>Earned</dt><dd>{rewardAmount(market.rewards.allocation.quote.creator)} {market.config.quoteSymbol} + {rewardAmount(market.rewards.allocation.base.creator)} {market.config.symbol}</dd></div><div><dt>Previously claimed</dt><dd>{rewardAmount(market.rewards.creatorPaid.quote)} {market.config.quoteSymbol} + {rewardAmount(market.rewards.creatorPaid.base)} {market.config.symbol}</dd></div><div><dt>Claimable</dt><dd>{rewardAmount(market.rewards.creatorClaimable.quote)} {market.config.quoteSymbol} + {rewardAmount(market.rewards.creatorClaimable.base)} {market.config.symbol}</dd></div></dl>
          <button type="button" className="button button-primary" disabled={!market.activeProfile || nativeBusy || submitting || (!market.rewards.creatorClaimable.quote && !market.rewards.creatorClaimable.base)} onClick={() => setReview({ market })}><ArrowDownToLine size={16} />Review claim</button></> :
          <>{!market.distributions.length ? <Empty title="No completed distributions">Holder fees remain reserved for eligible distributions. A balance alone does not establish a claim.</Empty> : market.distributions.map(distribution => <div className="reward-distribution" key={String(distribution.endSlot)}>
            <div><h3>Slots {distribution.startSlot.toLocaleString()}–{distribution.endSlot.toLocaleString()}</h3><p className="muted">{distribution.claimed ? 'Claimed' : !distribution.proofAvailable ? 'Proof unavailable · eligibility unverified' : distribution.quote || distribution.base ? 'Available to claim' : 'No claimable amount in this proof'}</p></div>
            <p className="mono">{distribution.proofAvailable || distribution.claimed ? `${rewardAmount(distribution.quote)} ${market.config.quoteSymbol} + ${rewardAmount(distribution.base)} ${market.config.symbol}` : 'Amount unverified'}</p>
            <details><summary>Distribution evidence</summary><p className="muted">Published total: {rewardAmount(distribution.publishedQuote)} {market.config.quoteSymbol} + {rewardAmount(distribution.publishedBase)} {market.config.symbol}. Eligibility is calculated from finalized holding-time records by the distribution publisher.</p><Address value={distribution.sourceHash} label="source archive digest" /></details>
            <button type="button" className="button button-primary" disabled={!market.activeProfile || !distribution.proofAvailable || distribution.claimed || (!distribution.quote && !distribution.base) || nativeBusy || submitting} onClick={() => setReview({ market, distribution })}>{distribution.claimed ? 'Already claimed' : 'Review claim'}</button>
          </div>)}</>}
      </section>)}
    </>}
    <div className="settings-grid reward-explanation"><section className="panel form-panel"><h2><ShieldCheck size={19} />{creator ? 'Tied to your token' : 'Holding time matters'}</h2><p className="muted">{creator ? 'Creator rewards belong to the issuer recorded at market creation. Each claim uses separate paid counters and cannot draw from trading reserves.' : 'Eligible wallet and protected-vault balances are combined over each reward period. Transfers change holding time at their actual slot. Creator, liquidity, protocol and unverified escrow balances are excluded.'}</p><p className="muted">Rewards come from collected fees on Counterflow’s native markets. External pool trades do not fund these distributions.</p></section><section className="panel form-panel"><h2>Claim into protected custody</h2><p className="muted">Review the exact assets and destination before signing. A completed claim deposits into your protected profile. Network and account-creation fees are separate.</p><p className="muted">Holder claims verify an immutable distribution proof. The publisher remains responsible for the completeness and fairness of its holding records.</p><a className="text-link" href={creator ? '/rewards' : '/creator'}>{creator ? 'View holder rewards' : 'View creator rewards'}</a></section></div>
    <section className="panel form-panel"><h2>Claim history</h2>{!history.length ? <Empty title="No claim receipts yet">Your submitted signatures and confirmed outcomes will appear here. Browser history is limited to this device.</Empty> : <div className="reward-history">{history.map(receipt => <div className="reward-distribution" key={receipt.signature}><div className="section-heading"><Address value={receipt.signature} label="claim signature" /><Tag>{receipt.status.replaceAll('-', ' ')}</Tag></div>{receipt.error && <Notice error>{receipt.error}</Notice>}<button type="button" className="button button-secondary" disabled={!!checking || nativeBusy} onClick={async () => { setChecking(receipt.signature); try { const result = await reconcileNativeReceipt(receipt.signature); if (result.status === 'confirmed' || result.status === 'finalized') refreshData(); } catch (issue) { toast.error(issue instanceof Error ? issue.message : 'Status lookup failed. Retry this signature.'); } finally { setChecking(''); } }}>{checking === receipt.signature ? 'Checking…' : 'Check confirmation'}</button></div>)}</div>}</section>
    {review && <Dialog title="Review reward claim" onClose={() => { if (!submitting && !nativeBusy) setReview(undefined); }}><p>Deposit into your protected profile:</p><Address value={review.market.accounts.profile} label="protected profile" /><dl className="quote-details"><div><dt>{review.market.config.quoteSymbol}</dt><dd>{rewardAmount(creator ? review.market.rewards.creatorClaimable.quote : review.distribution!.quote)}</dd></div><div><dt>{review.market.config.symbol}</dt><dd>{rewardAmount(creator ? review.market.rewards.creatorClaimable.base : review.distribution!.base)}</dd></div></dl><Notice>Local validator only. A wallet approval is not confirmation. Check the resulting signature before submitting another claim.</Notice>{error && <Notice error>{error}</Notice>}<button className="button button-primary" type="button" disabled={submitting || nativeBusy} onClick={claim}>{submitting || nativeBusy ? 'Awaiting wallet and validator…' : 'Approve claim in wallet'}</button></Dialog>}
  </div>;
}
