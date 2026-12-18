import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAddress, pad, type Address, type Hex } from "viem";
import {
  createReport,
  ensureAccount,
  getReport,
  latestRoot,
  listedAddresses,
  addThreat,
  ReportLimitError,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { buildDataset, threatLeaf, type TxFacts } from "@noderune/immunity";
import {
  buildRoot,
  processReports,
  publishRoots,
  type ImmunityWorkerDeps,
  type RegistryPublisher,
} from "./worker.js";

const VICTIM = getAddress("0x1111111111111111111111111111111111111111");
const DRAINER_EOA = getAddress("0x2222222222222222222222222222222222222222");
const DRAINER_CONTRACT = getAddress("0x3333333333333333333333333333333333333333");
const LOOT = getAddress("0x4444444444444444444444444444444444444444");
const TOKEN = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as Hex;
const topic = (a: Address) => pad(a.toLowerCase() as Hex, { size: 32 });
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const limits = { maxOpen: 5, maxRecentRejected: 3, rejectedWindowDays: 7 };

const drainTx = (h: Hex, from: Address): TxFacts => ({
  hash: h,
  from,
  to: DRAINER_CONTRACT,
  value: 0n,
  status: "success",
  logs: [{ address: TOKEN, topics: [T, topic(VICTIM), topic(LOOT)], data: pad("0x64", { size: 32 }) }],
});

describe("immunity worker", () => {
  let db: Db;
  let txs: Map<string, TxFacts | Error>;
  let judgeAnswer: "agree" | "disagree" | "unsure" | Error;
  let deps: ImmunityWorkerDeps;
  let victimId: string;

  beforeEach(async () => {
    db = await createTestDb();
    txs = new Map();
    judgeAnswer = "agree";
    victimId = await ensureAccount(db, VICTIM);
    deps = {
      db,
      chain: {
        async getTx(h) {
          const t = txs.get(h);
          if (t instanceof Error) throw t;
          return t ?? null;
        },
      },
      protectedAddresses: [TOKEN],
      judge: async () => {
        if (judgeAnswer instanceof Error) throw judgeAnswer;
        return judgeAnswer;
      },
      autoList: true,
      log: () => {},
      retryAfterSeconds: 0,
      maxAttempts: 2,
    };
  });
  afterEach(async () => {
    await db.close();
  });

  const report = async (kind: "tx" | "address" | "domain", target: string) =>
    (await createReport(db, { accountId: victimId, chainId: 4663, kind, target, note: null }, limits)).report;

  it("lists the drainer when the rules and the judge agree", async () => {
    txs.set(hash(1), drainTx(hash(1), DRAINER_EOA));
    const r = await report("tx", hash(1));
    expect(await processReports(deps)).toEqual({ verified: 1 });
    expect((await getReport(db, r.id))!.status).toBe("verified");
    const listed = await listedAddresses(db, [DRAINER_EOA, DRAINER_CONTRACT, LOOT, TOKEN, VICTIM]);
    expect([...listed.keys()].sort()).toEqual([DRAINER_EOA, DRAINER_CONTRACT, LOOT].sort());
  });

  it("never lists without the judge, and never lists from a transaction the reporter sent", async () => {
    txs.set(hash(2), drainTx(hash(2), DRAINER_EOA));
    txs.set(hash(3), drainTx(hash(3), VICTIM));
    for (const answer of ["disagree", "unsure", new Error("ai down")] as const) {
      judgeAnswer = answer;
      const r = await report("tx", hash(2));
      await processReports(deps);
      expect((await getReport(db, r.id))!.status).toBe("needs_review");
      await db.query("DELETE FROM threat_reports WHERE id = $1", [r.id]);
    }
    judgeAnswer = "agree";
    const weak = await report("tx", hash(3));
    await processReports(deps);
    expect((await getReport(db, weak.id))!.status).toBe("needs_review");
    expect((await listedAddresses(db, [DRAINER_EOA, DRAINER_CONTRACT, LOOT])).size).toBe(0);
  });

  it("rejects reports where nothing left the reporter, and retries missing transactions", async () => {
    txs.set(hash(4), { ...drainTx(hash(4), DRAINER_EOA), logs: [] });
    const none = await report("tx", hash(4));
    const missing = await report("tx", hash(5));
    await processReports(deps);
    expect((await getReport(db, none.id))!.status).toBe("rejected");
    expect((await getReport(db, missing.id))!.status).toBe("pending");
    await processReports(deps); // second attempt = maxAttempts
    expect((await getReport(db, missing.id))!.status).toBe("rejected");
  });

  it("keeps reports pending while the chain is down, and sends address reports to review", async () => {
    txs.set(hash(6), new Error("rpc down"));
    const r = await report("tx", hash(6));
    await processReports(deps);
    expect((await getReport(db, r.id))!.status).toBe("pending");
    const a = await report("address", DRAINER_EOA.toLowerCase());
    await processReports(deps);
    expect((await getReport(db, a.id))!.status).toBe("needs_review");
  });

  it("limits open reports and puts repeat false reporters on cooldown", async () => {
    for (let i = 10; i < 15; i++) await report("tx", hash(i));
    await expect(report("tx", hash(99))).rejects.toThrow(ReportLimitError);
    // The same report again is not a new one.
    expect(
      (
        await createReport(
          db,
          { accountId: victimId, chainId: 4663, kind: "tx", target: hash(10), note: null },
          limits,
        )
      ).created,
    ).toBe(false);

    await db.query("UPDATE threat_reports SET status = 'rejected', decided_at = now()");
    await expect(report("tx", hash(98))).rejects.toMatchObject({ reason: "cooldown" });
  });

  it("builds a root only when the list changes, and publishes it with the next on-chain version", async () => {
    expect((await buildRoot(deps))!.leafCount).toBe(0);
    expect(await buildRoot(deps)).toBeNull();
    await addThreat(db, { kind: "address", value: LOOT, reason: "seed", source: "seed" });
    await addThreat(db, { kind: "domain", value: "evil-claim.xyz", reason: "seed", source: "seed" });
    const built = (await buildRoot(deps))!;
    expect(built.root).toBe(
      buildDataset([
        { kind: "address", value: LOOT.toLowerCase(), reason: "seed" },
        { kind: "domain", value: "evil-claim.xyz", reason: "seed" },
      ]).root,
    );

    const chain = { version: 4n, root: hash(0) };
    const sent: { root: Hex; version: bigint }[] = [];
    let receipt: "success" | "reverted" | null = null;
    const publisher: RegistryPublisher = {
      chainId: 4663,
      state: async () => chain,
      publish: async (root, version) => {
        sent.push({ root, version });
        return hash(777);
      },
      receipt: async () => receipt,
    };
    deps.publisher = publisher;

    await publishRoots(deps);
    expect(sent).toEqual([{ root: built.root, version: 5n }]);
    expect((await latestRoot(db))!.status).toBe("submitted");

    receipt = "reverted"; // e.g. another publisher moved the version first
    await publishRoots(deps);
    expect(sent).toHaveLength(2);

    receipt = "success";
    await publishRoots(deps);
    expect((await latestRoot(db))!.status).toBe("confirmed");
    await publishRoots(deps);
    expect(sent).toHaveLength(2);
  });

  it("confirms without a transaction when the chain already holds the root", async () => {
    await addThreat(db, { kind: "address", value: LOOT, reason: "seed", source: "seed" });
    const built = (await buildRoot(deps))!;
    deps.publisher = {
      chainId: 4663,
      state: async () => ({ version: 9n, root: built.root as Hex }),
      publish: async () => {
        throw new Error("must not publish");
      },
      receipt: async () => null,
    };
    await publishRoots(deps);
    expect(await latestRoot(db)).toMatchObject({ status: "confirmed", onchainVersion: 9n });
    expect(threatLeaf("address", LOOT)).toMatch(/^0x/);
  });
});

describe("immunity worker safety", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await db.close();
  });

  it("does not auto-list by default, and treats a drain with something coming back as a trade", async () => {
    const victimId = await ensureAccount(db, VICTIM);
    const swapBack: TxFacts = {
      ...drainTx(hash(21), DRAINER_EOA),
      logs: [
        ...drainTx(hash(21), DRAINER_EOA).logs,
        { address: TOKEN, topics: [T, topic(LOOT), topic(VICTIM)], data: pad("0x01", { size: 32 }) },
      ],
    };
    const txs = new Map<string, TxFacts>([
      [hash(20), drainTx(hash(20), DRAINER_EOA)],
      [hash(21), swapBack],
    ]);
    const base: ImmunityWorkerDeps = {
      db,
      chain: { getTx: async (h) => txs.get(h) ?? null },
      protectedAddresses: [],
      judge: async () => "agree",
      log: () => {},
      retryAfterSeconds: 0,
    };
    const a = (
      await createReport(
        db,
        { accountId: victimId, chainId: 4663, kind: "tx", target: hash(20), note: null },
        limits,
      )
    ).report;
    const b = (
      await createReport(
        db,
        { accountId: victimId, chainId: 4663, kind: "tx", target: hash(21), note: null },
        limits,
      )
    ).report;
    await processReports(base);
    const ra = (await getReport(db, a.id))!;
    expect(ra.status).toBe("needs_review");
    expect(ra.verdict).toMatchObject({ outcome: "strong", recommendation: "list" });
    expect((await getReport(db, b.id))!.verdict).toMatchObject({ outcome: "weak" });
    expect((await listedAddresses(db, [DRAINER_EOA, DRAINER_CONTRACT, LOOT])).size).toBe(0);
  });
});
