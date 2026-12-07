/** Counterflow glyphs: drawn for this product, built from the planet mark's tilted ring.
 *  24×24, 1.6 stroke, round caps. The ring is the recurring element; an ivory node marks the active point. */
export type GlyphName = 'seed' | 'stretch' | 'graduated' | 'orbit' | 'wallet' | 'vault' | 'flow' | 'search' | 'signal' | 'doc' | 'session';

/** Point on the tilted ring at arc-length fraction f (sampled, so it matches stroke-dasharray). */
function ringPoint(f: number) {
  const rx = 10, ry = 3.6, tilt = -28 * Math.PI / 180, steps = 720;
  const pts = Array.from({ length: steps + 1 }, (_, i) => { const a = (i / steps) * Math.PI * 2; return [rx * Math.cos(a), ry * Math.sin(a)]; });
  const lens = [0]; for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const target = f * lens[steps]; const i = Math.max(0, lens.findIndex(l => l >= target));
  const [x, y] = pts[i];
  return { x: 12 + x * Math.cos(tilt) - y * Math.sin(tilt), y: 12 + x * Math.sin(tilt) + y * Math.cos(tilt) };
}

function Planet({ progress, node = true }: { progress: number; node?: boolean }) {
  // Planet body with its tilted ring drawn to `progress` (0–100); the node rides the ring's leading end.
  const end = ringPoint(progress / 100);
  return <>
    <circle cx="12" cy="12" r="5.2" />
    <ellipse className="glyph-track" cx="12" cy="12" rx="10" ry="3.6" transform="rotate(-28 12 12)" />
    <ellipse className="glyph-accent" cx="12" cy="12" rx="10" ry="3.6" transform="rotate(-28 12 12)" pathLength="100" strokeDasharray={`${progress} 100`} />
    {node && <circle className="glyph-node" cx={end.x.toFixed(2)} cy={end.y.toFixed(2)} r="1.4" />}
  </>;
}

export function Glyph({ name, size = 24 }: { name: GlyphName; size?: number }) {
  return <svg className={'glyph glyph-' + name} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === 'seed' && <Planet progress={18} />}
    {name === 'stretch' && <Planet progress={78} />}
    {name === 'graduated' && <><Planet progress={100} node={false} /><path className="glyph-accent" d="M9.6 12.1l1.7 1.7 3.2-3.4" /></>}
    {name === 'orbit' && <><circle cx="12" cy="12" r="5.2" /><ellipse className="glyph-track dashed" cx="12" cy="12" rx="10" ry="3.6" transform="rotate(-28 12 12)" /></>}
    {name === 'wallet' && <><rect x="3" y="6.5" width="18" height="13" rx="3.5" /><path d="M6 6.5l9.5-3a1.6 1.6 0 0 1 2 1.5v1.5" /><path className="glyph-accent" d="M21 11h-3.5a2 2 0 0 0 0 4H21" /><circle className="glyph-node" cx="17.6" cy="13" r=".9" /></>}
    {name === 'vault' && <><path d="M12 2.8l7.4 2.9v5.6c0 4.6-3.1 8.4-7.4 9.9-4.3-1.5-7.4-5.3-7.4-9.9V5.7z" /><circle className="glyph-accent" cx="12" cy="10.6" r="2.1" /><path className="glyph-accent" d="M12 12.7v3.2" /></>}
    {name === 'flow' && <><path d="M3.5 8.5h15m-3.5-3.5 3.5 3.5-3.5 3.5" /><path className="glyph-accent" d="M20.5 15.5h-15M9 12l-3.5 3.5L9 19" /></>}
    {name === 'search' && <><circle cx="10.5" cy="10.5" r="6.5" /><path d="M15.4 15.4 20.5 20.5" /><circle className="glyph-node" cx="10.5" cy="10.5" r="1.4" /></>}
    {name === 'signal' && <><path d="M2.5 12h4l2.2-5.5 4.2 11 2.6-7 1.6 1.5h4.4" /><circle className="glyph-node" cx="21.5" cy="12" r="1.3" /></>}
    {name === 'session' && <><circle cx="12" cy="13" r="8" /><circle className="glyph-accent" cx="12" cy="13" r="8" pathLength="100" strokeDasharray="62 100" transform="rotate(-90 12 13)" /><path d="M10 2.5h4M12 2.5v2.5" /><path className="glyph-accent" d="M12 13V8.6" /><circle className="glyph-node" cx="12" cy="13" r="1.3" /></>}
    {name === 'doc' && <><path d="M6.5 3h7.5l4 4v13a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" /><path d="M14 3v4h4" /><path className="glyph-accent" d="M9 12h6M9 15.5h4" /></>}
  </svg>;
}

/** Picks a glyph from an empty state's own wording, so every empty state gets a meaningful mark. */
export function glyphFor(title: string): GlyphName {
  const t = title.toLowerCase();
  if (/wallet|connect/.test(t)) return 'wallet';
  if (/vault|protect|credential/.test(t)) return 'vault';
  if (/transaction|trade|activity|receipt|distribution|claim|position/.test(t)) return 'flow';
  if (/match|found|search/.test(t)) return 'search';
  if (/doc|topic/.test(t)) return 'doc';
  if (/data|index|history|result|holder|detail|waiting/.test(t)) return 'signal';
  return 'orbit';
}
