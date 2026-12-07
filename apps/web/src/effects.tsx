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

const nebulaShader = `precision mediump float;
uniform vec2 r; uniform float t; uniform vec3 c2, c3, c4; uniform float star;
float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h(i), h(i + vec2(1., 0.)), f.x), mix(h(i + vec2(0., 1.)), h(i + 1.), f.x), f.y); }
float fbm(vec2 p) { float v = 0., a = .5; mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 5; i++) { v += a * n(p); p = m * p; a *= .5; } return v; }
void main() {
  vec2 uv = gl_FragCoord.xy / r, p = (gl_FragCoord.xy - .5 * r) / r.y;
  float T = t * .05;
  vec2 q = vec2(fbm(p * 1.3 + vec2(0., T)), fbm(p * 1.3 + vec2(5.2, -T)));
  vec2 w = vec2(fbm(p * 1.5 + 3. * q + vec2(1.7, 9.2) + T * 1.4), fbm(p * 1.5 + 3. * q + vec2(8.3, 2.8) - T * 1.1));
  float f = fbm(p * 1.7 + 3. * w);
  vec3 col = c2 * smoothstep(.25, .9, f) * 1.4;
  col += c3 * clamp(length(q) - .45, 0., 1.) * 1.6 * f;
  col += c4 * pow(clamp(w.x, 0., 1.), 4.) * .45;
  float b1 = exp(-pow(p.x * .8 + p.y * .6 - sin(T * 1.7) * .7, 2.) * 10.);
  float b2 = exp(-pow(p.x * .8 - p.y * .6 + sin(T * 1.7 + 1.3) * .7, 2.) * 10.);
  col += c3 * (b1 + b2) * .35 * (.4 + f);
  for (float l = 0.; l < 2.; l++) {
    float s = l < .5 ? 70. : 130.;
    vec2 g = p * s + vec2(t * (l < .5 ? .9 : -.45), 0.);
    vec2 id = floor(g), c = fract(g) - .5;
    float k = h(id);
    if (k > .975) {
      float d = length(c - (vec2(h(id + 1.), h(id + 2.)) - .5) * .6);
      float tw = .55 + .45 * sin(t * (1. + k * 3.) + k * 40.);
      col += c4 * star * smoothstep(.09, 0., d) * tw * (l < .5 ? 1. : .55);
    }
  }
  col *= 1. - .6 * pow(length(uv - .5) * 1.3, 2.);
  gl_FragColor = vec4(col, 1.);
}`;

const nebulaPalette = {
  dark: { c2: [.10, .23, .25], c3: [.20, .40, .41], c4: [.91, .89, .84], star: 1 },
  light: { c2: [.10, .23, .25], c3: [.20, .40, .41], c4: [.91, .89, .84], star: .35 },
};

/** Space background: a flowing nebula (domain-warped noise), two parallax star layers that twinkle,
 *  and two light beams sweeping in opposite directions. Screen-blended over the supplied atmosphere.
 *  Rendered at reduced resolution, at most 30 fps; one still frame for reduced motion, hidden tabs and the motion toggle. */
export function NebulaField() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [fallback, setFallback] = useState<boolean | 'still'>(false);
  useEffect(() => {
    // Compile and start the sky only once the page is idle, so it never delays first paint or the first click.
    let cleanup: (() => void) | undefined;
    const setup = (): (() => void) | undefined => {
      const canvas = ref.current;
      const gl = canvas?.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power' });
      if (!canvas || !gl) { setFallback(true); return undefined; }
      // Without a GPU every frame is CPU work that competes with input: use the still CSS sky instead.
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
      if (/swiftshader|llvmpipe|software|basic render/i.test(renderer)) { gl.getExtension('WEBGL_lose_context')?.loseContext(); setFallback('still'); return undefined; }
      const compile = (type: number, source: string) => { const shader = gl.createShader(type)!; gl.shaderSource(shader, source); gl.compileShader(shader); return shader; };
      const program = gl.createProgram()!;
      gl.attachShader(program, compile(gl.VERTEX_SHADER, 'attribute vec2 a; void main() { gl_Position = vec4(a, 0., 1.); }'));
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER, nebulaShader));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { setFallback(true); return undefined; }
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const attribute = gl.getAttribLocation(program, 'a');
      gl.enableVertexAttribArray(attribute); gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 0, 0);
      const u = (name: string) => gl.getUniformLocation(program, name);
      const root = document.documentElement;
      const media = matchMedia('(prefers-reduced-motion: reduce)');
      const start = performance.now() - 40000;
      let frame = 0, last = 0;
      const palette = () => {
        const p = root.dataset.theme === 'light' ? nebulaPalette.light : nebulaPalette.dark;
        gl.uniform3fv(u('c2'), p.c2); gl.uniform3fv(u('c3'), p.c3); gl.uniform3fv(u('c4'), p.c4); gl.uniform1f(u('star'), p.star);
      };
      const resize = () => {
        const scale = Math.min(devicePixelRatio || 1, 2) * (innerWidth > 900 ? .34 : .45);
        canvas.width = Math.max(1, Math.round(innerWidth * scale)); canvas.height = Math.max(1, Math.round(innerHeight * scale));
        gl.viewport(0, 0, canvas.width, canvas.height); gl.uniform2f(u('r'), canvas.width, canvas.height);
      };
      const render = (now: number) => { gl.uniform1f(u('t'), (now - start) / 1000); gl.drawArrays(gl.TRIANGLES, 0, 3); };
      const paused = () => media.matches || document.hidden || root.dataset.motion === 'paused';
      // Scrolling and pressing get the GPU to themselves: the sky holds still until input settles.
      let quietUntil = 0;
      const hold = () => { quietUntil = performance.now() + 180; };
      const tick = (now: number) => {
        if (now >= quietUntil && now - last >= 33) { last = now; render(now); }
        frame = paused() ? 0 : requestAnimationFrame(tick);
      };
      const sync = () => { if (paused()) { cancelAnimationFrame(frame); frame = 0; render(performance.now()); } else if (!frame) frame = requestAnimationFrame(tick); };
      const onResize = () => { resize(); render(performance.now()); };
      palette(); resize();
      render(performance.now()); sync(); canvas.classList.add('is-ready');
      const observer = new MutationObserver(() => { palette(); render(performance.now()); sync(); });
      observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-motion'] });
      addEventListener('resize', onResize); addEventListener('scroll', hold, { passive: true, capture: true }); addEventListener('wheel', hold, { passive: true }); addEventListener('pointerdown', hold, { passive: true }); addEventListener('touchmove', hold, { passive: true }); document.addEventListener('visibilitychange', sync); media.addEventListener('change', sync);
      canvas.addEventListener('webglcontextlost', () => setFallback(true));
      return () => { cancelAnimationFrame(frame); observer.disconnect(); removeEventListener('resize', onResize); removeEventListener('scroll', hold, { capture: true }); removeEventListener('wheel', hold); removeEventListener('pointerdown', hold); removeEventListener('touchmove', hold); document.removeEventListener('visibilitychange', sync); media.removeEventListener('change', sync); };
    };
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    const id = w.requestIdleCallback ? w.requestIdleCallback(() => { cleanup = setup(); }, { timeout: 2000 }) : window.setTimeout(() => { cleanup = setup(); }, 800);
    return () => { if (w.cancelIdleCallback) w.cancelIdleCallback(id); else clearTimeout(id); cleanup?.(); };
  }, []);
  return fallback
    ? <div className={'gradient-field' + (fallback === 'still' ? ' is-still' : '')} aria-hidden="true"><i /><i /><i /><i /></div>
    : <canvas ref={ref} className="nebula-field" aria-hidden="true" />;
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

const SEGMENTS = '.tabs,.segment,.segmented,.mode-tabs,.app-topbar .desktop-nav';
const SEGMENT_ACTIVE = ':is(.active,.pressed,[aria-pressed="true"],[aria-selected="true"],[aria-current="page"],[aria-current="location"])';

/** Counterflow segmented controls: one glass thumb per tab set slides to the selected option.
 *  Works on every existing tab markup (buttons or links, any active marker) without changing their semantics. */
export function useSegmentThumbs() {
  useEffect(() => {
    let frame = 0;
    // Writes only on change: re-adding a class or re-setting a value still emits a mutation record,
    // which used to re-schedule this pass every frame (a permanent layout-read loop that delayed clicks).
    const set = (group: HTMLElement, name: string, value: string) => { if (group.style.getPropertyValue(name) !== value) group.style.setProperty(name, value); };
    const place = () => {
      frame = 0;
      for (const group of document.querySelectorAll<HTMLElement>(SEGMENTS)) {
        const active = [...group.children].find(child => child.matches(SEGMENT_ACTIVE)) as HTMLElement | undefined;
        if (!group.classList.contains('seg')) group.classList.add('seg');
        if (!active || !active.offsetWidth) { set(group, '--thumb-o', '0'); continue; }
        set(group, '--thumb-x', active.offsetLeft + 'px');
        set(group, '--thumb-y', active.offsetTop + 'px');
        set(group, '--thumb-w', active.offsetWidth + 'px');
        set(group, '--thumb-h', active.offsetHeight + 'px');
        set(group, '--thumb-o', '1');
        if (!group.dataset.thumbReady) requestAnimationFrame(() => { group.dataset.thumbReady = 'true'; });
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
    // Only structure changes and state attributes on segment options matter; ignore e.g. the glass hover class.
    const relevant = (record: MutationRecord) => record.type === 'childList' || (record.target instanceof Element && (record.attributeName !== 'class' || !!record.target.parentElement?.matches(SEGMENTS)));
    const mutations = new MutationObserver(records => { if (records.some(relevant)) schedule(); });
    mutations.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-pressed', 'aria-selected', 'aria-current'] });
    const resize = new ResizeObserver(schedule);
    resize.observe(document.body);
    document.fonts?.ready.then(schedule);
    schedule();
    return () => { cancelAnimationFrame(frame); mutations.disconnect(); resize.disconnect(); };
  }, []);
}
