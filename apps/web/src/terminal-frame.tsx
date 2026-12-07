import type { ReactNode } from 'react';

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
      <div className="term-id">{mark}<div className="term-id-text"><h1>{title}</h1>{meta && <div className="term-id-meta">{meta}</div>}</div>{actions}</div>
      <div className="term-price" aria-label={priceLabel}><strong>{price}</strong><span>{priceLabel}</span></div>
      <dl className="term-stats">{stats.map(stat => <div key={stat.label}><dt>{stat.label}</dt><dd>{stat.value}</dd></div>)}</dl>
    </header>
    <div className="term-body">
      <div className="term-chart">{chart}</div>
      <section className="term-tables terminal-details" aria-label="Market tables">
        <nav className="term-tabs" aria-label="Market details">{tabs.map(item => <button type="button" key={item} aria-pressed={tab === item} onClick={() => onTab(item)}>{item}</button>)}</nav>
        <div className="term-panel">{panel}</div>
      </section>
      <div className="term-rail">
        {ticket}
        <section className="term-info" aria-label="Token info"><h2>Token info</h2><dl>{info.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl></section>
      </div>
    </div>
    <footer className="term-status">{status}</footer>
  </div>;
}
