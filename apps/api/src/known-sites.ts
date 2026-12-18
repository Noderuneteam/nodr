import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

/**
 * Phishing sites other people already found: MetaMask's public eth-phishing-detect list
 * (https://github.com/MetaMask/eth-phishing-detect, DBAD licence). Kept apart from our own
 * threat list, which holds only what our users reported and a person confirmed.
 *
 * The whole list lives in memory, so a pasted link is never sent to anyone. A copy ships
 * with the code: without network the check still runs, on an older list.
 */
export const KNOWN_SITES_URL =
  "https://raw.githubusercontent.com/MetaMask/eth-phishing-detect/main/src/config.json";
const REFRESH_MS = 6 * 60 * 60 * 1000;
const MAX_BYTES = 32 * 1024 * 1024;

const feed = z.object({ blacklist: z.array(z.string()).min(1), whitelist: z.array(z.string()) });
const snapshot = feed.extend({ fetchedAt: z.string().datetime() });

export interface KnownSitesInfo {
  sites: number;
  /** How many of them carry Robinhood's name. */
  namingRobinhood: number;
  updatedAt: string;
}

export class KnownSites {
  private blocked = new Set<string>();
  private allowed = new Set<string>();
  private naming = 0;
  private updatedAt = new Date(0);
  private etag: string | null = null;

  constructor(first: { blacklist: string[]; whitelist: string[]; fetchedAt: string }) {
    this.replace(first.blacklist, first.whitelist, new Date(first.fetchedAt));
  }

  static shipped(): KnownSites {
    return new KnownSites(
      snapshot.parse(
        JSON.parse(
          gunzipSync(readFileSync(new URL("../data/known-phishing.json.gz", import.meta.url))).toString(
            "utf8",
          ),
        ),
      ),
    );
  }

  private replace(blacklist: string[], whitelist: string[], at: Date): void {
    this.blocked = new Set(blacklist.map((d) => d.trim().toLowerCase()).filter((d) => d.includes(".")));
    this.allowed = new Set(whitelist.map((d) => d.trim().toLowerCase()));
    this.naming = [...this.blocked].filter((d) => d.includes("robinhood")).length;
    this.updatedAt = at;
  }

  /** The listed site `host` is, or belongs to. The closest name wins, so a site cleared by name is not caught by its parent. */
  find(host: string): string | null {
    const parts = host.toLowerCase().split(".");
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts.slice(i).join(".");
      if (this.allowed.has(name)) return null;
      if (this.blocked.has(name)) return name;
    }
    return null;
  }

  info(): KnownSitesInfo {
    return {
      sites: this.blocked.size,
      namingRobinhood: this.naming,
      updatedAt: this.updatedAt.toISOString(),
    };
  }

  /** Fetch the current list. Throws, and keeps the old one, when the answer is not plausibly that list. */
  async refresh(get: typeof fetch = fetch): Promise<void> {
    const res = await get(KNOWN_SITES_URL, {
      headers: this.etag ? { "if-none-match": this.etag } : {},
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status === 304) {
      this.updatedAt = new Date();
      return;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`known sites: HTTP ${res.status}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += c.length;
      if (size > MAX_BYTES) throw new Error("known sites: answer too large");
      chunks.push(c);
    }
    const next = feed.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    // A truncated or replaced file must not quietly open the door, or close it on everyone.
    if (next.blacklist.length < this.blocked.size / 2 || next.blacklist.length > this.blocked.size * 3) {
      throw new Error(`known sites: implausible size ${next.blacklist.length}`);
    }
    this.replace(next.blacklist, next.whitelist, new Date());
    this.etag = res.headers.get("etag");
  }

  /** Refresh now and every six hours. Returns a stop function. */
  start(onError: (err: Error) => void): () => void {
    const run = () =>
      void this.refresh().catch((e: unknown) => onError(e instanceof Error ? e : new Error(String(e))));
    run();
    const timer = setInterval(run, REFRESH_MS);
    timer.unref();
    return () => clearInterval(timer);
  }
}
