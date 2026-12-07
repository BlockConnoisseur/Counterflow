import { useEffect, useRef, useState } from 'react';
import { verifyNativeDeployment } from '../../../packages/solana/native-client.ts';
import { networkLabel } from '../../../packages/solana/native-transaction.ts';
import { loadRewardConfiguration, type RewardConfiguration } from './rewards-data.ts';
import { Address, Dialog, Notice } from './ui.tsx';
import { AsciiLock } from './effects.tsx';
import { useApp } from './state.tsx';
import { LaunchReviewGate, launchPending, launchRetryAllowed, observeLaunch, prepareInterruptedLaunchRecovery, prepareLaunchReview, startAnotherLaunch, submitLaunchPlan, type LaunchDraft, type LaunchPlan } from './native-launch-service.ts';

const sol = (lamports: bigint) => { const fraction = (lamports % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, ''); return (lamports / 1_000_000_000n).toLocaleString('en-US') + (fraction ? '.' + fraction : ''); };
const issueText = (issue: unknown) => issue instanceof Error ? issue.message : 'Launch unavailable. Reconcile the saved mint and signature before trying again.';

export function NativeLaunch({ name, symbol }: { name: string; symbol: string }) {
  const { wallet, openWallet, nativeBusy, nativeReceipts, sendNativeInstructions, reconcileNativeReceipt } = useApp();
  const [configuration, setConfiguration] = useState<RewardConfiguration>(), [quoteMint, setQuoteMint] = useState(''), [uri, setUri] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [plan, setPlan] = useState<LaunchPlan>();
  const [recoveryAcknowledged, setRecoveryAcknowledged] = useState(false);
  const gate = useRef(new LaunchReviewGate()), pending = useRef(false);
  const draft: LaunchDraft = { owner: wallet?.address ?? '', name, symbol, quoteMint, uri };
  const contextKey = JSON.stringify([draft, configuration?.deployment]);
  const current = useRef({ contextKey, wallet, nativeReceipts }); current.current = { contextKey, wallet, nativeReceipts };
  useEffect(() => {
    const abort = new AbortController();
    loadRewardConfiguration(abort.signal).then(config => { if (!abort.signal.aborted) { setConfiguration(config); setQuoteMint(config.markets[0]?.quoteMint ?? ''); } })
      .catch(issue => { if (!abort.signal.aborted) setError(issueText(issue)); });
    return () => abort.abort();
  }, []);
  useEffect(() => { gate.current.invalidate(); setPlan(undefined); setRecoveryAcknowledged(false); setError(''); return () => gate.current.invalidate(); }, [contextKey, wallet]);
  function begin() {
    const request = gate.current.begin(), snapshot = current.current;
    const assertCurrent = () => { request.assertCurrent(); if (current.current.contextKey !== snapshot.contextKey || current.current.wallet !== snapshot.wallet) throw new Error('Launch inputs or wallet changed. Review the current details again.'); };
    return { ...request, assertCurrent };
  }
  async function review() {
    if (!wallet || !configuration?.deployment || pending.current || nativeBusy) return;
    const request = begin(), captured = structuredClone(draft), deployment = structuredClone(configuration.deployment), versions = [...wallet.supportedTransactionVersions];
    pending.current = true; setBusy(true); setError(''); setPlan(undefined); setRecoveryAcknowledged(false);
    try {
      const next = await prepareLaunchReview(captured, deployment, versions, localStorage, current.current.nativeReceipts, request.signal);
      request.assertCurrent(); setPlan(next);
    } catch (issue) { if (!request.signal.aborted && current.current.contextKey === contextKey && current.current.wallet === wallet) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function submit() {
    if (!plan || !wallet || pending.current || nativeBusy || plan.attempt.draft.owner !== wallet.address) return;
    const request = begin(), reviewed = plan, versions = [...wallet.supportedTransactionVersions];
    pending.current = true; setBusy(true); setError('');
    try {
      request.assertCurrent();
      const receipt = await submitLaunchPlan(reviewed, versions, localStorage, async (...args) => { request.assertCurrent(); return sendNativeInstructions(...args); }, request.signal,
        reviewed.manualRecovery ? { acknowledged: recoveryAcknowledged, getReceipts: () => current.current.nativeReceipts } : undefined);
      request.assertCurrent();
      const attempt = { ...reviewed.attempt, submitted: true, signature: receipt.signature };
      const next: LaunchPlan = { ...reviewed, attempt, receipt, cost: undefined, recoveryRequired: false, manualRecovery: false };
      setRecoveryAcknowledged(false);
      setPlan(next);
      const rpc = await verifyNativeDeployment(attempt.configuration, request.signal), observation = await observeLaunch(attempt, next, rpc, request.signal, receipt);
      request.assertCurrent(); setPlan({ ...next, ...observation });
    } catch (issue) { if (!request.signal.aborted && current.current.contextKey === contextKey && current.current.wallet === wallet) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function reconcile() {
    if (!plan || !wallet || pending.current || nativeBusy) return;
    const request = begin(), reviewed = plan;
    pending.current = true; setBusy(true); setError(''); setRecoveryAcknowledged(false);
    try {
      const receipt = reviewed.receipt ? await reconcileNativeReceipt(reviewed.receipt.signature) : undefined;
      request.assertCurrent();
      const attempt = receipt ? { ...reviewed.attempt, submitted: true, signature: receipt.signature } : reviewed.attempt;
      const receipts = receipt ? [receipt, ...current.current.nativeReceipts.filter(item => item.signature !== receipt.signature)] : current.current.nativeReceipts;
      const next = await prepareLaunchReview(attempt.draft, attempt.configuration, wallet.supportedTransactionVersions, localStorage, receipts, request.signal);
      request.assertCurrent(); setPlan(next);
    } catch (issue) { if (!request.signal.aborted && current.current.contextKey === contextKey && current.current.wallet === wallet) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function recoverInterrupted() {
    if (!plan || !wallet || pending.current || nativeBusy) return;
    const request = begin(), reviewed = plan;
    pending.current = true; setBusy(true); setError(''); setRecoveryAcknowledged(false);
    try {
      const next = await prepareInterruptedLaunchRecovery(reviewed, wallet.supportedTransactionVersions, localStorage, () => current.current.nativeReceipts, request.signal);
      request.assertCurrent(); setPlan(next);
    } catch (issue) { if (!request.signal.aborted && current.current.contextKey === contextKey && current.current.wallet === wallet) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function another() {
    if (!plan || pending.current || nativeBusy) return;
    const request = begin(); pending.current = true; setBusy(true); setError('');
    try { await startAnotherLaunch(plan, localStorage, request.signal); request.assertCurrent(); setPlan(undefined); }
    catch (issue) { if (!request.signal.aborted) setError(issueText(issue)); }
    finally { pending.current = false; setBusy(false); }
  }
  const disabled = !configuration?.enabled || !configuration.deployment, finalized = plan?.observation === 'finalized';
  const retry = launchRetryAllowed(plan?.receipt), recovering = plan?.recoveryRequired && plan.manualRecovery === true;
  const canSubmit = !!plan?.cost && plan.observation === 'absent' && ((!plan.recoveryRequired && (!plan.attempt.submitted || retry)) || recovering);
  return <section className="panel form-panel native-launch-panel"><div className="region-head"><div><h2>Create the token</h2><p>One approval creates the fixed-supply token and its native market.</p></div></div>
    {disabled ? <Notice>Creation needs a verified deployment. Your configuration can still be saved above.</Notice> : <>
      <label className="field">Quote mint<input spellCheck={false} value={quoteMint} disabled={busy || nativeBusy} onChange={event => setQuoteMint(event.target.value.trim())} /></label>
      <label className="field">Existing metadata URI<input type="url" placeholder="https://… or ipfs://…" value={uri} disabled={busy || nativeBusy} onChange={event => setUri(event.target.value)} /></label>
      <p className="small muted">The template fixes supply at 1 billion, uses six decimals and an immutable Counterflow hook. The URI becomes immutable. Artwork above is a preview; this action does not upload or publish a metadata document.</p>
      {!wallet ? <button type="button" className="button button-primary" onClick={openWallet}>Connect wallet</button> : <button type="button" className="button button-primary" disabled={busy || nativeBusy || !wallet.nativeLocalReady} onClick={review}>{busy ? 'Checking local launch…' : 'Review or recover native launch'}</button>}
    </>}
    {error && <Notice error>{error}</Notice>}
    {plan && <Dialog title={finalized ? 'Finalized native market' : plan.receipt || plan.recoveryRequired ? 'Saved launch attempt' : 'Review native launch'} onClose={() => { if (!busy && !nativeBusy) { gate.current.invalidate(); setPlan(undefined); } }}>
      {finalized && <AsciiLock animate />}<h3>{plan.attempt.draft.name} · {plan.attempt.draft.symbol}</h3>
      <p>{finalized ? 'The matching market and immutable mint were read at finalized commitment on the configured network.' : 'This review uses the saved launch identity shown below. Its immutable details and creator are bound to this attempt.'}</p>
      {(plan.attempt.draft.name !== name.trim() || plan.attempt.draft.symbol !== symbol || plan.attempt.draft.uri !== uri || plan.attempt.draft.quoteMint !== quoteMint) && <Notice>The saved attempt has different details from the current form. Reconcile it before starting another token.</Notice>}
      <dl className="quote-details"><div><dt>Creator</dt><dd><Address value={plan.attempt.draft.owner} label="launch creator" /></dd></div><div><dt>Mint</dt><dd><Address value={plan.accounts.baseMint} label="launch mint" /></dd></div><div><dt>Market</dt><dd><Address value={plan.accounts.market} label="launch market" /></dd></div><div><dt>Quote mint</dt><dd><Address value={plan.accounts.quoteMint} label="quote mint" /></dd></div><div><dt>Network</dt><dd>{configuration?.deployment ? networkLabel(configuration.deployment.genesis) : 'Not configured'}</dd></div><div><dt>Market observation</dt><dd>{plan.observation === 'absent' ? 'Not observed' : plan.observation + ' · slot ' + plan.observedSlot}</dd></div></dl>
      <p className="small muted" style={{ overflowWrap: 'anywhere' }}>Immutable metadata URI: {plan.attempt.draft.uri}</p>
      {plan.cost && <><dl className="quote-details"><div><dt>Estimated network fee</dt><dd>{sol(plan.cost.networkFee)} SOL</dd></div><div><dt>Account rent funding</dt><dd>{sol(plan.cost.rent)} SOL</dd></div><div><dt>Total estimated debit</dt><dd>{sol(plan.cost.total)} SOL</dd></div><div><dt>Local wallet balance</dt><dd>{sol(plan.cost.balance)} SOL</dd></div></dl><details><summary>Account rent breakdown</summary><dl className="quote-details">{plan.cost.accounts.map(account => <div key={account.label}><dt>{account.label} · {account.bytes} bytes</dt><dd>{sol(account.topUp)} SOL</dd></div>)}</dl></details><p className="small muted">Validator estimate at confirmed slot {String(plan.cost.slot)}. Rent is account funding, not a trading fee. Costs and balance are rechecked before wallet approval; the final transaction fee may vary. No initial quote reserve is funded.</p>{plan.cost.balance < plan.cost.total && <Notice error>The wallet needs more local SOL before creation can proceed.</Notice>}</>}
      {plan.recoveryRequired && <Notice>A saved approval was interrupted and no receipt is linked. Its earlier outcome is unknown. Inspect wallet activity first. Recovery can only retry this exact nonce, creator, metadata and mint on the original pinned deployment. If the first transaction lands, the duplicate launch will fail and may still charge another network fee.</Notice>}
      {plan.recoveryRequired && plan.attempt.signature && <Notice>A signature was recorded for this attempt. Reconcile that transaction before retrying: <Address value={plan.attempt.signature} label="saved launch signature" />.</Notice>}
      {recovering && <button className="toggle-control" type="button" role="checkbox" aria-checked={recoveryAcknowledged} disabled={busy || nativeBusy} onClick={() => setRecoveryAcknowledged(value => !value)}><span className="toggle-track" aria-hidden="true" /><span>I understand the prior outcome is unknown and retrying this same mint may cost another network fee.</span></button>}
      {plan.observation === 'confirmed' && <Notice>The market is confirmed but remains nonfinal. Check again before starting another token.</Notice>}
      {finalized && launchPending(plan.receipt) && <Notice>The market is finalized. Refresh the saved signature before starting another token.</Notice>}
      {plan.receipt && <><Notice>{plan.receipt.status.replaceAll('-', ' ')}{plan.receipt.error ? ' · ' + plan.receipt.error : ''}</Notice><Address value={plan.receipt.signature} label="launch transaction signature" />{plan.receipt.persistenceWarning && <Notice error>{plan.receipt.persistenceWarning}</Notice>}</>}
      {error && <Notice error>{error}</Notice>}
      <div className="button-row"><button type="button" className="button button-secondary" disabled={busy || nativeBusy} onClick={reconcile}>{busy ? 'Checking…' : 'Refresh receipt and market'}</button>
        {plan.recoveryRequired && !plan.attempt.signature && !plan.manualRecovery && <button type="button" className="button button-secondary" disabled={busy || nativeBusy || !wallet?.nativeLocalReady} onClick={recoverInterrupted}>Review recovery for this mint</button>}
        {finalized && <><a className="button button-primary" href={'/markets/native-' + plan.accounts.market}>Open market</a><button type="button" className="button button-secondary" disabled={busy || nativeBusy || launchPending(plan.receipt)} onClick={another}>Start another token</button></>}
        {canSubmit && <button type="button" className="button button-primary" disabled={busy || nativeBusy || !wallet?.nativeLocalReady || plan.cost!.balance < plan.cost!.total || (recovering && !recoveryAcknowledged)} onClick={submit}>{busy ? 'Awaiting wallet and validator…' : recovering ? 'Approve same-mint recovery' : retry ? 'Approve retry for this mint' : 'Approve native creation'}</button>}
      </div>
    </Dialog>}
  </section>;
}
