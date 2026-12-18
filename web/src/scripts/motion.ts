/**
 * Motion that explains the page: headlines rise, the AI's papers are inspected, lists arrive in
 * reading order. Nothing here hides content: without this script the page is simply still.
 */
const OUT = "cubic-bezier(0.23, 1, 0.32, 1)";

/** Runs once, when a good part of the element can be seen. */
function whenSeen(el: Element, run: () => void, threshold = 0.35) {
  const io = new IntersectionObserver(
    ([e]) => {
      if (!e?.isIntersecting) return;
      io.disconnect();
      run();
    },
    { threshold },
  );
  io.observe(el);
}

/** A headline rises line by line out of a hidden edge. It is put back as plain text afterwards. */
function raise(heading: HTMLElement) {
  const text = heading.textContent?.trim() ?? "";
  // Find the line breaks of the finished headline first, so moving it never reflows the page.
  const words = text
    .split(/\s+/)
    .map((word) => Object.assign(document.createElement("span"), { textContent: word }));
  heading.replaceChildren(...words.flatMap((w, i) => (i ? [" ", w] : [w])));
  const lines: string[][] = [];
  let top = -Infinity;
  for (const w of words) {
    if (Math.abs(w.offsetTop - top) > 4) lines.push([]);
    top = w.offsetTop;
    lines.at(-1)!.push(w.textContent ?? "");
  }
  const rows = lines.map((line) => {
    const row = Object.assign(document.createElement("span"), { className: "row" });
    row.append(Object.assign(document.createElement("span"), { textContent: line.join(" ") }));
    return row;
  });
  heading.replaceChildren(...rows.flatMap((r, i) => (i ? [" ", r] : [r])));
  delete heading.dataset["rises"];
  const moves = rows.map((row, i) =>
    row.firstElementChild!.animate([{ transform: "translateY(108%) rotate(2deg)" }, { transform: "none" }], {
      duration: 1100,
      delay: i * 95,
      easing: OUT,
      fill: "backwards",
    }),
  );
  void Promise.allSettled(moves.map((a) => a.finished)).then(() => (heading.textContent = text));
}

/** The fingerprint resolves from noise, left to right, like a reader scanning it. */
function decode(el: HTMLElement) {
  const start = performance.now();
  const tick = (now: number) => {
    const k = Math.min(1, (now - start) / 1500);
    // Read each frame: the live fingerprint may arrive while this runs.
    const full = el.dataset["full"] ?? "";
    const done = Math.floor(k * full.length);
    let noise = "";
    for (let i = done; i < full.length; i++) noise += "0123456789abcdef"[(Math.random() * 16) | 0];
    el.textContent = full.slice(0, done) + noise;
    if (k < 1) requestAnimationFrame(tick);
    else delete el.dataset["full"];
  };
  requestAnimationFrame(tick);
}

/** The passport turns towards the pointer and settles back, with a little weight. */
function tilt(card: HTMLElement) {
  if (!matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  let aim = [0, 0];
  let pos = [0, 0];
  let vel = [0, 0];
  let frame = 0;
  const tick = () => {
    vel = vel.map((v, i) => (v + (aim[i]! - pos[i]!) * 0.06) * 0.82);
    pos = pos.map((p, i) => p + vel[i]!);
    card.style.transform = `perspective(60rem) rotateX(${pos[1]!.toFixed(2)}deg) rotateY(${pos[0]!.toFixed(2)}deg)`;
    const moving = vel.some((v) => Math.abs(v) > 0.004) || pos.some((p, i) => Math.abs(p - aim[i]!) > 0.01);
    frame = moving ? requestAnimationFrame(tick) : 0;
  };
  const to = (x: number, y: number) => {
    aim = [x, y];
    if (!frame) frame = requestAnimationFrame(tick);
  };
  card.addEventListener("pointermove", (e) => {
    const r = card.getBoundingClientRect();
    to(((e.clientX - r.left) / r.width - 0.5) * 16, (0.5 - (e.clientY - r.top) / r.height) * 12);
  });
  card.addEventListener("pointerleave", () => to(0, 0));
}

export function startMotion() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  document.documentElement.classList.add("motion");
  const below = (el: Element) => el.getBoundingClientRect().top > innerHeight * 0.9;

  document.querySelectorAll<HTMLElement>(".rest h2").forEach((h) => {
    if (!below(h) || h.closest(".story")) return;
    h.dataset["rises"] = "";
    whenSeen(h, () => raise(h), 0.2);
  });
  document
    .querySelectorAll<HTMLElement>(".relay, .passport, .rates, .compare table, .waits")
    .forEach((el) => {
      if (!below(el)) return;
      el.dataset["wait"] = "";
      whenSeen(el, () => delete el.dataset["wait"], 0.25);
    });
  // The sample answer plays when it is reached. Answers to real checks are never held back.
  const sample = document.querySelector<HTMLElement>(".specimen");
  if (sample && below(sample.querySelector(".verdict") ?? sample)) {
    // Marked on the island around it: React owns the sample itself and may not have taken over yet.
    const holder = sample.closest<HTMLElement>("astro-island") ?? sample;
    holder.dataset["wait"] = "";
    whenSeen(sample, () => delete holder.dataset["wait"], 0.2);
  }
  const card = document.querySelector<HTMLElement>(".passport");
  const print = card?.querySelector<HTMLElement>(".mrz");
  if (card && print) {
    tilt(card);
    whenSeen(
      card,
      () => {
        print.dataset["full"] = print.textContent?.trim() ?? "";
        decode(print);
      },
      0.5,
    );
  }
}

/** Switches light like a drop spreading from the button that was pressed. */
export function spreadFrom(button: HTMLElement, change: () => void) {
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches)
    return change();
  const r = button.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  // Crossing to another page fades; changing the light spreads. This class tells them apart.
  document.documentElement.classList.add("switching");
  const transition = document.startViewTransition(change);
  const settle = () => document.documentElement.classList.remove("switching");
  void transition.finished.then(settle, settle);
  void transition.ready.then(
    () =>
      document.documentElement.animate(
        { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${far}px at ${x}px ${y}px)`] },
        {
          duration: 700,
          easing: "cubic-bezier(0.77, 0, 0.175, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      ),
    () => undefined, // Skipped, for example in a hidden tab. The theme has changed anyway.
  );
}
