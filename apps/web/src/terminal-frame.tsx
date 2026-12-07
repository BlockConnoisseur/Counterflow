import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

/** Mobile action bar → ticket: picks the side and brings the ticket into view. */
export const TICKET_SIDE_EVENT = 'counterflow:ticket-side';

/** Selected table tab, kept in `?tab=` so a view can be linked and survives reload. */
export function useTerminalTab(tabs: string[]): [string, (tab: string) => void] {
  const read = () => { const want = new URLSearchParams(location.search).get('tab'); return tabs.find(item => item.toLowerCase() === want) ?? tabs[0]; };
  const [tab, setTab] = useState(read);
  return [tab, next => {
    setTab(next);
    const url = new URL(location.href);
    if (next === tabs[0]) url.searchParams.delete('tab'); else url.searchParams.set('tab', next.toLowerCase());
    history.replaceState(history.state, '', url);
  }];
}

export type TerminalStat = { label: string; value: ReactNode };
export type TerminalInfo = { label: string; value: ReactNode };

/**
 * Trading terminal layout: one flush surface split by hairlines.
 * Header row (identity, price, stats) · chart · tabbed tables under the chart ·
 * a fixed right rail for the order ticket and token info · a status bar.
 */
export function TerminalFrame({ mark, title, meta, price, priceLabel, stats, actions, chart, tabs, tab, onTab, panel, ticket, info, status }: {
  mark: ReactNode; title: string; meta?: ReactNode; price: ReactNode; priceLabel: string;
  stats: TerminalStat[]; actions?: ReactNode; chart: ReactNode;
  tabs: string[]; tab: string; onTab: (tab: string) => void; panel: ReactNode;
  ticket: ReactNode; info: TerminalInfo[]; status: ReactNode;
}) {
  return <div className="page-wrap terminal cf-term">
    <header className="term-head" aria-label="Market summary">
      <div className="term-id">{mark}<div className="term-id-text"><h1 translate="no">{title}</h1>{meta && <div className="term-id-meta">{meta}</div>}</div>{actions}</div>
      <div className="term-price"><strong>{price}</strong><span>{priceLabel}</span></div>
      <dl className="term-stats">{stats.map(stat => <div key={stat.label}><dt>{stat.label}</dt><dd>{stat.value}</dd></div>)}</dl>
    </header>
    <div className="term-body">
      <div className="term-chart">{chart}</div>
      <section className="term-tables terminal-details" aria-label="Market tables">
        <TerminalTabs tabs={tabs} tab={tab} onTab={onTab} />
        <div className="term-panel" role="tabpanel" id="term-panel" aria-labelledby={'term-tab-' + tab.toLowerCase()} tabIndex={0}>{panel}</div>
      </section>
      <div className="term-rail">
        {ticket}
        <section className="term-info" aria-label="Token info"><h2>Token info</h2><dl>{info.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl></section>
      </div>
    </div>
    <footer className="term-status">{status}</footer>
    <div className="term-mobile-bar" aria-label="Quick trade">
      {(['buy', 'sell'] as const).map(side => <button type="button" key={side} data-side={side} onClick={() => { window.dispatchEvent(new CustomEvent(TICKET_SIDE_EVENT, { detail: side })); document.getElementById('trade-ticket')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); }}>{side === 'buy' ? 'Buy' : 'Sell'}</button>)}
    </div>
  </div>;
}

/** Tablist with roving focus: arrows, Home and End move between tabs (WAI-ARIA tabs pattern). */
function TerminalTabs({ tabs, tab, onTab }: { tabs: string[]; tab: string; onTab: (tab: string) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent) => {
    const index = tabs.indexOf(tab), last = tabs.length - 1;
    const next = ({ ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last } as Record<string, number>)[event.key];
    if (next === undefined) return;
    event.preventDefault(); onTab(tabs[next]);
    list.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
  };
  return <div className="term-tabs" role="tablist" aria-label="Market details" ref={list} onKeyDown={move}>
    {tabs.map(item => <button type="button" role="tab" key={item} id={'term-tab-' + item.toLowerCase()} aria-selected={tab === item} aria-controls="term-panel" tabIndex={tab === item ? 0 : -1} onClick={() => onTab(item)}>{item}</button>)}
  </div>;
}
