import { weave, type Look, type Threads } from "./threads";

export type Theme = "night" | "dawn";
type Inks = [string, string, string];

/** Like a set of banknotes: every tool has its own inks. Red, amber and green answers stay out of it. */
const INKS: Record<Theme, Record<string, Inks>> = {
  night: {
    check: ["#ff6a3d", "#ff4f93", "#b58cff"],
    list: ["#d8f24a", "#5fe08a", "#35c9c1"],
    ai: ["#6fc3ff", "#8a8cff", "#f08cff"],
    privacy: ["#ff86b8", "#ffb07a", "#ffe27a"],
    machines: ["#ffb52e", "#ffe08a", "#7fe6c4"],
    agents: ["#7fe6c4", "#6fc3ff", "#d8f24a"],
  },
  dawn: {
    check: ["#c4381a", "#b01a5e", "#5b3bb0"],
    list: ["#6b7a00", "#137a45", "#0b6e78"],
    ai: ["#1257a8", "#3a35b0", "#8a2a9c"],
    privacy: ["#b02560", "#b0521a", "#8a6a00"],
    machines: ["#9a5c00", "#7a6a10", "#0e7a5c"],
    agents: ["#0e7a5c", "#1257a8", "#6b7a00"],
  },
};
const PAGE: Record<Theme, string> = { night: "#000000", dawn: "#f1f2ef" };

export const theme = (): Theme => (document.documentElement.dataset["theme"] === "dawn" ? "dawn" : "night");
export const inksOf = (name: string): Inks => INKS[theme()][name] ?? INKS[theme()]["check"]!;

const look = (): Look => ({
  inks: inksOf,
  grey: theme() === "dawn" ? "#777b78" : "#8f8f94",
  paper: PAGE[theme()],
  rest: theme() === "dawn" ? 0.6 : 0.5,
});

let threads: Threads | null = null;

/** Draws the page's threads, if the page has any place for them. */
export function openThreads() {
  const slots = [...document.querySelectorAll<HTMLElement>("[data-plate]")];
  const canvas = document.querySelector<HTMLCanvasElement>("#threads");
  if (!canvas || slots.length === 0) return;
  threads = weave(canvas, slots, look());
  if (threads) canvas.classList.add("ready");
}

export function setTheme(next: Theme) {
  document.documentElement.dataset["theme"] = next;
  threads?.paint(look());
  dispatchEvent(new Event("themechange"));
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", PAGE[next]);
  try {
    localStorage.setItem("theme", next);
  } catch {
    // Private windows may refuse storage; the choice then lasts for this page only.
  }
}
