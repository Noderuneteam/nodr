import { useEffect, useRef } from "react";

/** Reads again every `every` milliseconds while the page is being looked at. Null pauses it. */
export function usePolling(
  read: () => Promise<void>,
  every: number | null,
  /** Says whether to go on while the page is in the background. */
  unseen: () => boolean = () => false,
): void {
  const go = useRef(unseen);
  go.current = unseen;
  useEffect(() => {
    if (every === null) return;
    const t = setInterval(() => (!document.hidden || go.current()) && void read(), every);
    return () => clearInterval(t);
  }, [read, every]);
}
