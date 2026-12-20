import type { Db, Queryable } from "./db.js";
import { addThreat } from "./threats.js";

export type ReportKind = "tx" | "address" | "domain";
export type ReportStatus = "pending" | "verified" | "rejected" | "needs_review";

export interface ReportRow {
  id: string;
  accountId: string;
  address: string;
  chainId: number;
  kind: ReportKind;
  target: string;
  note: string | null;
  status: ReportStatus;
  verdict: unknown;
  attempts: number;
  createdAt: Date;
  decidedAt: Date | null;
}

const REPORT_COLUMNS = `r.id, r.account_id, a.address, r.chain_id, r.kind, r.target, r.note, r.status, r.verdict,
  r.attempts, r.created_at, r.decided_at`;

type RawReport = {
  id: string;
  account_id: string;
  address: string;
  chain_id: number;
  kind: ReportKind;
  target: string;
  note: string | null;
  status: ReportStatus;
  verdict: unknown;
  attempts: number;
  created_at: Date;
  decided_at: Date | null;
};

const toReport = (r: RawReport): ReportRow => ({
  id: r.id,
  accountId: r.account_id,
  address: r.address,
  chainId: r.chain_id,
  kind: r.kind,
  target: r.target,
  note: r.note,
  status: r.status,
  verdict: r.verdict,
  attempts: r.attempts,
  createdAt: r.created_at,
  decidedAt: r.decided_at,
});

export class ReportLimitError extends Error {
  constructor(readonly reason: "too_many_open" | "cooldown") {
    super(reason);
  }
}

export interface ReportLimits {
  maxOpen: number;
  /** Rejected reports within `rejectedWindowDays` that put an account on cooldown. */
  maxRecentRejected: number;
  rejectedWindowDays: number;
}

/**
 * File a report. One report per account and target: filing again returns the existing one.
 * Limits are checked under a lock on the account row, so parallel requests cannot exceed them.
 */
export async function createReport(
  db: Db,
  r: { accountId: string; chainId: number; kind: ReportKind; target: string; note: string | null },
  limits: ReportLimits,
): Promise<{ report: ReportRow; created: boolean }> {
  return db.tx(async (q) => {
    await q.query("SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [r.accountId]);
    const existing = await q.query<RawReport>(
      `SELECT ${REPORT_COLUMNS} FROM threat_reports r JOIN accounts a ON a.id = r.account_id
       WHERE r.account_id = $1 AND r.chain_id = $2 AND r.kind = $3 AND r.target = $4`,
      [r.accountId, r.chainId, r.kind, r.target],
    );
    if (existing.rows[0]) return { report: toReport(existing.rows[0]), created: false };

    const counts = await q.query<{ open: string; rejected: string }>(
      `SELECT count(*) FILTER (WHERE status IN ('pending', 'needs_review'))::text AS open,
              count(*) FILTER (WHERE status = 'rejected' AND decided_at > now() - make_interval(days => $2))::text AS rejected
       FROM threat_reports WHERE account_id = $1`,
      [r.accountId, limits.rejectedWindowDays],
    );
    if (Number(counts.rows[0]!.rejected) >= limits.maxRecentRejected) throw new ReportLimitError("cooldown");
    if (Number(counts.rows[0]!.open) >= limits.maxOpen) throw new ReportLimitError("too_many_open");

    const { rows } = await q.query<{ id: string }>(
      "INSERT INTO threat_reports (account_id, chain_id, kind, target, note) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [r.accountId, r.chainId, r.kind, r.target, r.note],
    );
    const created = await q.query<RawReport>(
      `SELECT ${REPORT_COLUMNS} FROM threat_reports r JOIN accounts a ON a.id = r.account_id WHERE r.id = $1`,
      [rows[0]!.id],
    );
    return { report: toReport(created.rows[0]!), created: true };
  });
}

export async function getReport(q: Queryable, id: string): Promise<ReportRow | null> {
  const { rows } = await q.query<RawReport>(
    `SELECT ${REPORT_COLUMNS} FROM threat_reports r JOIN accounts a ON a.id = r.account_id WHERE r.id = $1`,
    [id],
  );
  return rows[0] ? toReport(rows[0]) : null;
}

export async function listAccountReports(
  q: Queryable,
  accountId: string,
  limit: number,
): Promise<ReportRow[]> {
  const { rows } = await q.query<RawReport>(
    `SELECT ${REPORT_COLUMNS} FROM threat_reports r JOIN accounts a ON a.id = r.account_id
     WHERE r.account_id = $1 ORDER BY r.created_at DESC LIMIT $2`,
    [accountId, limit],
  );
  return rows.map(toReport);
}

export async function listReviewQueue(q: Queryable, limit: number): Promise<ReportRow[]> {
  const { rows } = await q.query<RawReport>(
    `SELECT ${REPORT_COLUMNS} FROM threat_reports r JOIN accounts a ON a.id = r.account_id
     WHERE r.status = 'needs_review' ORDER BY r.created_at LIMIT $1`,
    [limit],
  );
  return rows.map(toReport);
}

/**
 * Take pending reports for verification. Each claim pushes next_try_at forward, so a worker
 * that dies mid-way does not lose the report, and two workers never take the same one.
 */
export async function claimPendingReports(
  db: Db,
  limit: number,
  retryAfterSeconds: number,
): Promise<ReportRow[]> {
  return db.tx(async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `SELECT id FROM threat_reports WHERE status = 'pending' AND next_try_at <= now()
       ORDER BY next_try_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    await q.query(
      `UPDATE threat_reports SET attempts = attempts + 1, next_try_at = now() + make_interval(secs => $2)
       WHERE id = ANY($1::uuid[])`,
      [ids, retryAfterSeconds],
    );
    const claimed = await q.query<RawReport>(
      `SELECT ${REPORT_COLUMNS} FROM threat_reports r JOIN accounts a ON a.id = r.account_id WHERE r.id = ANY($1::uuid[])`,
      [ids],
    );
    return claimed.rows.map(toReport);
  });
}

/**
 * Decide a report. Only an open report can be decided (compare-and-set on status), so a
 * reviewer and the worker cannot both decide it. Listing the targets happens in the same
 * transaction: a verified report and its threat entries appear together or not at all.
 */
export async function decideReport(
  db: Db,
  id: string,
  d: {
    from: ReportStatus[];
    status: ReportStatus;
    verdict: unknown;
    list?: { kind: "address" | "domain"; value: string; reason: string }[];
  },
): Promise<boolean> {
  return db.tx(async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `UPDATE threat_reports
       SET status = $2, verdict = $3::jsonb,
           decided_at = CASE WHEN $2 IN ('verified', 'rejected') THEN now() ELSE NULL END
       WHERE id = $1 AND status = ANY($4::text[]) RETURNING id`,
      [id, d.status, JSON.stringify(d.verdict ?? null), d.from],
    );
    if (rows.length === 0) return false;
    for (const t of d.list ?? []) {
      await addThreat(q, { kind: t.kind, value: t.value, reason: t.reason, source: "report", reportId: id });
    }
    return true;
  });
}

// ---- Roots ----

export interface ActiveThreat {
  kind: "address" | "domain";
  value: string;
  reason: string;
}

export async function listActiveThreats(q: Queryable): Promise<ActiveThreat[]> {
  const { rows } = await q.query<ActiveThreat>(
    "SELECT kind, value, reason FROM threat_entries WHERE delisted_at IS NULL ORDER BY kind, value",
  );
  return rows;
}

export interface RootRow {
  id: string;
  root: string;
  leafCount: number;
  datasetHash: string;
  status: "built" | "submitted" | "confirmed" | "superseded";
  chainId: number | null;
  onchainVersion: bigint | null;
  txHash: string | null;
  createdAt: Date;
  updatedAt: Date;
}

type RawRoot = {
  id: string;
  root: string;
  leaf_count: number;
  dataset_hash: string;
  status: RootRow["status"];
  chain_id: number | null;
  onchain_version: string | null;
  tx_hash: string | null;
  created_at: Date;
  updated_at: Date;
};

const ROOT_COLUMNS =
  "id::text, root, leaf_count, dataset_hash, status, chain_id, onchain_version::text, tx_hash, created_at, updated_at";
const toRoot = (r: RawRoot): RootRow => ({
  id: r.id,
  root: r.root,
  leafCount: r.leaf_count,
  datasetHash: r.dataset_hash,
  status: r.status,
  chainId: r.chain_id,
  onchainVersion: r.onchain_version === null ? null : BigInt(r.onchain_version),
  txHash: r.tx_hash,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function latestRoot(q: Queryable): Promise<RootRow | null> {
  const { rows } = await q.query<RawRoot>(
    `SELECT ${ROOT_COLUMNS} FROM threat_roots ORDER BY id DESC LIMIT 1`,
  );
  return rows[0] ? toRoot(rows[0]) : null;
}

export async function latestConfirmedRoot(q: Queryable): Promise<RootRow | null> {
  const { rows } = await q.query<RawRoot>(
    `SELECT ${ROOT_COLUMNS} FROM threat_roots WHERE status = 'confirmed' ORDER BY id DESC LIMIT 1`,
  );
  return rows[0] ? toRoot(rows[0]) : null;
}

export async function getRootDataset(
  q: Queryable,
  id: string,
): Promise<{ root: RootRow; dataset: ActiveThreat[] } | null> {
  const { rows } = await q.query<RawRoot & { dataset: ActiveThreat[] }>(
    `SELECT ${ROOT_COLUMNS}, dataset FROM threat_roots WHERE id = $1`,
    [id],
  );
  return rows[0] ? { root: toRoot(rows[0]), dataset: rows[0].dataset } : null;
}

/**
 * Record a new list. Older roots that never reached the chain are superseded: only the newest
 * list is worth publishing. Returns null when `root` equals the latest root (nothing changed).
 */
export async function insertRoot(
  db: Db,
  r: { root: string; leafCount: number; datasetHash: string; dataset: ActiveThreat[] },
): Promise<RootRow | null> {
  return db.tx(async (q) => {
    await q.query("LOCK TABLE threat_roots IN SHARE ROW EXCLUSIVE MODE");
    const last = await latestRoot(q);
    if (last && last.root === r.root) return null;
    await q.query("UPDATE threat_roots SET status = 'superseded', updated_at = now() WHERE status = 'built'");
    const { rows } = await q.query<RawRoot>(
      `INSERT INTO threat_roots (root, leaf_count, dataset_hash, dataset) VALUES ($1, $2, $3, $4::jsonb) RETURNING ${ROOT_COLUMNS}`,
      [r.root, r.leafCount, r.datasetHash, JSON.stringify(r.dataset)],
    );
    return toRoot(rows[0]!);
  });
}

/** Compare-and-set the publishing state of a root. */
export async function transitionRoot(
  q: Queryable,
  id: string,
  from: RootRow["status"][],
  to: RootRow["status"],
  fields: { chainId?: number; onchainVersion?: bigint; txHash?: string } = {},
): Promise<boolean> {
  const { rows } = await q.query<{ id: string }>(
    `UPDATE threat_roots SET status = $3, updated_at = now(),
       chain_id = COALESCE($4, chain_id), onchain_version = COALESCE($5::bigint, onchain_version), tx_hash = COALESCE($6, tx_hash)
     WHERE id = $1 AND status = ANY($2::text[]) RETURNING id::text`,
    [id, from, to, fields.chainId ?? null, fields.onchainVersion?.toString() ?? null, fields.txHash ?? null],
  );
  return rows.length === 1;
}

export interface ListedReport {
  kind: ReportKind;
  target: string;
  reportedAt: Date;
  decidedAt: Date;
  entries: ActiveThreat[];
  /** The first published root that holds what this report put on the list. Null until one is on chain. */
  published: { root: string; version: bigint | null; txHash: string | null; at: Date } | null;
}

/** Reports that put something on the list, newest first. Says nothing about who sent them or what they wrote. */
export async function listListedReports(q: Queryable, limit: number): Promise<ListedReport[]> {
  const { rows } = await q.query<{
    kind: ReportKind;
    target: string;
    created_at: Date;
    decided_at: Date;
    entries: ActiveThreat[];
    root: string | null;
    onchain_version: string | null;
    tx_hash: string | null;
    updated_at: Date | null;
  }>(
    `SELECT r.kind, r.target, r.created_at, r.decided_at, e.entries,
            p.root, p.onchain_version::text, p.tx_hash, p.updated_at
     FROM threat_reports r
     JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object('kind', t.kind, 'value', t.value, 'reason', t.reason) ORDER BY t.id) AS entries
       FROM threat_entries t WHERE t.report_id = r.id AND t.delisted_at IS NULL
     ) e ON e.entries IS NOT NULL
     LEFT JOIN LATERAL (
       SELECT * FROM threat_roots x WHERE x.status = 'confirmed' AND x.created_at >= r.decided_at
       ORDER BY x.id LIMIT 1
     ) p ON true
     WHERE r.status = 'verified' ORDER BY r.decided_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    kind: r.kind,
    target: r.target,
    reportedAt: r.created_at,
    decidedAt: r.decided_at,
    entries: r.entries,
    published: r.root
      ? {
          root: r.root,
          version: r.onchain_version === null ? null : BigInt(r.onchain_version),
          txHash: r.tx_hash,
          at: r.updated_at!,
        }
      : null,
  }));
}
