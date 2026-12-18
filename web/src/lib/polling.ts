import { useEffect } from "react";

/** Reads again every `every` milliseconds while the page is being looked at. Null pauses it. */
export function usePolling(read: () => Promise<void>, every: number | null): void {
  useEffect(() => {
    if (every === null) return;
    const t = setInterval(() => !document.hidden && void read(), every);
    return () => clearInterval(t);
  }, [read, every]);
}
