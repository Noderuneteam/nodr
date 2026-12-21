import { useEffect, useRef } from "react";
import type { Job } from "./rentals";

const KEY = "heads-up";
export const HEADS_UP_MINUTES = 10;

export const canNotify = () => typeof window !== "undefined" && "Notification" in window;

export function headsUpOn(): boolean {
  try {
    return canNotify() && Notification.permission === "granted" && localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

function show(title: string, body: string, tag: string): void {
  // The same tag from a second tab replaces the first one instead of adding another.
  const n = new Notification(title, { body, tag, icon: "/apple-touch-icon.png" });
  n.onclick = () => {
    window.focus();
    n.close();
  };
}

/** Asks for permission and shows a first one, so it is clear that they arrive. */
export async function turnOnHeadsUp(): Promise<"on" | "blocked" | "unsupported"> {
  if (!canNotify()) return "unsupported";
  if ((await Notification.requestPermission()) !== "granted") return "blocked";
  try {
    show("Noderune will tell you here", "Keep the tab open while your machine runs.", "noderune-hello");
    localStorage.setItem(KEY, "on");
    return "on";
  } catch {
    // Some phones have notifications for installed apps only.
    return "unsupported";
  }
}
export function turnOffHeadsUp(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // It was never on.
  }
}

export type Moment = "running" | "ending" | "ended";

/** What happened between two looks at the same rental. */
export function momentOf(before: Job | undefined, now: Job | undefined): "running" | "ended" | null {
  if (!before || !now || before.id !== now.id) return null;
  const starting = before.status === "queued" || before.status === "launching";
  if (starting && now.status === "running") return "running";
  const over = (j: Job) => j.status === "stopped" || j.status === "failed";
  return !over(before) && over(now) && now.stopReason !== "user" ? "ended" : null;
}
/** A rental that is short from the start needs no warning that it is short. */
export const endsSoon = (j: Job, now: number) =>
  j.status === "running" &&
  j.endsAt !== null &&
  j.minutes > 2 * HEADS_UP_MINUTES &&
  Date.parse(j.endsAt) - now <= HEADS_UP_MINUTES * 60_000 &&
  Date.parse(j.endsAt) > now;

/** Puts a word before the tab's title until somebody looks at the tab. */
function markTab(word: string): void {
  if (!document.hidden) return;
  const title = document.title.replace(/^\([^)]*\) /, "");
  document.title = `(${word}) ${title}`;
  document.addEventListener("visibilitychange", () => (document.title = title), { once: true });
}

/** Tells the renter when the machine runs, when it is about to end and when it ended by itself. */
export function useHeadsUp(jobs: Job[], name: (j: Job) => string): void {
  const last = useRef<Job | undefined>(undefined);
  const warned = useRef("");
  const label = useRef(name);
  label.current = name;

  const open = jobs.find((j) => j.status !== "stopped" && j.status !== "failed");
  const now = jobs.find((j) => j.id === last.current?.id) ?? open;
  const say = (m: Moment, j: Job) => {
    const [title, body, word] = {
      running: ["Your machine is running", `${label.current(j)}. The clock has started.`, "running"],
      ending: [
        `${HEADS_UP_MINUTES} minutes left`,
        `${label.current(j)}. Save your files or extend it.`,
        "ends soon",
      ],
      ended: ["Your machine has stopped", `${label.current(j)}. Its page says why.`, "stopped"],
    }[m] as [string, string, string];
    markTab(word);
    if (!headsUpOn()) return;
    try {
      show(title, body, `noderune-${j.id}-${m}`);
    } catch {
      // The tab's title has said it.
    }
  };

  useEffect(() => {
    const m = momentOf(last.current, now);
    if (m && now) say(m, now);
    last.current = open ?? now;
  });
  useEffect(() => {
    if (!open?.endsAt) return;
    const look = () => {
      // An extended rental ends at another time, and is worth another warning.
      const mark = `${open.id} ${open.endsAt}`;
      if (warned.current === mark || !endsSoon(open, Date.now())) return;
      warned.current = mark;
      say("ending", open);
    };
    look();
    const t = setInterval(look, 20_000);
    return () => clearInterval(t);
  }, [open]);
}
