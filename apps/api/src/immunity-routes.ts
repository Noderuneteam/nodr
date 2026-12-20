import { getAddress, isAddress, type Hex } from "viem";
import { z } from "zod";
import {
  createReport,
  decideReport,
  getReport,
  getRootDataset,
  latestConfirmedRoot,
  latestRoot,
  listAccountReports,
  listListedReports,
  listReviewQueue,
  normalizeDomain,
  ReportLimitError,
  type Db,
  type ReportRow,
  type RootRow,
} from "@noderune/db";
import { buildDataset, threatLeaf, type ThreatTree } from "@noderune/immunity";
import { jsonSafe } from "./security-routes.js";
import { readJson, isUuid, type App, type RouteKit } from "./http.js";

export interface ImmunityConfig {
  chainId: number;
  /** Wallets allowed to decide reports in review. */
}

const LIMITS = { maxOpen: 10, maxRecentRejected: 5, rejectedWindowDays: 7 };

const reportBody = z.object({
  kind: z.enum(["tx", "address", "domain"]),
  target: z.string().min(1).max(2048),
  note: z.string().max(1000).optional(),
});

const decisionBody = z.object({
  decision: z.enum(["list", "reject"]),
  reason: z.string().trim().min(3).max(200),
  /** What to list; required for "list". */
  targets: z
    .array(z.object({ kind: z.enum(["address", "domain"]), value: z.string().min(3).max(2048) }))
    .max(16)
    .optional(),
});

/** Canonical form of a report target, or null if it is not one. */
function normalizeTarget(kind: "tx" | "address" | "domain", target: string): string | null {
  const t = target.trim();
  if (kind === "tx") return /^0x[0-9a-fA-F]{64}$/.test(t) ? t.toLowerCase() : null;
  if (kind === "address") return isAddress(t, { strict: false }) ? t.toLowerCase() : null;
  return normalizeDomain(t);
}

const publicReport = (r: ReportRow) => ({
  id: r.id,
  kind: r.kind,
  target: r.target,
  status: r.status,
  createdAt: r.createdAt.toISOString(),
  decidedAt: r.decidedAt?.toISOString() ?? null,
});

const publicRoot = (r: RootRow | null) =>
  r && {
    id: r.id,
    root: r.root,
    leafCount: r.leafCount,
    datasetHash: r.datasetHash,
    status: r.status,
    onchainVersion: r.onchainVersion?.toString() ?? null,
    txHash: r.txHash,
    createdAt: r.createdAt.toISOString(),
  };

/**
 * Collective Immunity. Reports need a session (the reporter's wallet is the victim the
 * verifier checks against). The list, roots and proofs are public: anyone can rebuild the
 * root from the dataset and check it against the on-chain ThreatRegistry.
 */
export function registerImmunityRoutes(app: App, kit: RouteKit, db: Db, cfg: ImmunityConfig): void {
  app.post(
    "/api/v1/reports",
    kit.limitIp("report-ip", 20),
    kit.requireSession,
    kit.limitAccount("report", 5),
    async (c) => {
      const s = c.get("session");
      const b = reportBody.parse(await readJson(c));
      const target = normalizeTarget(b.kind, b.target);
      if (!target) return c.json({ error: "invalid_target" }, 400);
      if (b.kind === "address" && target === s.address.toLowerCase())
        return c.json({ error: "invalid_target" }, 400);
      try {
        const { report, created } = await createReport(
          db,
          {
            accountId: s.accountId,
            chainId: cfg.chainId,
            kind: b.kind,
            target,
            note: b.note?.trim() || null,
          },
          LIMITS,
        );
        return c.json(publicReport(report), created ? 201 : 200);
      } catch (err) {
        if (err instanceof ReportLimitError) return c.json({ error: err.reason }, 429);
        throw err;
      }
    },
  );

  app.get("/api/v1/reports", kit.limitIp("reports-read-ip", 120), kit.requireSession, async (c) => {
    const rows = await listAccountReports(db, c.get("session").accountId, 50);
    return c.json({ reports: rows.map(publicReport) });
  });

  app.get("/api/v1/threats/root", kit.limitIp("threat-root", 120), async (c) => {
    const [latest, confirmed] = await Promise.all([latestRoot(db), latestConfirmedRoot(db)]);
    return c.json({ latest: publicRoot(latest), onchain: publicRoot(confirmed) });
  });

  // Trees are rebuilt from the stored dataset; keep the last one, since proofs hit the same root.
  let cached: { id: string; tree: ThreatTree } | null = null;
  const treeFor = async (root: RootRow): Promise<ThreatTree> => {
    if (cached?.id === root.id) return cached.tree;
    const ds = await getRootDataset(db, root.id);
    const tree = buildDataset(ds?.dataset ?? []).tree;
    if (tree.root !== root.root) throw new Error("stored dataset does not match its root");
    cached = { id: root.id, tree };
    return tree;
  };

  /** Proof against the root that is on-chain, so a contract can verify it right now. */
  app.get("/api/v1/threats/proof", kit.limitIp("threat-proof", 120), async (c) => {
    const kind = c.req.query("kind");
    const raw = c.req.query("value") ?? "";
    if (kind !== "address" && kind !== "domain") return c.json({ error: "invalid_request" }, 400);
    const value = normalizeTarget(kind, raw);
    if (!value) return c.json({ error: "invalid_request" }, 400);
    const root = await latestConfirmedRoot(db);
    if (!root) return c.json({ listed: false, root: null, proof: [] });
    const leaf = threatLeaf(kind, value);
    const proof = (await treeFor(root)).proof(leaf);
    return c.json({
      listed: proof !== null,
      kind,
      value: kind === "address" ? getAddress(value) : value,
      leaf,
      root: root.root,
      onchainVersion: root.onchainVersion?.toString() ?? null,
      proof: proof ?? [],
    });
  });

  app.get("/api/v1/threats/dataset/:id", kit.limitIp("threat-dataset", 30), async (c) => {
    const id = c.req.param("id");
    if (!/^\d{1,18}$/.test(id)) return c.json({ error: "not_found" }, 404);
    const ds = await getRootDataset(db, id);
    if (!ds) return c.json({ error: "not_found" }, 404);
    return c.json({ root: publicRoot(ds.root), entries: ds.dataset });
  });

  /** What became of reports that led to a listing, so anyone can follow one from start to block. */
  app.get("/api/v1/threats/reports", kit.limitIp("threat-reports", 60), async (c) => {
    const rows = await listListedReports(db, 20);
    c.header("Cache-Control", "public, max-age=60");
    return c.json({
      reports: rows.map((r) => ({
        // Not what was reported: a transaction would point to the wallet that was robbed.
        kind: r.kind,
        reportedAt: r.reportedAt.toISOString(),
        decidedAt: r.decidedAt.toISOString(),
        entries: r.entries,
        published: r.published && {
          root: r.published.root,
          version: r.published.version?.toString() ?? null,
          txHash: r.published.txHash,
          at: r.published.at.toISOString(),
        },
      })),
    });
  });

  // ---- Review (admins only) ----

  app.get("/api/v1/admin/reports", ...kit.adminOnly, async (c) => {
    const rows = await listReviewQueue(db, 100);
    return c.json({
      reports: rows.map((r) =>
        jsonSafe({ ...publicReport(r), reporter: r.address, note: r.note, verdict: r.verdict }),
      ),
    });
  });

  app.post("/api/v1/admin/reports/:id/decision", ...kit.adminOnly, async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return c.json({ error: "not_found" }, 404);
    const b = decisionBody.parse(await readJson(c));
    const report = await getReport(db, id);
    if (!report) return c.json({ error: "not_found" }, 404);

    const list: { kind: "address" | "domain"; value: string; reason: string }[] = [];
    if (b.decision === "list") {
      if (!b.targets?.length) return c.json({ error: "targets_required" }, 400);
      for (const t of b.targets) {
        const value = normalizeTarget(t.kind, t.value);
        if (!value) return c.json({ error: "invalid_target", value: t.value.slice(0, 100) }, 400);
        list.push({ kind: t.kind, value, reason: b.reason });
      }
    }
    const decided = await decideReport(db, id, {
      from: ["pending", "needs_review"],
      status: b.decision === "list" ? "verified" : "rejected",
      verdict: {
        previous: report.verdict,
        review: { by: getAddress(c.get("session").address as Hex), decision: b.decision, reason: b.reason },
      },
      list,
    });
    if (!decided) return c.json({ error: "already_decided" }, 409);
    return c.json({ id, status: b.decision === "list" ? "verified" : "rejected", listed: list.length });
  });
}
