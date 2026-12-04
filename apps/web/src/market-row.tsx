import { Activity, ArrowUpRight, Coins, ShieldCheck, Star } from 'lucide-react';
import { useApp } from './state.tsx';
import { Address, BrandMark } from './ui.tsx';

export function MarketRow({ id, href, symbol, quote, reserve, volume, trades, progress, mint, sample = false }: { id: string; href: string; symbol: string; quote: string; reserve: string; volume: string; trades: string; progress: number; mint?: string; sample?: boolean }) {
  const { favorites, toggleFavorite } = useApp();
  return <article className="token-feed-row">
    <a className="token-row-link" href={href} aria-label={'Open ' + symbol + ' chart'}><span className="sr-only">Open {symbol} chart</span></a>
    <div className="token-avatar">{sample ? <BrandMark className="market-mark" size={50} /> : <span className="market-mark"><Coins size={24} /></span>}{mint && <Address value={mint} label="token mint" />}</div>
    <div className="token-row-main"><div className="token-row-title"><b>{symbol}</b><span>{quote}</span><button type="button" className="icon-button token-row-control" aria-label={'Watch ' + symbol} aria-pressed={favorites.includes(id)} onClick={() => toggleFavorite(id)}><Star size={15} /></button></div>
      <div className="token-row-meta"><Activity size={13} /><span>{trades} trades</span><span>{sample ? 'Simulation' : 'Native'}</span></div>
      <div className="token-row-policy"><ShieldCheck size={13} /><span>{sample ? 'Sample market' : 'Vault authorization'}</span><span>{progress.toFixed(1)}%</span></div>
      <div className="token-row-progress" role="progressbar" aria-label="Graduation progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.max(0, progress))}><span style={{ width: Math.min(100, Math.max(0, progress)) + '%' }} /></div>
    </div><div className="token-row-numbers"><span>Reserve <b>{reserve}</b></span><span>Vol <b>{volume}</b></span><span className="token-row-open">Chart <ArrowUpRight size={13} /></span></div>
  </article>;
}
