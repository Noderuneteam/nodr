import { getAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  getTracking,
  labelsFor,
  listAnnouncements,
  readCursor,
  removeLabel,
  trackWallet,
  transferCursor,
  untrackWallet,
  upsertLabel,
  walletTransfers,
  type Db,
} from "@noderune/db";
import {
  formatMetaAddress,
  parseMetaAddress,
  scoreFootprint,
  StealthError,
  type Activity,
  addTimestamps,
  type AddressLabel,
  type Coverage,
  type TransferEvent,
} from "@noderune/privacy";
import { jsonSafe } from "./security-routes.js";
import { addressField, readJson, type App, type AppContext, type RouteKit } from "./http.js";

export interface PrivacyDeps {
  /** Raw ERC-6538 registry value for scheme 1 ("0x" when not registered). */
  readMetaAddress(registrant: Address): Promise<Hex>;
  /** Bounded read of a wallet's public token transfers (see collectActivity). */
  activity(address: Address): Promise<Activity>;
  /** Transactions sent from an address (its nonce). */
  sentCount(address: Address): Promise<number>;
  /** Unix seconds of a block. */
  blockTime(block: bigint): Promise<number>;
}

export interface PrivacyConfig {
  chainId: number;
  /** Tokens the transfer indexer follows (for the coverage note). */
  tokens: Address[];
}

/**
 * A footprint needs ~60 wide log reads, and the RPC allows about one per second per IP (shared
 * with the payments watcher). So footprints run as queued jobs, one at a time, paced by the
 * reader. Jobs live in memory only and vanish JOB_TTL_MS after they finish.
 */
const MAX_QUEUED_FOOTPRINTS = 10;
const JOB_TTL_MS = 15 * 60_000;
const SECONDS_PER_JOB_ESTIMATE = 150;

type JobStatus = "queued" | "running" | "done" | "failed";
interface FootprintJob {
  id: string;
  accountId: string;
  status: JobStatus;
  /** Dropped as soon as the job has run. */
  input: { address: Address; ownWallets: Address[] } | null;
  result: unknown;
  finishedAt: number | null;
}

const footprintBody = z.object({
  address: addressField,
  ownWallets: z.array(addressField).max(10).default([]),
});
const labelBody = z.object({
  address: addressField,
  kind: z.enum(["exchange", "robinhood", "bridge", "service"]),
  name: z.string().trim().min(1).max(80),
  source: z.string().trim().min(1).max(200),
});
const pageQuery = z.object({
  after: z
    .string()
    .regex(/^\d{1,19}$/)
    .refine((v) => BigInt(v) < 2n ** 63n, "too large") // a Postgres bigint
    .default("0"),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

/**
 * Privacy: stealth-address lookups and the public announcement feed (wallets scan it on
 * their own device, so the server never learns which announcement is whose), and the
 * footprint score. Footprint inputs (the address and the user's other wallets) are used
 * for one computation: never stored, never logged.
 */
export function registerPrivacyRoutes(
  app: App,
  kit: RouteKit,
  db: Db,
  deps: PrivacyDeps | undefined,
  cfg: PrivacyConfig,
): void {
  const unavailable = (c: AppContext) => c.json({ error: "privacy_unavailable" }, 503);
  const jobs = new Map<string, FootprintJob>();
  const queue: FootprintJob[] = [];
  let pumping = false;

  const sweep = () => {
    const now = Date.now();
    for (const [id, j] of jobs) if (j.finishedAt !== null && now - j.finishedAt > JOB_TTL_MS) jobs.delete(id);
  };
  const view = (j: FootprintJob) => {
    const position = j.status === "queued" ? queue.indexOf(j) + 1 : 0;
    return {
      id: j.id,
      status: j.status,
      ...(j.status === "queued"
        ? { position, etaSeconds: (position + (pumping ? 1 : 0)) * SECONDS_PER_JOB_ESTIMATE }
        : {}),
      ...(j.status === "done" ? { result: j.result } : {}),
      ...(j.status === "failed" ? { error: "footprint_failed" } : {}),
    };
  };

  /** A tracked, backfilled wallet: its transfers are already in the database. */
  async function storedActivity(address: Address, accountId: string): Promise<Activity | null> {
    const t = await getTracking(db, accountId);
    if (!t || t.address !== address.toLowerCase() || t.backfillStatus === "pending") return null;
    const cursor = await readCursor(db, transferCursor(cfg.chainId));
    const rows = await walletTransfers(db, cfg.chainId, address, 20_000);
    const events: TransferEvent[] = rows.map((r) => ({
      token: getAddress(r.token),
      from: getAddress(r.from),
      to: getAddress(r.to),
      value: r.value,
      blockNumber: r.blockNumber,
      logIndex: r.logIndex,
      txHash: r.txHash as Hex,
    }));
    await addTimestamps(events, deps!.blockTime);
    const coverage: Coverage = {
      tokens: cfg.tokens,
      fromBlock: 0n,
      toBlock: cursor ?? 0n,
      complete: t.backfillStatus === "done" && !t.capped,
      nativeTransfers: false,
    };
    return { events, sentCount: await deps!.sentCount(address), coverage };
  }

  async function compute(input: { address: Address; ownWallets: Address[] }, prefetched?: Activity) {
    const activity = prefetched ?? (await deps!.activity(input.address));
    const parties = new Set<string>();
    for (const e of activity.events) parties.add(e.from).add(e.to);
    const stored = await labelsFor(db, [...parties]);
    const labels = new Map<Address, AddressLabel>();
    for (const [a, l] of stored) labels.set(getAddress(a), l);
    return jsonSafe(
      scoreFootprint({
        address: input.address,
        ownWallets: input.ownWallets,
        events: activity.events,
        sentCount: activity.sentCount,
        labels,
        coverage: activity.coverage,
      }),
    );
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      for (let j = queue.shift(); j; j = queue.shift()) {
        j.status = "running";
        try {
          j.result = await compute(j.input!);
          j.status = "done";
        } catch {
          j.status = "failed"; // No details: they could echo the address into a response or log.
        } finally {
          j.input = null;
          j.finishedAt = Date.now();
        }
      }
    } finally {
      pumping = false;
    }
  }

  app.get("/api/v1/privacy/stealth/meta/:address", kit.limitIp("stealth-meta", 60), async (c) => {
    if (!deps) return unavailable(c);
    const who = addressField.parse(c.req.param("address"));
    const raw = await deps.readMetaAddress(who);
    if (raw === "0x") return c.json({ address: who, registered: false, metaAddress: null });
    try {
      return c.json({
        address: who,
        registered: true,
        metaAddress: formatMetaAddress(parseMetaAddress(raw)),
      });
    } catch (err) {
      if (err instanceof StealthError)
        return c.json({ address: who, registered: true, metaAddress: null, error: "invalid_registry_value" });
      throw err;
    }
  });

  // The same page for everyone: no filter that could hint at which announcements a user owns.
  app.get("/api/v1/privacy/stealth/announcements", kit.limitIp("stealth-feed", 120), async (c) => {
    const q = pageQuery.parse({
      after: c.req.query("after") ?? undefined,
      limit: c.req.query("limit") ?? undefined,
    });
    const rows = await listAnnouncements(db, cfg.chainId, BigInt(q.after), q.limit);
    return c.json({ announcements: rows, next: rows.length === q.limit ? rows[rows.length - 1]!.id : null });
  });

  /** Start a footprint job. One open job per account: asking again returns it. */
  app.post(
    "/api/v1/privacy/footprint",
    kit.limitIp("footprint-ip", 10),
    kit.requireSession,
    kit.limitAccount("footprint", 3),
    async (c) => {
      if (!deps) return unavailable(c);
      const b = footprintBody.parse(await readJson(c));
      sweep();
      const { accountId } = c.get("session");
      const openJob = () =>
        [...jobs.values()].find(
          (j) => j.accountId === accountId && (j.status === "queued" || j.status === "running"),
        );
      const open = openJob();
      if (open) return c.json(view(open), 200);
      // A tracked wallet is scored right away from stored transfers; no RPC history read.
      const fromDb = await storedActivity(b.address, accountId);
      if (fromDb) {
        const job: FootprintJob = {
          id: crypto.randomUUID(),
          accountId,
          status: "done",
          input: null,
          result: await compute(b, fromDb),
          finishedAt: Date.now(),
        };
        jobs.set(job.id, job);
        return c.json(view(job), 200);
      }
      // The same question again: another request may have got here while the database was read.
      const raced = openJob();
      if (raced) return c.json(view(raced), 200);
      if (queue.length >= MAX_QUEUED_FOOTPRINTS) return c.json({ error: "busy", retryAfterSeconds: 60 }, 503);
      const job: FootprintJob = {
        id: crypto.randomUUID(),
        accountId,
        status: "queued",
        input: b,
        result: null,
        finishedAt: null,
      };
      jobs.set(job.id, job);
      queue.push(job);
      const body = view(job);
      void pump();
      return c.json(body, 202);
    },
  );

  /** Poll a job. Only its owner sees it; everyone else gets 404, as for an unknown id. */
  app.get(
    "/api/v1/privacy/footprint/:id",
    kit.limitIp("footprint-poll", 60),
    kit.requireSession,
    async (c) => {
      sweep();
      const job = jobs.get(c.req.param("id"));
      if (!job || job.accountId !== c.get("session").accountId) return c.json({ error: "not_found" }, 404);
      return c.json(view(job));
    },
  );

  // ---- Wallet tracking (opt-in; the signed-in wallet only) ----

  const trackingView = (t: Awaited<ReturnType<typeof getTracking>>) =>
    t && {
      address: getAddress(t.address),
      backfill: t.backfillStatus,
      storedTransfers: t.storedTransfers,
      capped: t.capped,
    };

  app.post(
    "/api/v1/privacy/tracking",
    kit.limitIp("tracking-ip", 20),
    kit.requireSession,
    kit.limitAccount("tracking", 5),
    async (c) => {
      const s = c.get("session");
      return c.json({ tracking: trackingView(await trackWallet(db, s.accountId, cfg.chainId, s.address)) });
    },
  );

  app.get("/api/v1/privacy/tracking", kit.limitIp("tracking-ip", 20), kit.requireSession, async (c) => {
    return c.json({ tracking: trackingView(await getTracking(db, c.get("session").accountId)) });
  });

  /** Stops tracking and deletes every stored transfer of the wallet. */
  app.delete("/api/v1/privacy/tracking", kit.limitIp("tracking-ip", 20), kit.requireSession, async (c) => {
    return c.json({ removed: await untrackWallet(db, c.get("session").accountId) });
  });

  // ---- Labels (admins only; 404 for everyone else) ----

  app.post("/api/v1/admin/labels", ...kit.adminOnly, async (c) => {
    const b = labelBody.parse(await readJson(c));
    await upsertLabel(db, b);
    return c.json({ ok: true });
  });

  app.delete("/api/v1/admin/labels/:address", ...kit.adminOnly, async (c) => {
    const removed = await removeLabel(db, addressField.parse(c.req.param("address")));
    return c.json({ removed });
  });
}
