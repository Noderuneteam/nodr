/**
 * Fixed-window counter per key, in memory. Good enough for one API process;
 * move to Redis before running more than one.
 *
 * Memory is bounded: when the table is full, expired entries are swept, and if
 * it is still full the oldest entry is evicted. A flood of new keys therefore
 * costs the flooder their own buckets, never locks out everyone else.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** Returns true if the request is allowed. */
  take(key: string, now = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (entry) this.hits.delete(key);
      if (this.hits.size >= this.maxKeys) this.sweep(now);
      while (this.hits.size >= this.maxKeys) {
        // Map iterates in insertion order: the first key is the oldest window.
        const oldest = this.hits.keys().next().value as string;
        this.hits.delete(oldest);
      }
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }

  private sweep(now: number): void {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}
