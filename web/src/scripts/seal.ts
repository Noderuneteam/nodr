const LINES = 30;
const STEPS = 420;

/** Twelve numbers between 0 and 1 from any text, the same ones every time. */
export function bytesOf(text: string): number[] {
  let h = 0x811c9dc5;
  const out: number[] = [];
  for (let i = 0; i < 12; i++) {
    for (let j = 0; j < text.length; j++) h = Math.imul(h ^ text.charCodeAt(j), 0x01000193) >>> 0;
    h = Math.imul(h ^ (h >>> 13) ^ i, 0x5bd1e995) >>> 0;
    out.push(((h >>> 11) & 255) / 255);
  }
  return out;
}

/**
 * Draws a rosette woven from the bytes of a text, once, in the canvas's own text colour.
 * `torn` pulls the threads out of line, the way a bad print looks. Returns a way to stop.
 */
export function drawSeal(canvas: HTMLCanvasElement, of: string, torn = 0): () => void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => undefined;
  const b = bytesOf(of);
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const size = Math.round(canvas.clientWidth * Math.min(devicePixelRatio || 1, 2)) || 320;
  canvas.width = canvas.height = size;
  const bands = [0, 1, 2].map((i) => ({
    lobes: (4 + Math.floor(b[i]! * 6)) * (i + 1),
    mid: [0.24, 0.52, 0.8][i]!,
    deep: 0.1 + b[i + 3]! * 0.07,
    second: b[i + 6]! * Math.PI * 2,
  }));
  const draw = (grown: number) => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, size, size);
    ctx.translate(size / 2, size / 2);
    ctx.strokeStyle = getComputedStyle(canvas).color;
    ctx.lineWidth = Math.max(0.7, size / 420);
    for (let j = 0; j < LINES; j++) {
      const band = bands[j % 3]!;
      const phase = (Math.floor(j / 3) / (LINES / 3)) * Math.PI * 2;
      const upTo = Math.min(1, Math.max(0, grown * 1.5 - (j / LINES) * 0.5)) * STEPS;
      ctx.globalAlpha = 0.55 + 0.45 * ((j * 0.618) % 1);
      ctx.beginPath();
      for (let i = 0; i <= upTo; i++) {
        const a = (i / STEPS) * Math.PI * 2;
        const tear =
          torn && Math.sin(a * 3 + b[9]! * 6) > 0.55
            ? torn * 0.16 * Math.sin(a * 31 + j * 2.4) * (band.mid + 0.2)
            : 0;
        const r =
          (band.mid +
            band.deep * Math.sin(band.lobes * a + phase) +
            band.deep * 0.4 * Math.sin(band.lobes * 2 * a - phase * 2 + band.second) +
            tear) *
          size *
          (torn ? 0.42 : 0.49);
        const x = r * Math.cos(a - Math.PI / 2);
        const y = r * Math.sin(a - Math.PI / 2);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
      ctx.stroke();
    }
  };
  let frame = 0;
  let start = 0;
  let done = still;
  const tick = (now: number) => {
    start ||= now;
    const k = Math.min(1, (now - start) / 1500);
    draw(1 - (1 - k) ** 3);
    done = k === 1;
    if (!done) frame = requestAnimationFrame(tick);
  };
  if (still) draw(1);
  const io = new IntersectionObserver(([e]) => {
    if (!e?.isIntersecting) return;
    io.disconnect();
    if (!done) frame = requestAnimationFrame(tick);
  });
  io.observe(canvas);
  const recolour = () => done && draw(1);
  addEventListener("themechange", recolour);
  return () => {
    cancelAnimationFrame(frame);
    io.disconnect();
    removeEventListener("themechange", recolour);
  };
}
