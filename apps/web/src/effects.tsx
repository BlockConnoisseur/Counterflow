import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export function Reveal({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) {
        element.animate([{ opacity: .35, transform: 'translateY(12px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 250, easing: 'cubic-bezier(.16,1,.3,1)' });
        observer.unobserve(element);
      }
    }, { threshold: .12 });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} className={className}>{children}</div>;
}

export function Skeleton({ rows = 4, page = false }: { rows?: number; page?: boolean }) {
  return <div className={page ? 'page-wrap page-skeleton' : 'skeleton-list'} role="status" aria-label="Loading content" aria-busy="true">
    {page && <div className="skeleton skeleton-heading" />}
    {Array.from({ length: rows }, (_, i) => <div className="skeleton-row" key={i}><span className="skeleton skeleton-avatar" /><div><span className="skeleton skeleton-line" /><span className="skeleton skeleton-line short" /></div><span className="skeleton skeleton-value" /></div>)}
    <span className="sr-only">Loading…</span>
  </div>;
}

export function Select({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string; description?: string }[]; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const selected = options.findIndex(option => option.value === value);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);
  useEffect(() => { setActive(current => Math.max(0, Math.min(current, options.length - 1))); if (!options.length) setOpen(false); }, [options.length]);
  useEffect(() => { if (open) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: 'nearest' }); }, [open, active, id]);
  const choose = (index: number) => { const option = options[index]; if (!option) return; onChange(option.value); setOpen(false); trigger.current?.focus(); };
  return <div className="custom-select" ref={root} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button ref={trigger} type="button" className="select-trigger" role="combobox" disabled={!options.length} aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={id} aria-activedescendant={open ? `${id}-${active}` : undefined}
      onClick={() => { setActive(Math.max(0, selected)); setOpen(!open); }} onKeyDown={event => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); setOpen(true);
          setActive(current => event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : !open ? Math.max(0, selected) : (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
        } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (open) choose(active); else { setActive(Math.max(0, selected)); setOpen(true); } }
        else if (event.key === 'Escape') { event.preventDefault(); setOpen(false); }
        else if (event.key.length === 1 && /[a-z]/i.test(event.key)) { const index = options.findIndex(option => option.label.toLowerCase().startsWith(event.key.toLowerCase())); if (index >= 0) { setActive(index); setOpen(true); } }
      }}><span>{options[selected]?.label ?? (options.length ? 'Select' : 'No matching options')}</span><ChevronDown size={16} aria-hidden="true" /></button>
    {open && <div id={id} role="listbox" aria-label={label} className="select-menu">{options.map((option, index) => <div key={option.value} id={`${id}-${index}`} role="option" aria-selected={option.value === value} className={index === active ? 'select-option highlighted' : 'select-option'} onPointerMove={() => setActive(index)} onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}><div><span>{option.label}</span>{option.description && <small>{option.description}</small>}</div>{option.value === value && <Check size={16} aria-hidden="true" />}</div>)}</div>}
  </div>;
}

/** Counterflow seal: the intent sits at the centre; the wallet ring closes forward,
 *  the independent proof ring closes backward, and both lock on the same terms. */
export function CounterSeal({ stage = 3 }: { stage?: number }) {
  return <svg className={'counter-seal stage-' + stage} viewBox="0 0 240 240" aria-hidden="true">
    <g className="seal-forward">
      <circle className="seal-track" cx="120" cy="120" r="92" />
      <circle className="seal-ring seal-wallet" cx="120" cy="120" r="92" pathLength="100" transform="rotate(-90 120 120)" />
    </g>
    <g className="seal-backward">
      <circle className="seal-track" cx="120" cy="120" r="74" />
      <circle className="seal-ring seal-proof" cx="120" cy="120" r="74" pathLength="100" transform="rotate(-90 120 120) scale(1 -1) translate(0 -240)" />
    </g>
    <g className="seal-intent">
      <rect x="84" y="96" width="72" height="48" rx="10" />
      <line x1="96" y1="110" x2="132" y2="110" /><line x1="96" y1="120" x2="144" y2="120" /><line x1="96" y1="130" x2="120" y2="130" />
    </g>
    <path className="seal-check" d="M104 120 l11 11 l22 -24" pathLength="100" />
  </svg>;
}

export function Starfield({ paused = false }: { paused?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    let visible = true;
    const sync = () => { element.style.animationPlayState = paused || !visible || document.hidden || media.matches ? 'paused' : 'running'; };
    const observer = new IntersectionObserver(entries => { visible = entries[0].isIntersecting; sync(); });
    observer.observe(element);
    document.addEventListener('visibilitychange', sync);
    media.addEventListener('change', sync);
    sync();
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', sync); media.removeEventListener('change', sync); };
  }, [paused]);
  return <div ref={ref} className="starfield" aria-hidden="true" />;
}
