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

const ticks = Array.from({ length: 36 }, (_, i) => i * 10);

/** Counterflow seal: the intent sits at the centre; the wallet ring closes forward,
 *  the independent proof ring closes backward, and both lock on the same terms. */
export function CounterSeal({ stage = 3, idle = true }: { stage?: number; idle?: boolean }) {
  return <svg className={'counter-seal stage-' + stage + (idle ? ' idle' : '')} viewBox="0 0 240 240" aria-hidden="true">
    <ellipse className="seal-orbit" cx="120" cy="120" rx="116" ry="58" transform="rotate(-28 120 120)" />
    <g className="seal-forward">
      <circle className="seal-track" cx="120" cy="120" r="92" />
      <circle className="seal-ring seal-wallet" cx="120" cy="120" r="92" pathLength="100" transform="rotate(-90 120 120)" />
      <circle className="seal-head" cx="120" cy="28" r="4" />
    </g>
    <g className="seal-backward">
      <circle className="seal-track" cx="120" cy="120" r="74" />
      <circle className="seal-ring seal-proof" cx="120" cy="120" r="74" pathLength="100" transform="rotate(-90 120 120) scale(1 -1) translate(0 -240)" />
      <g className="seal-lattice">{ticks.map(angle => <line key={angle} x1="120" y1="54" x2="120" y2={angle % 30 ? 58 : 61} transform={`rotate(${angle} 120 120)`} />)}</g>
    </g>
    <g className="seal-intent">
      <rect x="84" y="96" width="72" height="48" rx="10" />
      <line x1="96" y1="110" x2="132" y2="110" /><line x1="96" y1="120" x2="144" y2="120" /><line x1="96" y1="130" x2="120" y2="130" />
    </g>
    <path className="seal-check" d="M104 120 l11 11 l22 -24" pathLength="100" />
    <path className="seal-join" d="M108 28 a12 12 0 0 1 24 0 M108 46 a12 12 0 0 0 24 0" />
  </svg>;
}

/** Live background: value particles drift forward, verification particles drift back,
 *  and faint links form where the two meet. Paused for reduced motion, hidden tabs and the motion toggle. */
export function CounterflowField() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const root = document.documentElement;
    type Particle = { x: number; lane: number; speed: number; dir: 1 | -1; phase: number; size: number };
    let width = 0, height = 0, particles: Particle[] = [], frame = 0, time = 0, last = 0;
    let colors = { forward: '#e9e4d6', back: '#9fc2bb' };
    const readColors = () => {
      const style = getComputedStyle(root);
      colors = { forward: style.getPropertyValue('--warm-ivory').trim() || colors.forward, back: style.getPropertyValue('--pale-mineral').trim() || colors.back };
    };
    const seed = () => {
      const dpr = Math.min(devicePixelRatio || 1, 1.5);
      width = innerWidth; height = innerHeight;
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.min(120, Math.round(width * height / 11000));
      particles = Array.from({ length: count }, (_, i) => ({ x: Math.random() * width, lane: Math.random() * height, speed: .12 + Math.random() * .38, dir: i % 2 ? -1 : 1, phase: Math.random() * Math.PI * 2, size: .6 + Math.random() * 1.1 }));
      readColors();
    };
    const y = (p: Particle) => p.lane + Math.sin(p.x * .004 + p.phase + time * .0002 * p.dir) * 26;
    const draw = () => {
      context.clearRect(0, 0, width, height);
      const points = particles.map(p => ({ p, x: p.x, y: y(p) }));
      context.lineWidth = .6;
      for (const a of points) if (a.p.dir === 1) for (const b of points) {
        if (b.p.dir !== -1) continue;
        const dx = a.x - b.x, dy = a.y - b.y, d = dx * dx + dy * dy;
        if (d < 4900) { context.globalAlpha = (1 - d / 4900) * .22; context.strokeStyle = colors.back; context.beginPath(); context.moveTo(a.x, a.y); context.lineTo(b.x, b.y); context.stroke(); }
      }
      for (const { p, x, y: py } of points) {
        context.globalAlpha = .5; context.strokeStyle = context.fillStyle = p.dir === 1 ? colors.forward : colors.back;
        context.lineWidth = p.size;
        context.beginPath(); context.moveTo(x - p.dir * p.speed * 34, py); context.lineTo(x, py); context.stroke();
        context.globalAlpha = .8; context.beginPath(); context.arc(x, py, p.size, 0, Math.PI * 2); context.fill();
      }
      context.globalAlpha = 1;
    };
    const paused = () => media.matches || document.hidden || root.dataset.motion === 'paused';
    const tick = (now: number) => {
      const step = Math.min(now - (last || now), 50); last = now;
      time += step;
      for (const p of particles) { p.x += p.dir * p.speed * step * .06; if (p.x > width + 40) p.x = -40; else if (p.x < -40) p.x = width + 40; }
      draw();
      frame = paused() ? 0 : requestAnimationFrame(tick);
    };
    const sync = () => { if (!paused() && !frame) { last = 0; frame = requestAnimationFrame(tick); } else if (paused()) { cancelAnimationFrame(frame); frame = 0; draw(); } };
    const resize = () => { seed(); draw(); };
    seed(); draw(); sync();
    const themeObserver = new MutationObserver(() => { readColors(); draw(); sync(); });
    themeObserver.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-motion'] });
    addEventListener('resize', resize); document.addEventListener('visibilitychange', sync); media.addEventListener('change', sync);
    return () => { cancelAnimationFrame(frame); themeObserver.disconnect(); removeEventListener('resize', resize); document.removeEventListener('visibilitychange', sync); media.removeEventListener('change', sync); };
  }, []);
  return <canvas ref={ref} className="counterflow-field" aria-hidden="true" />;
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
