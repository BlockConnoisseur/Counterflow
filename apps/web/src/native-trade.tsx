import { useEffect, useRef, useState } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { formatAmount, parseAmount } from '../../../packages/protocol/curve.ts';
import { useApp } from './state.tsx';
import { Address, Dialog, Empty, Notice, Tag } from './ui.tsx';
import { Select, Skeleton } from './effects.tsx';
import { loadRewardConfiguration, type RewardConfiguration } from './rewards-data.ts';
import { executeNativeTrade, graduateNativeMarket, readNativeTradingState, reviewNativeTrade, type NativeTradeReview, type NativeTradingState } from './native-security.ts';
import { CredentialPanel, useNativeCredential } from './native-vault.tsx';
import { TICKET_SIDE_EVENT } from './terminal-frame.tsx';

export function NativeTrade({ baseMint, quoteMint, symbol, quoteSymbol }: { baseMint: string; quoteMint: string; symbol: string; quoteSymbol: string }) {
  const app = useApp(), wallet = app.wallet;
  const [configuration, setConfiguration] = useState<RewardConfiguration>(), [state, setState] = useState<NativeTradingState>();
  const [side, setSide] = useState<'buy' | 'sell'>('buy'), [amount, setAmount] = useState(''), [slippage, setSlippage] = useState('50');
  const [review, setReview] = useState<NativeTradeReview>(), [error, setError] = useState('');
  useEffect(() => { const on = (event: Event) => { const next = (event as CustomEvent).detail; if (next === 'buy' || next === 'sell') { setSide(next); setReview(undefined); } }; window.addEventListener(TICKET_SIDE_EVENT, on); return () => window.removeEventListener(TICKET_SIDE_EVENT, on); }, []);
  const [graduation, setGraduation] = useState<NativeTradingState>();
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [refresh, setRefresh] = useState(0);
  const generation = useRef(0), pending = useRef(false);
  const session = useNativeCredential(state?.binding.owner === wallet?.address ? state?.binding : undefined, wallet);
  const config = configuration?.deployment, canProtect = !!(wallet?.protectedNativeReady && config?.transactionVersions?.includes(1) && config.v1RuntimeEvidence);
  const displayMarket = configuration?.markets.find(m => m.baseMint === baseMint && m.quoteMint === quoteMint);
  const baseLabel = displayMarket?.symbol ?? symbol, quoteLabel = displayMarket?.quoteSymbol ?? quoteSymbol;
  const issueText = (issue: unknown) => issue instanceof Error ? issue.message : 'Native quote unavailable. Refresh the market before trying again.';
  useEffect(() => {
    const abort = new AbortController(), current = ++generation.current;
    setLoading(true); setError(''); setReview(undefined); setGraduation(undefined); setState(undefined);
    (async () => {
      try {
        const next = await loadRewardConfiguration(abort.signal);
        if (abort.signal.aborted || current !== generation.current) return;
        setConfiguration(next);
        if (!next.enabled || !next.deployment || !wallet) return;
        if (!next.markets.some(m => m.baseMint === baseMint && m.quoteMint === quoteMint)) throw new Error('This native market is not included in the reviewed deployment configuration.');
        const read = await readNativeTradingState(next.deployment, wallet.address, baseMint, quoteMint, abort.signal);
        if (!abort.signal.aborted && current === generation.current) setState(read);
      } catch (issue) { if (!abort.signal.aborted) setError(issueText(issue)); }
      finally { if (!abort.signal.aborted) setLoading(false); }
    })();
    return () => { abort.abort(); ++generation.current; };
  }, [wallet, baseMint, quoteMint, refresh]);
  const refreshData = () => setRefresh(value => value + 1);
  async function prepareReview() {
    if (!wallet || !config || pending.current || busy || app.nativeBusy) return;
    pending.current = true; setBusy(true); setError(''); const current = generation.current;
    try {
      const read = await readNativeTradingState(config, wallet.address, baseMint, quoteMint);
      const next = reviewNativeTrade(read, side, parseAmount(amount), Number(slippage));
      if (current === generation.current) { setState(read); setReview(next); }
    } catch (issue) { if (current === generation.current) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function submit() {
    if (!review || !config || pending.current || busy || app.nativeBusy) return;
    pending.current = true; setBusy(true); setError(''); const current = generation.current;
    try {
      await executeNativeTrade(config, review, app.sendNativeInstructions);
      if (current === generation.current) { setReview(undefined); refreshData(); }
    } catch (issue) { if (current === generation.current) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function graduate() {
    if (!graduation || !config || pending.current || busy || app.nativeBusy) return;
    pending.current = true; setBusy(true); setError(''); const current = generation.current;
    try { await graduateNativeMarket(config, graduation, app.sendNativeInstructions); if (current === generation.current) { setGraduation(undefined); refreshData(); } }
    catch (issue) { if (current === generation.current) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <aside id="trade-ticket" className="panel trade-ticket"><div className="region-head"><div><h2>Trade</h2><p className="small muted">{baseLabel} / {quoteLabel}</p></div><button className="icon-button" type="button" aria-label="Refresh native quote and balances" disabled={loading || busy || app.nativeBusy} onClick={refreshData}><RefreshCw size={16} /></button></div>
    {(error || session.error) && <Notice error>{error || session.error}</Notice>}
    {loading ? <Skeleton rows={3} /> : !configuration?.enabled ? <><Empty title="Trading isn’t live yet">We won’t show a made-up price or balance. Trading opens once the market contracts are deployed.</Empty><a className="text-link" href="/protocol">Check deployment status</a></> : !wallet ? <><Empty title="Connect a wallet to trade">Your wallet signs each trade. Protected balances also need your second key.</Empty><button className="button button-primary" type="button" onClick={app.openWallet}>Connect wallet</button></> : state ? <>
      {!canProtect && <Notice>Protected trading requires both wallet v1 signing support and recorded local runtime evidence. This connection cannot submit protected transactions yet.</Notice>}
      <div><div className="region-head"><Tag>{state.state.phase === 'ready' ? 'Awaiting graduation' : state.state.phase === 'amm' ? 'Native AMM' : 'Bonding curve'}</Tag><Address value={state.accounts.market} label="native market" /></div><p className="small muted">Confirmed account reads · slots {String(state.marketSlot)}–{String(state.slot)} · not finalized</p><dl className="quote-details"><div><dt>Protected {baseLabel}</dt><dd>{state.balances.protectedBase === null ? 'Account missing' : formatAmount(state.balances.protectedBase)}</dd></div><div><dt>Protected {quoteLabel}</dt><dd>{state.balances.protectedQuote === null ? 'Account missing' : formatAmount(state.balances.protectedQuote)}</dd></div><div><dt>Trading fee</dt><dd>1.5%</dd></div></dl>
        {state.state.phase === 'ready' && <><Notice>The curve reached its graduation threshold. Review the native AMM transition before another trade.</Notice><button className="button button-primary" type="button" disabled={!wallet.nativeLocalReady || busy || app.nativeBusy} onClick={() => setGraduation(state)}>Review graduation</button></>}
        {!state.profile?.active && <Notice>Activate your protected profile and fund its token accounts before trading. <a href="/vault">Open the vault</a>.</Notice>}
        <div className="segmented side-toggle" data-side={side} aria-label="Native trade side"><button type="button" className={side === 'buy' ? 'active' : ''} aria-pressed={side === 'buy'} onClick={() => { setSide('buy'); setReview(undefined); }}>Buy</button><button type="button" className={side === 'sell' ? 'active' : ''} aria-pressed={side === 'sell'} onClick={() => { setSide('sell'); setReview(undefined); }}>Sell</button></div>
        <label className="field"><span>Spend up to ({side === 'buy' ? quoteLabel : baseLabel})</span><input inputMode="decimal" placeholder="0.00" value={amount} onChange={event => { setAmount(event.target.value); setReview(undefined); }} /></label><div className="field"><span>Slippage limit</span><Select label="Native slippage limit" value={slippage} onChange={value => { setSlippage(value); setReview(undefined); }} options={[{ value: '10', label: '0.1%' }, { value: '50', label: '0.5%' }, { value: '100', label: '1%' }]} /></div>
        <button aria-busy={!!busy} className="button button-primary ticket-submit" data-side={side} type="button" disabled={!canProtect || !state.profile?.active || !session.snapshot.unlocked || state.state.phase === 'ready' || busy || app.nativeBusy} onClick={prepareReview}><ShieldCheck size={16} />{busy ? 'Reading fresh quote…' : 'Review protected ' + side}</button><p className="muted">Fresh on-chain balances and curve state produce the quote. The independent proof binds the wallet, deployment, assets, nonce, expiry, minimum output and fee limit.</p><a className="text-link" href="/vault">Deposit or withdraw</a>
      </div><details open={!session.snapshot.unlocked}><summary>Independent credential · {session.snapshot.unlocked ? 'unlocked' : 'locked'}</summary><CredentialPanel compact binding={state.binding} profile={state.profile} disabled={busy || app.nativeBusy || !canProtect} /></details>
    </> : null}
    {graduation && <Dialog title="Review native graduation" onClose={() => { if (!busy && !app.nativeBusy) setGraduation(undefined); }}><p>Transition this completed bonding curve into its native AMM. The program verifies reserves, retains the transfer hook and seeds liquidity under its fixed graduation policy. No liquidity withdrawal rights are created by this action.</p><Address value={graduation.accounts.market} label="graduating market" /><dl className="quote-details"><div><dt>Collected curve reserve</dt><dd>{formatAmount(graduation.state.reserve)} {quoteLabel}</dd></div><div><dt>Tokens sold on curve</dt><dd>{formatAmount(graduation.state.sold)} {baseLabel}</dd></div></dl><Notice>Local validator only. Anyone may submit the transition, paying its network fee. An independent spending proof is not required.</Notice>{error && <Notice error>{error}</Notice>}<button className="button button-primary" type="button" disabled={busy || app.nativeBusy} onClick={graduate}>{busy || app.nativeBusy ? 'Awaiting wallet and validator…' : 'Approve graduation in wallet'}</button></Dialog>}
    {review && <Dialog title={'Review protected ' + review.side} onClose={() => { if (!busy && !app.nativeBusy) setReview(undefined); }}><p>Authorize native {review.state.state.phase === 'amm' ? 'AMM' : 'curve'} execution with your independent credential, then approve the exact transaction in your wallet.</p><dl className="quote-details"><div><dt>Maximum input</dt><dd>{formatAmount(review.amount)} {review.side === 'buy' ? quoteLabel : baseLabel}</dd></div><div><dt>Quoted input</dt><dd>{formatAmount(review.quote.input)} {review.side === 'buy' ? quoteLabel : baseLabel}</dd></div><div><dt>Expected output</dt><dd>{formatAmount(review.quote.output)} {review.side === 'buy' ? baseLabel : quoteLabel}</dd></div><div><dt>Minimum output</dt><dd>{formatAmount(review.minimum)} {review.side === 'buy' ? baseLabel : quoteLabel}</dd></div><div><dt>Maximum trading fee</dt><dd>{formatAmount(review.quote.fee)} {review.side === 'sell' && review.state.state.phase === 'amm' ? baseLabel : quoteLabel}</dd></div><div><dt>Slippage limit</dt><dd>{review.slippageBps / 100}%</dd></div></dl><p className="small muted">Destination protected token account</p><Address value={review.side === 'buy' ? review.state.accounts.baseUser : review.state.accounts.quoteUser} label="trade destination" /><p className="small muted">The quote is valid for review for 60 seconds. Execution receives a short slot expiry after refreshing account state. Network fees are separate. A confirmed receipt remains nonfinal until finalized.</p><Notice>Local validator only. Unknown submission outcomes must be reconciled before another trade.</Notice>{error && <Notice error>{error}</Notice>}<button className="button button-primary" type="button" disabled={busy || app.nativeBusy || !session.snapshot.unlocked} onClick={submit}>{busy || app.nativeBusy ? 'Awaiting wallet and validator…' : 'Authorize protected trade'}</button></Dialog>}
  </aside>;
}
