import { bytesOf } from "./seal";

/**
 * One set of threads, engraved the way banknotes are, that re-weaves itself as the page scrolls.
 * Every element with data-plate asks for a shape at its own place on the page; between two of them
 * the same threads fly across and become the next shape. At rest they are grey. A lamp (the pointer,
 * or a slow drift when there is none) makes the ink under it glow.
 */

const COMMON = `
precision highp float;
uniform float uTime, uFrom, uTo, uMix, uBorn, uPx, uReach;
uniform vec2 uRes, uLamp;
uniform vec3 uA, uB; // centre and radius of each shape, in pixels from the middle of the screen
uniform float uByte[12];
const float TAU = 6.2831853;

// A scattered value for a cell of the grid. Whole numbers below 251 only, so every graphics chip agrees on it.
float hash(vec2 cell) {
  vec2 c = mod(cell, 251.);
  float n = mod(c.x * 83. + c.y * 57. + 19., 251.);
  n = mod(n * n + c.y * 31. + 7., 251.);
  n = mod(n * n + c.x * 11. + 3., 251.);
  return n / 251.;
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
`;

const VERT = `
attribute vec3 a; // along the line, which line, which side of the ribbon
uniform float uFill;
varying float vSide, vWeight, vInk;
varying vec2 vAt;
${COMMON}

float bytes(float i) {
  for (int n = 0; n < 12; n++) if (float(n) == i) return uByte[n];
  return 0.;
}

// Four braided bands. The number of lobes and their depth come from the bytes of whatever is drawn.
vec3 rosette(float u, float k) {
  float band = floor(k * 4.), j = fract(k * 4.);
  float b0 = bytes(band * 2.), b1 = bytes(band * 2. + 1.), b2 = bytes(8. + band);
  float lobes = floor(mix(5., 9., b0)) * (band + 1.) ;
  float at = u * TAU, phase = j * TAU;
  float mid = mix(.2, .86, band / 3.), deep = mix(.09, .19, b1) * mix(.75, 1.1, band / 3.);
  float turn = uTime * (mod(band, 2.) < .5 ? .05 : -.04);
  float r = mid + deep * sin(lobes * at + phase + turn * lobes) + deep * .42 * sin(lobes * 2. * at - phase * 2. + b2 * TAU);
  r *= mix(.82, 1., uBorn);
  float w = .34 + .5 * abs(cos(phase * .5 + lobes * at * .5));
  return vec3(r * cos(at + turn), r * sin(at + turn), w);
}

// A whorl, like the pad of a finger.
vec3 whorl(float u, float k) {
  float at = u * TAU, r = pow(k, .86) * 1.12 + .012;
  vec2 p = vec2(cos(at), sin(at)) * r;
  p.y *= 1.24;
  float far = smoothstep(.05, .9, r);
  p += far * .34 * (vec2(noise(p * 1.35 + 7.), noise(p * 1.35 + 31.)) - .5);
  p += far * .05 * vec2(sin(p.y * 5. + uTime * .25), cos(p.x * 4. - uTime * .2));
  float twist = .95 * exp(-r * 2.6) + uTime * .015;
  p = mat2(cos(twist), -sin(twist), sin(twist), cos(twist)) * p;
  p.x *= mix(1., .9, smoothstep(0., -1.2, p.y));
  float gap = smoothstep(.17, .3, noise(vec2(at * 5. * (.3 + r * 3.), k * 190.)));
  float edge = 1. - smoothstep(.86, 1.14, length(p * vec2(1.12, .84)));
  return vec3(p, gap * edge * (.5 + .5 * noise(p * 4. + 3.)));
}

// A person nobody can recognise: head, neck and shoulders, cut into slices.
vec3 portrait(float u, float k) {
  float y = mix(-1.02, 1.0, k), x = mix(-1.12, 1.12, u);
  float turn = .28 * sin(uTime * .22) + clamp((uLamp.x - uB.x) / uRes.y, -1., 1.) * .3;
  // Half-width of the figure at this height.
  float skull = .40 * sqrt(max(0., 1. - pow((y - .36) / .52, 2.))) * mix(.86, 1.04, smoothstep(-.1, .55, y));
  float neck = .19 + .05 * smoothstep(-.12, -.4, y);
  float body = .94 * sqrt(max(0., 1. - pow((y + 1.12) / .78, 2.)));
  float half_ = skull;
  if (y < .02) half_ = max(half_, neck * smoothstep(.06, -.02, y));
  half_ = max(half_, body * smoothstep(-.3, -.5, y) + neck * step(y, -.3) * (1. - smoothstep(-.3, -.5, y)));
  float s = clamp(x / max(half_, 1e-3), -1., 1.), inside = step(abs(x), half_);
  float z = sqrt(max(0., 1. - s * s));
  float depth = z * half_;
  // Brow, nose and chin, only as deep as a shadow.
  float fx = s * half_ - turn * .5 * z * half_;
  float nose = exp(-pow(fx / .055, 2.)) * smoothstep(.46, .2, y) * smoothstep(.12, .17, y);
  float brow = exp(-pow((y - .44) / .05, 2.)) * exp(-pow(fx / .22, 2.));
  float eyes = exp(-pow((y - .345) / .045, 2.)) * (exp(-pow((abs(fx) - .13) / .06, 2.)));
  float lips = exp(-pow((y - .02) / .028, 2.)) * exp(-pow(fx / .085, 2.));
  depth += (nose * .13 + brow * .04 - eyes * .06 + lips * .03) * step(-.2, y);
  vec3 n = normalize(vec3(s + (nose * sign(fx) * -.5), (y - .2) * .35 + brow * .5 - lips * .7, z + .12));
  float light = clamp(dot(n, normalize(vec3(-.62, .42, .62))), 0., 1.);
  float shade = 1. - light;
  shade = clamp(shade + eyes * .5 + nose * .12, 0., 1.);
  float sy = y - depth * .34;
  float back = (.2 + .1 * sin(x * 16. + k * 60. + uTime * .3)) * smoothstep(1.1, .62, abs(x)) * smoothstep(1., .7, y) - .02;
  return vec3(x, sy + (1. - inside) * .012 * sin(x * 22. + k * 40.), mix(back, .16 + .92 * (1. - shade), inside));
}

// One line becomes many that never meet again.
vec3 fan(float u, float k) {
  float x = mix(-1.75, 1.75, u), c = k * 2. - 1.;
  float open = smoothstep(-.95, 1.5, x);
  float lane = floor(k * 9.), in_ = fract(k * 9.) * 2. - 1.;
  float target = ((lane + .5) / 9. * 2. - 1.);
  float y = target * open * 1.12;
  float coil = .2 * sin(x * 6.5 + lane * 1.7 + in_ * 3.14 - uTime * .5) * mix(.5, .34, open);
  y += coil * mix(.9, 1., open) * mix(1., .62, smoothstep(.1, 1.6, x));
  y += .05 * sin(x * 2. + uTime * .3) * (1. - open);
  return vec3(x, y, (.26 + .62 * abs(cos(x * 3.25 + lane * .85 + in_ * 1.57 - uTime * .25))) * smoothstep(1.72, 1.1, x) * smoothstep(-1.75, -1.4, x));
}

// Racks in a hall: lines of latitude over blocks, near rows hiding far ones.
vec3 racks(float u, float k) {
  float z = mix(7.2, 1.15, k), x = (u * 2. - 1.) * (z * .95 + .5);
  vec2 cell = vec2(floor(x / .62), floor(z / .74)), in_ = vec2(fract(x / .62), fract(z / .74));
  float tall = hash(cell + 11.);
  float busy = .5 + .5 * sin(uTime * .5 + tall * 40.);
  float wall = smoothstep(.1, .13, in_.x) * smoothstep(.9, .87, in_.x) * smoothstep(.1, .16, in_.y) * smoothstep(.92, .86, in_.y);
  float aisle = step(.62, abs(x + .1));
  float h = wall * aisle * (.45 + tall * .8) ;
  float px = x / z * 1.75, py = (h - 1.28) / z * 1.75 + .52;
  float lit = step(.5, fract(in_.x * 5.)) * wall;
  return vec3(px, py, mix(.2, .4 + .6 * lit * busy, wall * aisle) * smoothstep(7.4, 4.5, z) + .05);
}

// Ruled lines across the whole page, with one swell moving through them.
vec3 ruled(float u, float k) {
  float x = mix(-2.3, 2.3, u), y = mix(-1.15, 1.15, k);
  float swell = exp(-pow((x - 1.5 * sin(uTime * .16)) / .75, 2.));
  y += swell * .16 * sin(k * 12.56 + x * 3. - uTime * .4) + .015 * sin(x * 5. + k * 22. + uTime * .3);
  return vec3(x, y, .12 + .5 * swell);
}

vec3 shape(float which, float u, float k) {
  if (which < .5) return rosette(u, k);
  if (which < 1.5) return whorl(u, k);
  if (which < 2.5) return portrait(u, k);
  if (which < 3.5) return fan(u, k);
  if (which < 4.5) return racks(u, k);
  return ruled(u, k);
}
vec3 at(float u, float k) {
  vec3 p = vec3(0.), q = vec3(0.);
  // The threads let go one after another, not all at once.
  float m = smoothstep(0., 1., clamp(uMix * 1.7 - k * .7, 0., 1.));
  if (m < 1.) { p = shape(uFrom, u, k); p.xy = p.xy * uA.z + uA.xy; }
  if (m > 0.) { q = shape(uTo, u, k); q.xy = q.xy * uB.z + uB.xy; }
  vec3 r = mix(p, q, m);
  float loose = m * (1. - m) * 4.;
  r.y += loose * uRes.y * .05 * sin(u * 9. + k * 14. + uTime);
  return r;
}

void main() {
  float e = .001;
  vec3 p = at(a.x, a.y), q = at(a.x + e, a.y), o = at(a.x - e, a.y);
  vec2 dir = q.xy - o.xy;
  vec2 normal = dir / max(length(dir), 1e-4);
  normal = vec2(-normal.y, normal.x);
  vec2 here = p.xy;
  float lamp = 1. - smoothstep(0., uReach, length(here - uLamp) / uRes.y);
  float wide = mix(.55, 1.75, p.z) * uPx * (1. + lamp * .35);
  float grow = smoothstep(0., 1., uBorn * 2.2 - a.y * 1.2);
  if (uFill > .5) here = vec2(here.x, a.z > 0. ? here.y : here.y - uRes.y);
  else here += normal * a.z * (wide * .5 + 1.);
  vSide = a.z * (wide * .5 + 1.);
  vWeight = p.z * grow;
  vInk = wide;
  vAt = here;
  gl_Position = vec4(here / (.5 * uRes), 0., 1.);
}`;

const FRAG = `
precision highp float;
uniform vec3 uInkA, uInkB, uInkC, uGrey, uPaper;
uniform float uFill, uFill2, uReach, uRest, uShow;
uniform vec2 uRes, uLamp;
uniform float uTime;
varying float vSide, vWeight, vInk;
varying vec2 vAt;
void main() {
  if (uFill > .5) { gl_FragColor = vec4(uPaper, 1.) * uFill2; return; }
  float line = clamp(vInk * .5 + .5 - abs(vSide), 0., 1.);
  float d = length(vAt - uLamp) / uRes.y;
  float lamp = 1. - smoothstep(uReach * .12, uReach, d);
  // Split fountain: neighbouring inks run into each other across the plate.
  float run = .5 + .5 * sin(vAt.x / uRes.y * 2.6 + vAt.y / uRes.y * 1.5 + uTime * .12);
  vec3 ink = run < .5 ? mix(uInkA, uInkB, run * 2.) : mix(uInkB, uInkC, run * 2. - 1.);
  vec3 colour = mix(uGrey, ink, lamp);
  float a = line * smoothstep(.0, .2, vWeight) * mix(uRest * (.45 + .55 * vWeight), 1., lamp);
  gl_FragColor = vec4(colour, 1.) * a * uShow;
}`;

export type Plate = "rosette" | "whorl" | "portrait" | "fan" | "racks" | "ruled";
const PLATES: Plate[] = ["rosette", "whorl", "portrait", "fan", "racks", "ruled"];
const RACKS = PLATES.indexOf("racks");

export interface Look {
  /** Three neighbouring inks for a plate, which run into each other. */
  inks: (name: string) => [string, string, string];
  grey: string;
  paper: string;
  /** How visible the threads are away from the lamp. */
  rest: number;
}

export interface Threads {
  paint(look: Look): void;
  destroy(): void;
}

interface Stop {
  el: HTMLElement;
  plate: number;
  inks: string;
  size: number;
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const mix = (a: number, b: number, k: number) => a + (b - a) * k;
const ease = (a: number, b: number, v: number) => {
  const k = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return k * k * (3 - 2 * k);
};

/** Returns null when WebGL is missing; the page then keeps its plain background. */
export function weave(canvas: HTMLCanvasElement, slots: HTMLElement[], first: Look): Threads | null {
  const gl = canvas.getContext("webgl", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    powerPreference: "low-power",
  });
  const program = gl?.createProgram();
  if (!gl || !program) return null;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERT],
    [gl.FRAGMENT_SHADER, FRAG],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (import.meta.env.DEV && !gl.getShaderParameter(shader, gl.COMPILE_STATUS))
      console.error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
  }
  gl.bindAttribLocation(program, 0, "a");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);

  const small = innerWidth < 700;
  const points = small ? 460 : 760;
  const rows = small ? 64 : 104;
  const strip = points * 2;
  const data = new Float32Array(rows * strip * 3);
  let n = 0;
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < points; i++)
      for (const side of [1, -1]) {
        data[n++] = i / (points - 1);
        data[n++] = (j + 0.5) / rows;
        data[n++] = side;
      }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const found = new Map<string, WebGLUniformLocation | null>();
  const u = (name: string) => {
    if (!found.has(name)) found.set(name, gl.getUniformLocation(program, name));
    return found.get(name) ?? null;
  };
  const stops: Stop[] = slots.map((el) => ({
    el,
    plate: Math.max(0, PLATES.indexOf(el.dataset["plate"] as Plate)),
    inks: el.dataset["inks"] ?? "check",
    size: Number(el.dataset["size"] ?? 1),
  }));
  const REACH = small ? 0.42 : 0.5;
  gl.uniform1f(u("uReach"), REACH);
  gl.uniform1fv(u("uByte[0]"), new Float32Array(bytesOf("One bad click shouldn’t work twice.")));

  let look = first;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let time = 20;
  let born = still.matches ? 1 : 0;
  let last = 0;
  let frame = 0;
  let lamp: { x: number; y: number } | null = null;
  let aim: { x: number; y: number; at: number } | null = null;
  let step = 1;
  let slow = 0;
  let lastTop = -1;

  /** Which two shapes the visitor is between, how far along, and where each of them is. */
  const where = () => {
    const w = innerWidth;
    const h = innerHeight;
    const at = stops.map((s) => {
      const r = s.el.getBoundingClientRect();
      return {
        s,
        x: r.left + r.width / 2 - w / 2,
        y: h / 2 - (r.top + r.height / 2),
        r: (Math.min(r.width, r.height) / 2) * s.size,
        top: r.top,
        bottom: r.bottom,
      };
    });
    let i = 0;
    while (i < at.length - 1 && at[i + 1]!.y >= 0) i++;
    const a = at[i]!;
    const b = at[i + 1] ?? a;
    const gone = a === b ? 0 : Math.min(1, Math.max(0, a.y / Math.max(1, a.y - b.y)));
    const k = still.matches ? (gone > 0.5 ? 1 : 0) : ease(0.22, 0.78, gone);
    const near = (o: (typeof at)[number]) =>
      ease(
        0,
        0.35,
        (Math.min(o.bottom, h) - Math.max(o.top, 0)) / Math.min(h, Math.max(1, o.bottom - o.top)),
      );
    const apart = Math.abs(a.y - b.y) > h * 1.9;
    // Far-apart shapes never cross the page: each fades where it stands.
    if (apart)
      return near(a) >= near(b) ? { a, b: a, k: 0, show: near(a) } : { a: b, b, k: 0, show: near(b) };
    // On a phone the threads travel behind the text, so they dim on the way.
    const dim = small ? 1 - 0.75 * Math.sin(Math.PI * k) : 1;
    return { a, b, k, show: Math.max(near(a), near(b)) * dim };
  };

  const draw = () => {
    const dpr = Math.min(devicePixelRatio || 1, small ? 2 : 1.75);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const { a, b, k, show } = where();
    canvas.style.visibility = show < 0.01 ? "hidden" : "";
    if (show < 0.01) return;
    const spot = { x: mix(a.x, b.x, k), y: mix(a.y, b.y, k), r: mix(a.r, b.r, k) };
    // With no pointer the lamp wanders over the art by itself.
    const drift = {
      x: spot.x + Math.cos(time * 0.31) * spot.r * 0.6,
      y: spot.y + Math.sin(time * 0.47) * spot.r * 0.45,
    };
    const pull = aim ? 0.13 : 0.03;
    const goal = aim ?? drift;
    lamp = lamp && !still.matches ? { x: mix(lamp.x, goal.x, pull), y: mix(lamp.y, goal.y, pull) } : drift;

    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(u("uRes"), w, h);
    gl.uniform1f(u("uPx"), dpr);
    gl.uniform1f(u("uTime"), time);
    gl.uniform1f(u("uBorn"), born);
    gl.uniform1f(u("uShow"), show);
    gl.uniform1f(u("uMix"), k);
    gl.uniform1f(u("uFrom"), a.s.plate);
    gl.uniform1f(u("uTo"), b.s.plate);
    gl.uniform3f(u("uA"), a.x * dpr, a.y * dpr, a.r * dpr);
    gl.uniform3f(u("uB"), b.x * dpr, b.y * dpr, b.r * dpr);
    gl.uniform2f(u("uLamp"), lamp.x * dpr, lamp.y * dpr);
    const from = look.inks(a.s.inks).map(rgb);
    const to = look.inks(b.s.inks).map(rgb);
    ["uInkA", "uInkB", "uInkC"].forEach((name, i) =>
      gl.uniform3fv(
        u(name),
        from[i]!.map((v, c) => mix(v, to[i]![c]!, k)),
      ),
    );
    gl.uniform3fv(u("uGrey"), rgb(look.grey));
    gl.uniform3fv(u("uPaper"), rgb(look.paper));
    gl.uniform1f(u("uRest"), look.rest);
    // Racks stand in front of each other, so each row first covers what is behind it.
    const solid = Math.max(
      a.s.plate === RACKS ? 1 - ease(0, 0.35, k) : 0,
      b.s.plate === RACKS ? ease(0.65, 1, k) : 0,
    );
    gl.uniform1f(u("uFill2"), solid * show);
    gl.uniform1f(u("uFill"), 0);
    for (let j = 0; j < rows; j += step) {
      if (solid > 0.01) {
        gl.uniform1f(u("uFill"), 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, j * strip, strip);
        gl.uniform1f(u("uFill"), 0);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, j * strip, strip);
    }
  };

  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    const dt = now - last;
    last = now;
    time += Math.min(dt, 50) / 1000;
    born += (1 - born) * (1 - Math.exp(-Math.min(dt, 50) / 700));
    if (aim && now - aim.at > 5000) aim = null;
    // A weak graphics chip gets half the threads instead of a slow page.
    slow = dt > 30 && dt < 400 ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 30 && step < 3) {
      step += 1;
      slow = 0;
    }
    draw();
  };
  const update = () => {
    cancelAnimationFrame(frame);
    if (still.matches) draw();
    else if (!document.hidden) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
  };
  const quiet = () => {
    if (still.matches && scrollY !== lastTop) {
      lastTop = scrollY;
      requestAnimationFrame(draw);
    }
  };
  const move = (e: PointerEvent) => {
    aim = { x: e.clientX - innerWidth / 2, y: innerHeight / 2 - e.clientY, at: performance.now() };
  };
  addEventListener("pointermove", move, { passive: true });
  addEventListener("pointerdown", move, { passive: true });
  addEventListener("scroll", quiet, { passive: true });
  addEventListener("resize", update);
  document.addEventListener("visibilitychange", update);
  still.addEventListener("change", update);
  update();

  return {
    paint(next) {
      look = next;
      if (still.matches) draw();
    },
    destroy() {
      cancelAnimationFrame(frame);
      removeEventListener("pointermove", move);
      removeEventListener("pointerdown", move);
      removeEventListener("scroll", quiet);
      removeEventListener("resize", update);
      document.removeEventListener("visibilitychange", update);
      still.removeEventListener("change", update);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
