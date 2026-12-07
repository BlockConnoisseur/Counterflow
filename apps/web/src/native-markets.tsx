import { useMemo, useState } from 'react';
import { Coins } from 'lucide-react';
import { address } from '@solana/kit';
import { displaySpotPrice, type CurveState } from '../../../packages/protocol/curve.ts';
import { displayPrice, type Candle } from './data.ts';
import { useApp } from './state.tsx';
import { Address, Empty, Notice } from './ui.tsx';
import { Skeleton } from './effects.tsx';
import { PriceChart } from './markets.tsx';
import { NativeTrade } from './native-trade.tsx';
import { indexedAmount, useNativeData, type IndexedCandle, type IndexedHolding, type IndexedMarket, type IndexedTrade, type PendingUpgrade } from './native-data.ts';
import { NativeSource as Source, nativeMarketStages as stages, nativeTokenSymbol as tokenSymbol, nativeQuoteSymbol as quoteSymbol } from './native-source.tsx';

function MarketActivity({ market }: { market: string }) {
  const { wallet } = useApp();
  const [side, setSide] = useState('All'), [mine, setMine] = useState(false);
  const activity = useNativeData<IndexedTrade[]>('/markets/' + market + '/trades?limit=100');
  const rows = (Array.isArray(activity.data?.data) ? activity.data.data : []).filter(row => (side === 'All' || row.side === side.toLowerCase()) && (!mine || row.owner === wallet?.address));
  return <><div className="activity-filters"><div className="tabs" aria-label="Trade side">{['All', 'Buy', 'Sell'].map(value => <button type="button" key={value} aria-pressed={side === value} onClick={() => setSide(value)}>{value}</button>)}</div><button type="button" disabled={!wallet} aria-pressed={mine} onClick={() => setMine(!mine)}>My trades</button></div><Source {...activity} />{activity.loading ? <Skeleton rows={4} /> : rows.length ? <div className="table-frame"><table><caption className="sr-only">Finalized native trades</caption><thead><tr><th>Time (UTC)</th><th>Side</th><th>Tokens</th><th>Quote</th><th>Wallet</th><th>Transaction</th></tr></thead><tbody>{rows.map(row => <tr key={row.id}><td className="mono">{row.timestamp ? row.timestamp.slice(11, 19) : '—'}</td><td className={row.side === 'buy' ? 'positive' : ''}>{row.side}</td><td className="mono">{indexedAmount(row.baseAmount)}</td><td className="mono">{indexedAmount(row.quoteAmount)}</td><td><Address value={row.owner} /></td><td><Address value={row.signature} label="transaction" /></td></tr>)}</tbody></table></div> : <Empty title="No finalized trades yet">Actual buys and sells appear after the local validator finalizes them.</Empty>}</>;
}
function MarketHolders({ market }: { market: string }) {
  const holders = useNativeData<IndexedHolding[]>('/markets/' + market + '/holders?limit=100');
  const rows = Array.isArray(holders.data?.data) ? holders.data.data : [];
  return <><Source {...holders} />{holders.loading ? <Skeleton rows={3} /> : rows.length ? <div className="table-frame"><table><thead><tr><th>Holder</th><th>Balance</th><th>Custody</th><th>Rewards</th></tr></thead><tbody>{rows.map(row => <tr key={row.owner + row.custody}><td><Address value={row.owner} /></td><td className="mono">{indexedAmount(row.balance, row.decimals)}</td><td>{row.custody}</td><td>{row.eligible ? 'Eligible balance' : row.eligibilityReason}</td></tr>)}</tbody></table></div> : <Empty title="No indexed holders">Reconciled token holdings appear here as the archive is processed.</Empty>}</>;
}
export function NativeTerminal({ id }: { id: string }) {
  const feed = useNativeData<IndexedMarket>('/markets/' + id);
  const [range, setRange] = useState('1h'), [tab, setTab] = useState('Activity');
  const interval = ({ '1s': 1, '5s': 5, '15s': 15, '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400 } as Record<string, number>)[range];
  const candles = useNativeData<IndexedCandle[]>('/markets/' + id + '/candles?interval=' + interval + '&limit=200');
  const market = feed.data?.data && !Array.isArray(feed.data.data) ? feed.data.data : undefined;
  const chart = useMemo<Candle[]>(() => (Array.isArray(candles.data?.data) ? candles.data.data : []).map(row => ({ timestamp: row.time, open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close), volume: Number(row.volumeQuote) / 1e6 })).filter(row => [row.timestamp, row.open, row.high, row.low, row.close].every(Number.isFinite)).sort((a, b) => a.timestamp - b.timestamp), [candles.data]);
  let spot = '—';
  if (market) { try { const state: CurveState = { ...market.state, sold: BigInt(market.state.sold), reserve: BigInt(market.state.reserve), fees: BigInt(market.state.fees), ammBase: BigInt(market.state.ammBase), ammQuote: BigInt(market.state.ammQuote), unallocatedBase: BigInt(market.state.unallocatedBase), baseFees: BigInt(market.state.baseFees) }; spot = displayPrice(displaySpotPrice(state)); } catch { /* An invalid display value never becomes an executable quote. */ } }
  return <div className="page-wrap terminal"><div className="market-breadcrumb"><a href="/markets">Markets</a><span>/</span><span>Counterflow native</span></div>
    <header className="panel terminal-overview"><div className="terminal-identity"><span className="market-mark"><Coins size={23} /></span><div><h1>{market ? tokenSymbol(market) + ' / ' + quoteSymbol(market) : 'Native market'}</h1><div className="terminal-identity-meta"><Address value={id} label="market address" /></div></div></div><div className="metric-strip terminal-metrics"><div><span>Price in quote</span><strong>{spot}</strong></div><div><span>Funded reserve</span><strong>{market ? indexedAmount(market.phase === 'amm' ? market.state.ammQuote : market.state.reserve) : '—'}</strong></div><div><span>Finalized trades</span><strong>{market?.tradeCount.toLocaleString() ?? '—'}</strong></div><div><span>Stage</span><strong>{stages.find(stage => stage.phase === market?.phase)?.title ?? '—'}</strong></div></div></header>
    <Source {...feed} />
    <div className="terminal-grid"><div className="terminal-main">{candles.loading ? <section className="panel chart-panel"><Skeleton rows={5} /></section> : <PriceChart supply={market ? Number(market.supply) / 1e6 : undefined} quote={market ? quoteSymbol(market) : "quote"} source="Finalized native candles" sample={false} data={chart} range={range} onRange={setRange} unavailable={!chart.length} />}{candles.error && <Notice error>{candles.error}</Notice>}
      <section className="panel terminal-details"><nav className="tabs" aria-label="Market details">{['Activity', 'Holders', 'Market details', 'Security'].map(item => <button type="button" key={item} className={tab === item ? 'active' : ''} aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}</nav>
        {tab === 'Activity' ? <MarketActivity market={id} /> : tab === 'Holders' ? <MarketHolders market={id} /> : tab === 'Security' ? <div className="padded"><h3>Independent vault authorization</h3><p>Moving this token needs the owner's post-quantum key as well as the wallet signature. It can only be sent to a wallet that has set up protection.</p><p>Tokens kept in a wallet can still be burned with the wallet key alone. Tokens in the vault cannot, so the vault is the fully protected place to hold them.</p><PendingUpgrades /><a className="text-link" href="/vault">Manage vault</a></div> : market ? <dl className="quote-details padded"><div><dt>Base mint</dt><dd><Address value={market.baseMint} /></dd></div><div><dt>Quote mint</dt><dd><Address value={market.quoteMint} /></dd></div><div><dt>Creator</dt><dd><Address value={market.creator} /></dd></div><div><dt>Creator verification</dt><dd>{market.creatorVerified ? "Verified with the creator's post-quantum key" : 'Not verified. A launch signature alone does not prove who the creator is.'}</dd></div><div><dt>Trading fee</dt><dd>1.5%</dd></div><div><dt>Creator / holders / protocol</dt><dd>0.3% / 0.6% / 0.6%</dd></div></dl> : <Empty title="Market details unavailable">Wait for the finalized creation record.</Empty>}
      </section></div>
      {market ? <NativeTrade baseMint={address(market.baseMint)} quoteMint={address(market.quoteMint)} symbol={tokenSymbol(market)} quoteSymbol={quoteSymbol(market)} /> : <aside className="panel trade-ticket"><Empty title="Market is not indexed">Trading requires a verified market account. Check the indexer before continuing.</Empty></aside>}
    </div>
  </div>;
}
export function NativePortfolio() {
  const { wallet, openWallet } = useApp();
  return wallet ? <WalletPositions owner={wallet.address} /> : <section className="panel padded"><Empty title="Connect to view your native positions">Wallet and protected-vault holdings are read from finalized native history.</Empty><button type="button" className="button button-primary" onClick={openWallet}>Connect wallet</button></section>;
}
function WalletPositions({ owner }: { owner: string }) {
  const feed = useNativeData<IndexedHolding[]>('/wallets/' + owner + '/holdings?limit=200');
  const rows = Array.isArray(feed.data?.data) ? feed.data.data : [];
  return <section className="panel"><div className="region-head padded"><h2>Native positions</h2><a href="/rewards" className="text-link">Holder rewards</a></div><Source {...feed} />{feed.loading ? <Skeleton rows={4} /> : rows.length ? <div className="table-frame"><table><thead><tr><th>Token</th><th>Balance</th><th>Custody</th><th>Market</th></tr></thead><tbody>{rows.map(row => <tr key={row.mint + row.custody}><td><Address value={row.mint} label="mint" /></td><td>{indexedAmount(row.balance, row.decimals)}</td><td>{row.custody}</td><td><a className="text-link" href={'/markets/native-' + row.market}>Open terminal</a></td></tr>)}</tbody></table></div> : <Empty title="No native positions yet">Finalized native token holdings will appear here. Pending transactions are tracked separately in your receipts.</Empty>}</section>;
}

function PendingUpgrades() {
  const feed = useNativeData<PendingUpgrade[]>('/governance/pending');
  const rows = Array.isArray(feed.data?.data) ? feed.data.data : [];
  return <><h3>Program upgrades</h3>
    <p>Program changes need the governors' post-quantum approvals and then wait a public delay before anyone can apply them. Pending changes are listed here so you can withdraw first.</p><p>Any one governor can cancel a pending change. Nothing can apply before the delay ends, including an urgent fix.</p>
    {feed.loading ? <Skeleton rows={2} /> : feed.error ? <p className="muted">Upgrade status is unavailable: {feed.error}</p> : rows.length === 0 ? <p className="muted">No pending program upgrades in the indexed history.</p> :
      <ul className="upgrade-list">{rows.map(row => <li key={row.signature}><strong>{row.action === 'finalize' ? 'Make permanent' : 'Upgrade'}</strong> <Address value={row.target} label="program" /> · {row.dueSlot ? <>applies after slot {row.dueSlot}</> : <>waiting for governor approvals{row.approvalCount ? ` (${row.approvalCount} so far)` : ''}</>} · code hash {row.bufferHash.slice(0, 16)}…</li>)}</ul>}
  </>;
}
