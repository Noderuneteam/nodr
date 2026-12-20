import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createComputeJob,
  createDisk,
  credit,
  DAY_MS,
  deleteDisk,
  finishComputeJob,
  getBalance,
  getComputeJob,
  getDisk,
  listLedger,
  markStopping,
  requestComputeStop,
  setIdleStop,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import {
  createMockProvider,
  diskPricePerDayMicro,
  loadComputeConfig,
  ProviderError,
  reservationFor,
  STORAGE_DATA_CENTER,
  type MockProvider,
} from "@noderune/compute";
import { sweepVolumes, tickDisks } from "./disks.js";
import { tickCompute, type ComputeWorkerDeps } from "./worker.js";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const DAY_PRICE = diskPricePerDayMicro(50); // $0.20
const START = 1_000_000n;

describe("kept disks", () => {
  let db: Db;
  let me: string;
  let other: string;
  let clock: Date;
  let provider: MockProvider;
  let deps: ComputeWorkerDeps;

  const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
  const order = (accountId = me, over: Partial<Parameters<typeof createDisk>[1]> = {}) =>
    createDisk(db, {
      accountId,
      provider: "mock",
      name: "models",
      sizeGb: 50,
      dataCenter: STORAGE_DATA_CENTER,
      pricePerDayMicro: DAY_PRICE,
      maxPerAccount: 2,
      totalGb: 200,
      ...over,
    });
  const ready = async () => {
    const d = await order();
    await tickDisks(deps);
    return (await getDisk(db, d.id))!;
  };
  const rent = (diskId: string, accountId = me, idleStopMinutes?: number) =>
    createComputeJob(db, {
      accountId,
      provider: "mock",
      offerId: "rtx-a5000",
      gpuTypeId: "NVIDIA RTX A5000",
      imageId: "pytorch-2.8",
      diskGb: 50,
      sshPublicKey: KEY,
      costPerHourMicro: 70_000n,
      pricePerHourMicro: 100_000n,
      maxSeconds: 7200,
      reserveMicro: reservationFor(7200, 100_000n),
      capitalMicro: 100_000_000n,
      diskId,
      idleStopMinutes,
      now: clock,
    });
  const status = async (id: string) => (await getDisk(db, id))!.status;

  beforeEach(async () => {
    db = await createTestDb();
    const account = async (n: number) =>
      (
        await db.query<{ id: string }>("INSERT INTO accounts (address) VALUES ($1) RETURNING id", [
          `0x${String(n).repeat(40)}`,
        ])
      ).rows[0]!.id;
    me = await account(1);
    other = await account(2);
    for (const a of [me, other])
      await credit(db, { accountId: a, kind: "deposit", amount: START, key: `dep-${a}` });
    clock = new Date("2027-01-01T00:00:00Z");
    provider = createMockProvider({ now: () => clock, bootMs: 0 });
    deps = {
      db,
      provider,
      config: { ...loadComputeConfig({ COMPUTE_PROVIDER: "mock" }), balanceBufferMicro: 0n },
      now: () => clock,
    };
  });
  afterEach(() => db.close());

  it("charges the first day once the disk exists, then one day at a time", async () => {
    const disk = await ready();
    expect(disk).toMatchObject({ status: "ready", paidUntil: new Date(clock.getTime() + DAY_MS) });
    expect(provider.volumes.get(disk.volumeId!)).toMatchObject({ clientRef: disk.id, sizeGb: 50 });
    expect(await getBalance(db, me)).toBe(START - DAY_PRICE);

    await tickDisks(deps);
    expect(await getBalance(db, me)).toBe(START - DAY_PRICE);
    advance(DAY_MS);
    await tickDisks(deps);
    await tickDisks(deps);
    expect(await getBalance(db, me)).toBe(START - 2n * DAY_PRICE);
    const lines = (await listLedger(db, me, 20)).filter((l) => l.kind === "disk");
    expect(lines.reduce((sum, l) => sum + l.amountMicro, 0n)).toBe(-2n * DAY_PRICE);
  });

  it("gives the first day back when the provider refuses", async () => {
    provider.failNext.volume = new ProviderError("rejected", 400);
    const disk = await ready();
    expect(disk).toMatchObject({ status: "failed", endReason: "create_failed" });
    expect(await getBalance(db, me)).toBe(START);
  });

  it("finds a disk whose creation reply was lost instead of making a second one", async () => {
    provider.failNext.volume = new ProviderError("timeout");
    const disk = await ready();
    expect(disk.status).toBe("creating");
    await tickDisks(deps);
    expect(await status(disk.id)).toBe("ready");
    expect(provider.volumes.size).toBe(1);
  });

  it("limits disks per account and the space sold in total", async () => {
    await order();
    await order();
    await expect(order()).rejects.toMatchObject({ reason: "too_many" });
    await expect(order(other, { sizeGb: 150 })).rejects.toMatchObject({ reason: "full" });
    await expect(order(other, { pricePerDayMicro: START + 1n })).rejects.toThrow(/Insufficient/);
  });

  it("keeps an unpaid disk for three days, takes the missed days after a top-up, then removes it", async () => {
    const disk = await ready();
    await credit(db, { accountId: me, kind: "deposit", amount: 1n, key: "dust" });
    await db.tx((q) =>
      credit(q, { accountId: me, kind: "adjustment", amount: -(START - DAY_PRICE), key: "empty" }),
    );
    advance(DAY_MS + 2 * DAY_MS);
    await tickDisks(deps);
    expect(await status(disk.id)).toBe("ready");
    // It cannot be rented with while it is unpaid.
    await expect(rent(disk.id)).rejects.toMatchObject({ reason: "unpaid" });

    await credit(db, { accountId: me, kind: "deposit", amount: 3n * DAY_PRICE, key: "more" });
    for (let i = 0; i < 4; i++) await tickDisks(deps);
    expect((await getDisk(db, disk.id))!.paidUntil!.getTime()).toBeGreaterThan(clock.getTime());
    expect(await getBalance(db, me)).toBe(1n);

    advance(4 * DAY_MS);
    await tickDisks(deps);
    await tickDisks(deps);
    expect(await getDisk(db, disk.id)).toMatchObject({ status: "deleted", endReason: "unpaid" });
    expect(provider.volumes.size).toBe(0);
  });

  it("attaches to one rental of its owner and cannot be deleted meanwhile", async () => {
    const disk = await ready();
    await expect(rent(disk.id, other)).rejects.toMatchObject({ reason: "not_found" });
    const job = await rent(disk.id);
    await tickCompute(deps);
    const machine = [...provider.machines.values()][0]!;
    expect(machine.req.volume).toEqual({ id: disk.volumeId, dataCenter: STORAGE_DATA_CENTER });
    expect((await getDisk(db, disk.id))!.jobId).toBe(job.id);
    const remove = (accountId = me) => deleteDisk(db, { id: disk.id, accountId, reason: "user" });
    await expect(remove()).rejects.toMatchObject({ reason: "in_use" });
    await expect(remove(other)).rejects.toMatchObject({ reason: "not_found" });

    await tickCompute(deps);
    await requestComputeStop(db, job.id, me, clock);
    await tickCompute(deps);
    await remove();
    // The provider still holds it for a moment: the next pass removes it.
    provider.failNext.volume = new ProviderError("no_capacity", 409);
    await tickDisks(deps);
    expect(await status(disk.id)).toBe("deleting");
    await tickDisks(deps);
    expect(await status(disk.id)).toBe("deleted");
  });

  it("sweeps only volumes our records call gone or doubled", async () => {
    const disk = await ready();
    const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
    provider.volumes.set("double", { id: "double", clientRef: disk.id, sizeGb: 50 });
    provider.volumes.set("unknown", { id: "unknown", clientRef: id(9), sizeGb: 50 });
    expect(await sweepVolumes(deps)).toBe(1);
    expect([...provider.volumes.keys()].sort()).toEqual([disk.volumeId, "unknown"].sort());
  });

  it("gives the owner of an unpaid disk the same days after a rental that used it", async () => {
    const disk = await ready();
    const job = await rent(disk.id);
    await finishComputeJob(db, job.id, {
      status: "stopped",
      reason: "deadline",
      billedSeconds: 0,
      chargeMicro: 0n,
    });
    await db.query("UPDATE compute_jobs SET ended_at = $2 WHERE id = $1", [
      job.id,
      new Date(clock.getTime() + 5 * DAY_MS),
    ]);
    // Dearer than the balance: the next day cannot be paid.
    await db.query("UPDATE compute_disks SET price_per_day_micro = $2 WHERE id = $1", [
      disk.id,
      String(START * 10n),
    ]);
    advance(7 * DAY_MS);
    await tickDisks(deps);
    expect(await status(disk.id)).toBe("ready");
    advance(DAY_MS + 1);
    await tickDisks(deps);
    expect(await status(disk.id)).not.toBe("ready");
  });

  describe("the automatic stop", () => {
    let machine: { gpuUse?: number | null; state: string };
    let jobId: string;
    const job = async () => (await getComputeJob(db, jobId))!;
    /** The worker looks once a minute. */
    const minutes = async (n: number) => {
      for (let i = 0; i < n; i++) {
        advance(60_000);
        await tickCompute(deps);
      }
      return job();
    };
    beforeEach(async () => {
      const disk = await ready();
      jobId = (await rent(disk.id, me, 10)).id;
      await tickCompute(deps);
      await tickCompute(deps);
      machine = [...provider.machines.values()][0]!;
      machine.gpuUse = 0;
    });

    it("leaves time for the installation, then stops a GPU that does nothing", async () => {
      expect((await minutes(19)).idleSince).toBeNull();
      expect((await minutes(1)).idleSince).toEqual(clock);
      expect((await minutes(9)).status).toBe("running");
      expect(await minutes(1)).toMatchObject({
        status: "stopped",
        stopReason: "idle",
        billedSeconds: 30 * 60,
      });
      expect(machine.state).toBe("terminated");
    });

    it("starts over after work, after a missing reading and after a change by the renter", async () => {
      await minutes(25);
      machine.gpuUse = 60;
      expect((await minutes(1)).idleSince).toBeNull();
      machine.gpuUse = 2;
      await minutes(8);
      machine.gpuUse = null;
      expect((await minutes(1)).idleSince).toBeNull();
      machine.gpuUse = 0;
      await minutes(5);
      expect(await setIdleStop(db, jobId, other, null)).toBeNull();
      expect((await setIdleStop(db, jobId, me, 15))!.idleSince).toBeNull();
      expect((await minutes(15)).status).toBe("running");
      expect((await minutes(1)).status).toBe("stopped");
    });

    it("does not count time in which nobody looked", async () => {
      await minutes(25);
      // The provider does not answer, or the worker is away. The job may have run all along.
      advance(18 * 60_000);
      expect(await minutes(1)).toMatchObject({ status: "running", idleSince: clock });
      expect((await minutes(9)).status).toBe("running");
      expect((await minutes(1)).status).toBe("stopped");
    });

    it("does not stop a machine whose renter just switched it off", async () => {
      await minutes(25);
      await setIdleStop(db, jobId, me, null);
      // What a pass that read the old row would do.
      expect(await markStopping(db, jobId, "idle", clock, undefined, 10)).toBe(false);
      expect((await job()).status).toBe("running");
    });
  });
});
