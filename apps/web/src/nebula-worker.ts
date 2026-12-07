/// <reference lib="webworker" />
// The nebula sky, rendered entirely off the main thread on an OffscreenCanvas, so context creation, shader
// compilation and every frame stay clear of input, scrolling and page work.
const nebulaShader = `precision mediump float;
uniform vec2 r; uniform float t; uniform vec3 c2, c3, c4; uniform float star;
float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h(i), h(i + vec2(1., 0.)), f.x), mix(h(i + vec2(0., 1.)), h(i + 1.), f.x), f.y); }
float fbm(vec2 p) { float v = 0., a = .5; mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 5; i++) { v += a * n(p); p = m * p; a *= .5; } return v; }
void main() {
  vec2 uv = gl_FragCoord.xy / r, p = (gl_FragCoord.xy - .5 * r) / r.y;
  float T = t * .025;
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
    vec2 g = p * s + vec2(t * (l < .5 ? .18 : -.09), 0.);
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

type Message =
  | { type: 'init'; canvas: OffscreenCanvas; width: number; height: number; theme: 'dark' | 'light'; paused: boolean }
  | { type: 'size'; width: number; height: number }
  | { type: 'theme'; theme: 'dark' | 'light' }
  | { type: 'paused'; paused: boolean };

const scope = self as unknown as DedicatedWorkerGlobalScope & { requestAnimationFrame?: (cb: (now: number) => void) => number; cancelAnimationFrame?: (id: number) => void };
let gl: WebGLRenderingContext | null = null, canvas: OffscreenCanvas | null = null;
let u: (name: string) => WebGLUniformLocation | null = () => null;
let frame = 0, last = 0, paused = false;
const start = performance.now() - 40000;
const raf = (cb: (now: number) => void) => scope.requestAnimationFrame ? scope.requestAnimationFrame(cb) : setTimeout(() => cb(performance.now()), 16) as unknown as number;
const caf = (id: number) => scope.cancelAnimationFrame ? scope.cancelAnimationFrame(id) : clearTimeout(id);
const render = (now: number) => { if (!gl) return; gl.uniform1f(u('t'), (now - start) / 1000); gl.drawArrays(gl.TRIANGLES, 0, 3); };
const tick = (now: number) => { if (now - last >= 15) { last = now; render(now); } frame = paused ? 0 : raf(tick); };
const sync = () => { if (paused) { if (frame) caf(frame); frame = 0; render(performance.now()); } else if (!frame) frame = raf(tick); };
const palette = (theme: 'dark' | 'light') => { if (!gl) return; const p = nebulaPalette[theme]; gl.uniform3fv(u('c2'), p.c2); gl.uniform3fv(u('c3'), p.c3); gl.uniform3fv(u('c4'), p.c4); gl.uniform1f(u('star'), p.star); };
const size = (width: number, height: number) => { if (!gl || !canvas) return; canvas.width = width; canvas.height = height; gl.viewport(0, 0, width, height); gl.uniform2f(u('r'), width, height); };

scope.onmessage = (event: MessageEvent<Message>) => {
  const message = event.data;
  if (message.type === 'init') {
    canvas = message.canvas;
    gl = canvas.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power' }) as WebGLRenderingContext | null;
    if (!gl) { scope.postMessage('fallback'); return; }
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    // Without a GPU every frame is CPU work: the page shows the rendered still of the same sky instead.
    if (/swiftshader|llvmpipe|software|basic render/i.test(renderer)) { gl.getExtension('WEBGL_lose_context')?.loseContext(); scope.postMessage('fallback'); return; }
    const context = gl;
    const compile = (type: number, source: string) => { const shader = context.createShader(type)!; context.shaderSource(shader, source); context.compileShader(shader); return shader; };
    const program = context.createProgram()!;
    context.attachShader(program, compile(context.VERTEX_SHADER, 'attribute vec2 a; void main() { gl_Position = vec4(a, 0., 1.); }'));
    context.attachShader(program, compile(context.FRAGMENT_SHADER, nebulaShader));
    context.linkProgram(program);
    if (!context.getProgramParameter(program, context.LINK_STATUS)) { scope.postMessage('fallback'); return; }
    context.useProgram(program);
    context.bindBuffer(context.ARRAY_BUFFER, context.createBuffer());
    context.bufferData(context.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), context.STATIC_DRAW);
    const attribute = context.getAttribLocation(program, 'a');
    context.enableVertexAttribArray(attribute); context.vertexAttribPointer(attribute, 2, context.FLOAT, false, 0, 0);
    u = name => context.getUniformLocation(program, name);
    canvas.addEventListener('contextlost', () => scope.postMessage('fallback'));
    palette(message.theme); size(message.width, message.height);
    paused = message.paused; render(performance.now()); sync();
    scope.postMessage('ready');
  } else if (message.type === 'size') { size(message.width, message.height); render(performance.now()); }
  else if (message.type === 'theme') { palette(message.theme); render(performance.now()); }
  else if (message.type === 'paused') { paused = message.paused; sync(); }
};
