import type { Address, Hex } from "viem";
import {
  claimPendingReports,
  decideReport,
  insertRoot,
  latestRoot,
  listActiveThreats,
  transitionRoot,
  type Db,
  type ReportRow,
  type RootRow,
} from "@noderune/db";
import { buildDataset, verifyTxReport, type TxVerdict, type VerifierChain } from "@noderune/immunity";

export type JudgeAnswer = "agree" | "disagree" | "unsure";

/**
 * Second opinion on a deterministic "strong" verdict (the Security AI judge). It can only
 * confirm or hold back a listing the rules already support; it never lists on its own.
 */
export type Judge = (input: { report: ReportRow; verdict: TxVerdict }) => Promise<JudgeAnswer>;

/** The on-chain ThreatRegistry, seen through the few calls the worker needs. */
export interface RegistryPublisher {
  chainId: number;
  state(): Promise<{ version: bigint; root: Hex }>;
  /** Send publish(root, version, leafCount, datasetHash); returns the transaction hash. */
  publish(root: Hex, version: bigint, leafCount: number, datasetHash: Hex): Promise<Hex>;
  /** null while the transaction is unknown or pending. */
  receipt(hash: Hex): Promise<"success" | "reverted" | null>;
}

export interface ImmunityWorkerDeps {
  db: Db;
  chain: VerifierChain;
  /** Never listed from a report: shared infrastructure and Noderune's own contracts and keys. */
  protectedAddresses: Address[];
  judge?: Judge;
  /**
   * List "strong" reports the judge agrees with without a person. Off by default: a reporter
   * can stage a fake drain from a second wallet into an innocent address, so until reports
   * carry a cost (a bond), a person confirms every listing.
   */
  autoList?: boolean;
  publisher?: RegistryPublisher;
  log(event: string, data?: Record<string, unknown>): void;
  batchSize?: number;
  /** Attempts before a report whose transaction never shows up is rejected. */
  maxAttempts?: number;
  retryAfterSeconds?: number;
  /** A submitted root with no receipt after this long is sent again. */
  resubmitAfterMs?: number;
  now?(): Date;
}

const REASON = {
  caller: "moved a reporter's tokens without the reporter sending the transaction",
  called_contract: "contract used to move a reporter's tokens without consent",
  recipient: "received tokens taken from a reporter without consent",
} as const;

async function handleReport(deps: ImmunityWorkerDeps, report: ReportRow): Promise<string> {
  const open: ReportRow["status"][] = ["pending"];
  if (report.kind !== "tx") {
    // Nothing on-chain proves an address or a site is malicious by itself: a person decides.
    await decideReport(deps.db, report.id, {
      from: open,
      status: "needs_review",
      verdict: { reason: "manual_review_required" },
    });
    return "needs_review";
  }

  let verdict: TxVerdict;
  try {
    verdict = await verifyTxReport(deps.chain, {
      txHash: report.target as Hex,
      reporter: report.address as Address,
      protectedAddresses: deps.protectedAddresses,
    });
  } catch {
    // The chain is unavailable: keep it pending (it was already rescheduled), unless it has run out of tries.
    if (report.attempts >= (deps.maxAttempts ?? 10)) {
      await decideReport(deps.db, report.id, {
        from: open,
        status: "needs_review",
        verdict: { reason: "verifier_unavailable" },
      });
      return "needs_review";
    }
    return "retry";
  }

  switch (verdict.outcome) {
    case "not_found":
      if (report.attempts < (deps.maxAttempts ?? 10)) return "retry";
      await decideReport(deps.db, report.id, { from: open, status: "rejected", verdict });
      return "rejected";
    case "reverted":
    case "none":
      await decideReport(deps.db, report.id, { from: open, status: "rejected", verdict });
      return "rejected";
    case "weak":
      await decideReport(deps.db, report.id, { from: open, status: "needs_review", verdict });
      return "needs_review";
    case "strong": {
      if (verdict.candidates.length === 0) {
        await decideReport(deps.db, report.id, { from: open, status: "needs_review", verdict });
        return "needs_review";
      }
      let judged: JudgeAnswer = "unsure";
      if (deps.judge) {
        try {
          judged = await deps.judge({ report, verdict });
        } catch {
          judged = "unsure";
        }
      }
      if (judged !== "agree" || !deps.autoList) {
        await decideReport(deps.db, report.id, {
          from: open,
          status: "needs_review",
          verdict: { ...verdict, judge: judged, recommendation: judged === "agree" ? "list" : "review" },
        });
        return "needs_review";
      }
      const decided = await decideReport(deps.db, report.id, {
        from: open,
        status: "verified",
        verdict: { ...verdict, judge: judged },
        list: verdict.candidates.map((c) => ({
          kind: "address" as const,
          value: c.address,
          reason: REASON[c.role],
        })),
      });
      return decided ? "verified" : "skipped";
    }
  }
}

/** Verify a batch of pending reports. */
export async function processReports(deps: ImmunityWorkerDeps): Promise<Record<string, number>> {
  const claimed = await claimPendingReports(deps.db, deps.batchSize ?? 20, deps.retryAfterSeconds ?? 60);
  const counts: Record<string, number> = {};
  for (const report of claimed) {
    const outcome = await handleReport(deps, report);
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    if (outcome !== "retry") deps.log("report.decided", { id: report.id, outcome });
  }
  return counts;
}

/** Record a new root if the active threat list changed. */
export async function buildRoot(deps: ImmunityWorkerDeps): Promise<RootRow | null> {
  const ds = buildDataset(await listActiveThreats(deps.db));
  const row = await insertRoot(deps.db, {
    root: ds.root,
    leafCount: ds.leafCount,
    datasetHash: ds.datasetHash,
    dataset: ds.entries,
  });
  if (row) deps.log("root.built", { id: row.id, root: row.root, leafCount: row.leafCount });
  return row;
}

/**
 * Move the newest root on-chain. Versions on the registry are strictly sequential, so a lost
 * or duplicated transaction is harmless: it reverts, and the next pass sees the chain state.
 */
export async function publishRoots(deps: ImmunityWorkerDeps): Promise<void> {
  const pub = deps.publisher;
  if (!pub) return;
  const now = deps.now?.() ?? new Date();
  const { rows: submitted } = await deps.db.query<{ id: string; tx_hash: string; updated_at: Date }>(
    "SELECT id::text, tx_hash, updated_at FROM threat_roots WHERE status = 'submitted' ORDER BY id",
  );
  let underway = false;
  for (const s of submitted) {
    const r = await pub.receipt(s.tx_hash as Hex);
    if (r === "success") {
      await transitionRoot(deps.db, s.id, ["submitted"], "confirmed");
      deps.log("root.confirmed", { id: s.id, tx: s.tx_hash });
    } else if (
      r === "reverted" ||
      (r === null && now.getTime() - s.updated_at.getTime() > (deps.resubmitAfterMs ?? 300_000))
    ) {
      // Back to built; if a newer root exists this one is simply never picked again.
      await transitionRoot(deps.db, s.id, ["submitted"], "built");
      deps.log("root.retry", { id: s.id, reason: r ?? "no_receipt" });
    } else underway = true;
  }
  // One at a time: until that one lands, the version on the registry says nothing about the next.
  if (underway) return;

  const latest = await latestRoot(deps.db);
  // Older roots that fell back to "built" are never worth publishing once a newer one exists.
  if (latest)
    await deps.db.query(
      "UPDATE threat_roots SET status = 'superseded', updated_at = now() WHERE status = 'built' AND id < $1",
      [latest.id],
    );
  if (!latest || latest.status !== "built") return;
  const chain = await pub.state();
  if (chain.root.toLowerCase() === latest.root) {
    await transitionRoot(deps.db, latest.id, ["built"], "confirmed", {
      chainId: pub.chainId,
      onchainVersion: chain.version,
    });
    return;
  }
  const version = chain.version + 1n;
  const hash = await pub.publish(latest.root as Hex, version, latest.leafCount, latest.datasetHash as Hex);
  await transitionRoot(deps.db, latest.id, ["built"], "submitted", {
    chainId: pub.chainId,
    onchainVersion: version,
    txHash: hash.toLowerCase(),
  });
  deps.log("root.submitted", { id: latest.id, version: version.toString(), tx: hash });
}
