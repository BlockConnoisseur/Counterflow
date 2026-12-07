import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowDownUp, Check, ChevronDown, LoaderCircle } from 'lucide-react';
import { formatAmount, parseAmount, SCALE } from '../../../packages/protocol/curve.ts';
import '@fontsource-variable/geist';
import usdcLogo from './assets/tokens/usdc.svg';
import counterflowLogo from '../../../assets/brand/Counterflow_Brand_Kit/brand/favicon-64.png';
import './vault.css';

/** One movable asset: its wallet balance and its protected-vault balance (null when the account is missing). */
export interface VaultAsset { id: 'base' | 'quote'; symbol: string; name: string; wallet: bigint | null; vault: bigint | null }
export type MoveDirection = 'deposit' | 'withdraw';
export type MovePhase = 'idle' | 'signing' | 'confirming' | 'done' | 'sent';

/** Logos for known assets: USDC (a devnet `tUSDC` stands in for it) and Counterflow's own token (the supplied mark).
 *  Any other launched token falls back to its initials until its metadata image is verified. */
function logoFor(symbol: string) {
  if (/^t?USDC$/i.test(symbol)) return usdcLogo;
  if (/^CF(DEV)?$/i.test(symbol)) return counterflowLogo;
  return null;
}
export function TokenMark({ symbol, tone = 'base', size = 28 }: { symbol: string; tone?: 'base' | 'quote'; size?: number }) {
  const logo = logoFor(symbol);
  if (logo) return <img className="token-mark logo" src={logo} width={size} height={size} alt="" aria-hidden="true" decoding="async" />;
  return <span className={'token-mark ' + tone} style={{ width: size, height: size, fontSize: size * 0.36 }} aria-hidden="true">{symbol.replace(/^t(?=[A-Z])/, '').slice(0, 2)}</span>;
}

/** Custom listbox: keyboard (arrows, Home/End, Enter, Escape), outside click, origin-aware popover. */
export function AssetPicker({ assets, value, onChange, direction, disabled, connected = true }: { assets: VaultAsset[]; value: VaultAsset['id']; onChange: (id: VaultAsset['id']) => void; direction: MoveDirection; disabled?: boolean; connected?: boolean }) {
  const [open, setOpen] = useState(false), [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null), list = useRef<HTMLUListElement>(null), id = useId();
  const selected = assets.find(asset => asset.id === value) ?? assets[0];
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    list.current?.focus();
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  const choose = (index: number) => { onChange(assets[index].id); setOpen(false); root.current?.querySelector<HTMLButtonElement>('button')?.focus(); };
  function keys(event: KeyboardEvent) {
    const last = assets.length - 1;
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive(i => Math.min(last, i + 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(i => Math.max(0, i - 1)); }
    else if (event.key === 'Home') { event.preventDefault(); setActive(0); }
    else if (event.key === 'End') { event.preventDefault(); setActive(last); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(active); }
    else if (event.key === 'Escape' || event.key === 'Tab') { setOpen(false); if (event.key === 'Escape') root.current?.querySelector<HTMLButtonElement>('button')?.focus(); }
  }
  const source = (asset: VaultAsset) => direction === 'deposit' ? asset.wallet : asset.vault;
  return <div className="asset-picker" ref={root}>
    <button type="button" className="asset-trigger" disabled={disabled} aria-label={'Asset ' + selected.symbol + '. Choose another asset'} aria-haspopup="listbox" aria-expanded={open} aria-controls={id}
      onClick={() => { setActive(Math.max(0, assets.indexOf(selected))); setOpen(value => !value); }}>
      <TokenMark symbol={selected.symbol} tone={selected.id} /><span>{selected.symbol}</span><ChevronDown size={16} aria-hidden="true" className="chevron" />
    </button>
    {open && <ul className="asset-menu" id={id} role="listbox" tabIndex={-1} ref={list} aria-label="Choose an asset" aria-activedescendant={id + '-' + active} onKeyDown={keys}>
      {assets.map((asset, index) => <li key={asset.id} id={id + '-' + index} role="option" aria-selected={asset.id === value} className={index === active ? 'active' : ''}
        onPointerEnter={() => setActive(index)} onClick={() => choose(index)}>
        <TokenMark symbol={asset.symbol} tone={asset.id} size={32} />
        <span className="asset-name"><strong>{asset.symbol}</strong><span>{asset.name}</span></span>
        <span className="asset-balance">{source(asset) === null ? (connected ? 'No account' : '–') : formatAmount(source(asset)!, 2)}<span>{direction === 'deposit' ? 'in wallet' : 'in vault'}</span></span>
        {asset.id === value && <Check size={16} aria-hidden="true" className="asset-check" />}
      </li>)}
    </ul>}
  </div>;
}

/** Flip control between the two panes. Rotates half a turn each press. */
export function FlipButton({ direction, onFlip, disabled }: { direction: MoveDirection; onFlip: () => void; disabled?: boolean }) {
  const [turns, setTurns] = useState(0);
  return <button type="button" className="flip-button" disabled={disabled} aria-label={direction === 'deposit' ? 'Switch to withdraw' : 'Switch to deposit'}
    onClick={() => { setTurns(value => value + 1); onFlip(); }}>
    <ArrowDownUp size={18} aria-hidden="true" style={{ transform: `rotate(${turns * 180}deg)` }} />
  </button>;
}

/** Primary action with its own lifecycle: ready → wallet → network → done (or sent-but-unconfirmed). */
export function MoveButton({ phase, label, doneLabel, blocked, onPress }: { phase: MovePhase; label: string; doneLabel: string; blocked?: string; onPress: () => void }) {
  const busy = phase === 'signing' || phase === 'confirming';
  const text = phase === 'signing' ? 'Approve in your wallet' : phase === 'confirming' ? 'Confirming on the network' : phase === 'done' ? doneLabel : phase === 'sent' ? 'Sent. Waiting for confirmation' : blocked ?? label;
  return <button type="button" className={'move-button phase-' + phase} disabled={!!blocked && phase === 'idle' || busy || phase === 'done' || phase === 'sent'} onClick={onPress} aria-label={text}>
    <span className="move-fill" aria-hidden="true" />
    <span className="move-label">
      {busy && <LoaderCircle size={18} className="spin" aria-hidden="true" />}
      {phase === 'done' && <svg className="move-check" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>}
      <span key={text} className="move-text" aria-live="polite">{text}</span>
    </span>
  </button>;
}

/** Amount pane. `editable` is the source; the destination mirrors it (a vault transfer is 1:1). */
export function MovePane({ label, place, amount, onAmount, asset, picker, balance, after, editable, connected = true }: {
  label: string; place: string; amount: string; onAmount?: (value: string) => void; asset: VaultAsset; picker?: ReactNode;
  balance: bigint | null; after?: bigint | null; editable?: boolean; connected?: boolean }) {
  const inputId = useId();
  const setFraction = (part: bigint) => { if (balance !== null && onAmount) onAmount(trim(formatAmount(balance * part / 100n).replaceAll(',', ''))); };
  return <div className={'move-pane' + (editable ? ' source' : '')}>
    <div className="pane-top"><label htmlFor={inputId}>{label} <span>{place}</span></label>
      {editable && balance !== null ? <button type="button" className="pane-balance" onClick={() => setFraction(100n)}>Balance {formatAmount(balance, 4)}</button>
        : <span className="pane-balance static">{balance === null ? (connected ? 'No account yet' : '') : 'Balance ' + formatAmount(balance, 4)}</span>}
    </div>
    <div className="pane-main">
      <input id={inputId} className="pane-amount" inputMode="decimal" autoComplete="off" spellCheck={false} placeholder="0" value={amount} readOnly={!editable}
        tabIndex={editable ? 0 : -1} aria-label={editable ? 'Amount of ' + asset.symbol : asset.symbol + ' received'}
        onChange={event => { const next = event.target.value.replace(',', '.'); if (/^\d{0,12}(\.\d{0,6})?$/.test(next)) onAmount?.(next); }} />
      {picker ?? <span className="asset-static"><TokenMark symbol={asset.symbol} tone={asset.id} /><span>{asset.symbol}</span></span>}
    </div>
    {editable ? <div className="pane-bottom"><div className="quick-amounts" role="group" aria-label="Quick amounts">{([[25n, '25%'], [50n, '50%'], [100n, 'Max']] as const).map(([part, text]) =>
        <button key={text} type="button" disabled={!balance} onClick={() => setFraction(part)}>{text}</button>)}</div></div>
      : after !== undefined && after !== null && <div className="pane-bottom"><span className="pane-after">After {formatAmount(after, 4)}</span></div>}
  </div>;
}

const trim = (value: string) => value.includes('.') ? value.replace(/\.?0+$/, '') : value;

/** Parses the field without throwing: null when empty or malformed. */
export function readAmount(value: string): bigint | null {
  if (!value || value === '.') return null;
  try { return parseAmount(value.endsWith('.') ? value.slice(0, -1) : value); } catch { return null; }
}
export const ZERO = 0n * SCALE;
