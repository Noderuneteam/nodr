import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ComputeLimitError,
  createComputeJob,
  credit,
  getBalance,
  getComputeJob,
  InsufficientCreditError,
  listOffers,
  requestComputeStop,
  type ComputeJob,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import {
  createMockProvider,
  loadComputeConfig,
  ProviderError,
  reservationFor,
  type MockProvider,
} from "@noderune/compute";
import { extendComputeJob, markRunning, markStopping } from "@noderune/db";
import {
  BOOT_TIMEOUT_MS,
  refreshOffers,
  sweepOrphans,
  TERMINATE_GRACE_MS,
  tickCompute,
  type ComputeWorkerDeps,
} from "./worker.js";

const ME = "0x1000000000000000000000000000000000000001";
const OTHER = "0x2000000000000000000000000000000000000002";
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const PRICE = 1_000_000n; // $1/h: easy arithmetic
const COST = 700_000n;

describe("GPU rental worker", () => {
  let db: Db;
  let me: string;
  let other: string;
  let clock: Date;
  let provider: MockProvider;
  let deps: ComputeWorkerDeps;
  let events: string[];
  const config = { ...loadComputeConfig({ COMPUTE_PROVIDER: "mock" }), balanceBufferMicro: 0n };

  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const tick = () => tickCompute(deps);
  const order = (
    accountId: string,
    minutes = 60,
    overrides: Partial<Parameters<typeof createComputeJob>[1]> = {},
  ) =>
    createComputeJob(db, {
      accountId,
      provider: "mock",
      offerId: "rtx-a5000",
      gpuTypeId: "NVIDIA RTX A5000",
      imageId: "pytorch-2.8",
      diskGb: 50,
      sshPublicKey: KEY,
      costPerHourMicro: COST,
      pricePerHourMicro: PRICE,
      maxSeconds: minutes * 60,
      reserveMicro: reservationFor(minutes * 60, PRICE),
      capitalMicro: 100_000_000n,
      ...overrides,
    });
  const job = async (id: string) => (await getComputeJob(db, id)) as ComputeJob;

  beforeEach(async () => {
    db = await createTestDb();
    const ins = async (a: string) =>
      (await db.query<{ id: string }>("INSERT INTO accounts (address) VALUES ($1) RETURNING id", [a]))
        .rows[0]!.id;
    me = await ins(ME);
    other = await ins(OTHER);
    await credit(db, { accountId: me, kind: "deposit", amount: 10_000_000n, key: "dep-me" });
    await credit(db, { accountId: other, kind: "deposit", amount: 10_000_000n, key: "dep-other" });
    clock = new Date("2027-01-01T00:00:00Z");
    provider = createMockProvider({ now: () => clock, bootMs: 30_000 });
    events = [];
    deps = { db, provider, config, now: () => clock, log: (e) => events.push(e) };
  });
  afterEach(async () => {
    await db.close();
  });

  describe("agent seats", () => {
    const WEEK = 7 * 86_400_000;
    const PRICE_OF_WEEK = 5_000_000n;
    const seat = (accountId: string, total = 2) =>
      order(accountId, 7 * 1440, {
        offerId: "box-2",
        imageId: "agent-wallet",
        gpuTypeId: "cpu:cpu3c:2",
        costPerHourMicro: 63_000n,
        pricePerHourMicro: 29_762n, // below cost on purpose
        reserveMicro: PRICE_OF_WEEK,
        capitalMicro: 0n, // the number of seats counts, not this
        seat: { total },
      });
    const started = async (accountId: string) => {
      const j = await seat(accountId);
      await tick();
      advance(30_000);
      await tick();
      expect((await job(j.id)).status).toBe("running");
      return j;
    };
    const end = async (id: string) => {
      await tick();
      await tick();
      return job(id);
    };

    it("runs the whole week for one price", async () => {
      const j = await started(me);
      expect(await getBalance(db, me)).toBe(5_000_000n);
      advance(WEEK - 60_000);
      await tick();
      expect((await job(j.id)).status).toBe("running");
      advance(60_000);
      expect(await end(j.id)).toMatchObject({
        status: "stopped",
        stopReason: "deadline",
        chargedMicro: PRICE_OF_WEEK,
      });
      expect(await getBalance(db, me)).toBe(5_000_000n);
    });

    it("costs nothing when stopped on the first day, and the full price after it", async () => {
      const a = await started(me);
      advance(86_400_000);
      await requestComputeStop(db, a.id, me, clock);
      expect((await end(a.id)).chargedMicro).toBe(0n);
      expect(await getBalance(db, me)).toBe(10_000_000n);
      const b = await started(other);
      advance(86_400_000 + 61_000);
      await requestComputeStop(db, b.id, other, clock);
      expect((await end(b.id)).chargedMicro).toBe(PRICE_OF_WEEK);
    });

    it("charges only the part that ran when the machine was lost", async () => {
      const j = await started(me);
      advance(WEEK / 2);
      provider.machines.delete((await job(j.id)).providerJobId!);
      expect(await end(j.id)).toMatchObject({
        stopReason: "provider_lost",
        chargedMicro: PRICE_OF_WEEK / 2n,
      });
    });

    it("sells one per account and not more than there are", async () => {
      const a = await started(me);
      await expect(seat(me)).rejects.toMatchObject({ reason: "open_job_exists" });
      await expect(seat(other, 1)).rejects.toMatchObject({ reason: "seats_full" });
      // Beside a seat an account can still rent by the hour, and only seats cannot be extended.
      await order(me);
      await expect(
        extendComputeJob(db, {
          jobId: a.id,
          accountId: me,
          extraSeconds: 600,
          maxTotalSeconds: 10_000_000,
          reserveFor: reservationFor,
          extraWorstCostMicro: () => 0n,
          capitalMicro: 10n ** 12n,
          now: clock,
        }),
      ).rejects.toMatchObject({ reason: "seat" });
      // Given back for free: open for someone else, but not for the same account again.
      await requestComputeStop(db, a.id, me, clock);
      await end(a.id);
      await expect(seat(me)).rejects.toMatchObject({ reason: "seat_used" });
      expect((await seat(other, 1)).seatPriceMicro).toBe(PRICE_OF_WEEK);
    });

    it("does not count time that already ran against the provider balance", async () => {
      await started(me);
      advance(6 * 86_400_000);
      // Left to pay for the seat: one day and the allowance, about 1.54 dollars. The new hour needs 0.94.
      deps.provider = { ...provider, balanceMicro: async () => 2_600_000n };
      const j = await order(other);
      await tick();
      expect((await job(j.id)).status).toBe("launching");
    });
  });

  it("launches, runs, stops on request and charges only the minutes used", async () => {
    const j = await order(me, 60);
    expect(await getBalance(db, me)).toBe(9_000_000n); // the full hour is held
    await tick();
    let s = await job(j.id);
    expect(s.status).toBe("launching");
    expect(s.providerJobId).toMatch(/^[0-9a-f]{14}$/);
    expect(s.sshPublicKey).toBeNull(); // dropped once the machine exists
    expect(provider.machines.get(s.providerJobId!)!.req.sshPublicKey).toBe(KEY);
    // Provider backstop: rental length plus the boot allowance.
    expect(provider.machines.get(s.providerJobId!)!.req.stopAt.getTime() - clock.getTime()).toBe(
      3600_000 + 20 * 60_000,
    );

    advance(30_000);
    await tick();
    s = await job(j.id);
    expect(s.status).toBe("running");
    expect(s.startedAt).toEqual(clock);
    expect(s.ssh?.username).toBe("root");

    advance(20 * 60_000 + 5_000);
    expect(await requestComputeStop(db, j.id, other, clock)).toBe(false); // not the owner
    expect(await requestComputeStop(db, j.id, me, clock)).toBe(true);
    const pressed = (await job(j.id)).stopRequestedAt!;
    advance(14_000); // the worker notices a tick later; billing still ends at the press
    await tick();
    s = await job(j.id);
    expect(s.status).toBe("stopped");
    expect(s.stopReason).toBe("user");
    expect(s.billedSeconds).toBe(Math.ceil((pressed.getTime() - s.startedAt!.getTime()) / 60_000) * 60);
    expect(s.chargedMicro).toBe((PRICE * BigInt(s.billedSeconds!)) / 3600n);
    expect(await getBalance(db, me)).toBe(10_000_000n - s.chargedMicro!);
    expect(provider.machines.get(s.providerJobId!)!.state).toBe("terminated");
    expect(s.ssh).toBeNull();
  });

  it("lets a queued rental through when only another queued one would not fit", async () => {
    const worst = (COST * BigInt(60 * 60 + 20 * 60)) / 3600n + 1n;
    provider = createMockProvider({ now: () => clock, balanceMicro: worst + worst / 2n });
    deps = { ...deps, provider };
    const first = await order(me, 60);
    const second = await order(other, 60);
    await tick();
    const states = [(await job(first.id)).status, (await job(second.id)).status];
    expect(states.sort()).toEqual(["failed", "launching"]);
  });

  it("leaves a machine alone that another provider runs, until that one has stopped it", async () => {
    const j = await order(me, 60);
    await tick();
    advance(30_000);
    await tick();
    deps = { ...deps, provider: { ...createMockProvider(), name: "off" } };
    advance(5 * 60_000);
    await tick();
    expect((await job(j.id)).status).toBe("running");
    expect(events).toContain("compute.other_provider");
    advance(2 * 3600_000);
    await tick();
    expect((await job(j.id)).status).toBe("stopped");
  });

  it("stops at the deadline and charges exactly the reservation", async () => {
    const j = await order(me, 10);
    await tick();
    advance(30_000);
    await tick();
    advance(10 * 60_000 + 40_000); // the tick lands after the deadline
    await tick();
    const s = await job(j.id);
    expect(s.status).toBe("stopped");
    expect(s.stopReason).toBe("deadline");
    expect(s.billedSeconds).toBe(600);
    expect(s.chargedMicro).toBe(reservationFor(600, PRICE));
  });

  it("adopts the machine after a lost launch reply instead of starting a second one", async () => {
    const j = await order(me);
    provider.loseNextLaunchReply = true;
    await tick();
    expect((await job(j.id)).providerJobId).toBeNull();
    await tick();
    const s = await job(j.id);
    expect(s.providerJobId).not.toBeNull();
    expect(provider.machines.size).toBe(1);
    expect(s.launchAttempts).toBe(1);
  });

  it("releases everything when the provider has no capacity or the machine never boots", async () => {
    const a = await order(me);
    provider.failNext.launch = new ProviderError("no_capacity", 409);
    await tick();
    let s = await job(a.id);
    expect([s.status, s.stopReason, s.chargedMicro]).toEqual(["failed", "no_capacity", 0n]);
    expect(await getBalance(db, me)).toBe(10_000_000n);

    const slow = createMockProvider({ now: () => clock, bootMs: 60 * 60_000 });
    deps = { ...deps, provider: slow };
    const b = await order(me);
    await tick();
    advance(BOOT_TIMEOUT_MS + 15_000);
    await tick();
    s = await job(b.id);
    expect([s.status, s.stopReason, s.chargedMicro]).toEqual(["failed", "boot_timeout", 0n]);
    expect([...slow.machines.values()][0]!.state).toBe("terminated");
    expect(await getBalance(db, me)).toBe(10_000_000n);
  });

  it("ends billing when the provider loses or stops the machine", async () => {
    const j = await order(me);
    await tick();
    advance(30_000);
    await tick();
    advance(5 * 60_000);
    provider.machines.clear(); // e.g. the worker restarted with the mock, or the host died
    await tick();
    const s = await job(j.id);
    expect([s.status, s.stopReason, s.billedSeconds]).toEqual(["stopped", "provider_lost", 300]);
  });

  it("ends a rental the renter locked or changed from inside the machine, billed to the moment it was seen", async () => {
    for (const change of ["locked", "disk", "image"] as const) {
      const j = await order(me);
      await tick();
      advance(30_000);
      await tick();
      advance(3 * 60_000);
      const m = provider.machines.get((await job(j.id)).providerJobId!)!;
      if (change === "locked") m.locked = true;
      if (change === "disk") m.diskGb = 500;
      if (change === "image") m.image = "attacker/miner:latest";
      await tick();
      const s = await job(j.id);
      expect([change, s.status, s.stopReason, s.billedSeconds]).toEqual([change, "stopped", "tampered", 180]);
      expect(m.state).toBe("terminated");
      advance(60_000);
    }
  });

  it("keeps running when one status read fails, and still enforces the deadline", async () => {
    const j = await order(me, 10);
    await tick();
    advance(30_000);
    await tick();
    provider.failNext.get = new ProviderError("unavailable", 503);
    advance(60_000);
    await tick();
    expect((await job(j.id)).status).toBe("running");
    advance(10 * 60_000);
    provider.failNext.get = new ProviderError("unavailable", 503);
    await tick();
    expect((await job(j.id)).stopReason).toBe("deadline");
  });

  it("retries a failed terminate and bills to the decision time, not the retry", async () => {
    const j = await order(me);
    await tick();
    advance(30_000);
    await tick();
    advance(2 * 60_000);
    await requestComputeStop(db, j.id, me, clock);
    provider.failNext.terminate = new ProviderError("unavailable", 503);
    await tick();
    expect((await job(j.id)).status).toBe("stopping");
    advance(30 * 60_000);
    await tick();
    const s = await job(j.id);
    expect([s.status, s.billedSeconds]).toEqual(["stopped", 120]);
  });

  it("refuses to launch past the provider balance and closes rentals when compute is switched off", async () => {
    const poor = createMockProvider({ now: () => clock, balanceMicro: 100_000n });
    deps = { ...deps, provider: poor };
    const a = await order(me);
    await tick();
    expect((await job(a.id)).stopReason).toBe("capital");

    deps = { ...deps, provider };
    const b = await order(me);
    await tick();
    advance(30_000);
    await tick();
    advance(3 * 60_000);
    deps = { ...deps, config: { ...config, COMPUTE_PROVIDER: "off" } };
    await tick();
    const s = await job(b.id);
    expect([s.status, s.stopReason, s.billedSeconds]).toEqual(["stopped", "disabled", 180]);
  });

  it("terminates machines no open rental owns, and only its own prefix", async () => {
    const j = await order(me);
    await tick();
    const kept = (await job(j.id)).providerJobId!;
    // A machine from a crashed earlier attempt, one of a closed rental, one with a foreign name.
    const stray = await provider.launch({
      clientRef: "00000000-0000-4000-8000-000000000000",
      gpuTypeId: "g",
      image: "i",
      minCudaVersion: null,
      diskGb: 20,
      sshPublicKey: KEY,
      stopAt: new Date(clock.getTime() + 1e7),
    });
    provider.machines.get(stray.id)!.clientRef = "00000000-0000-4000-8000-000000000000";
    const foreign = await provider.launch({
      clientRef: "not-a-job",
      gpuTypeId: "g",
      image: "i",
      minCudaVersion: null,
      diskGb: 20,
      sshPublicKey: KEY,
      stopAt: new Date(clock.getTime() + 1e7),
    });
    provider.machines.get(foreign.id)!.clientRef = null; // list() only returns this deployment's prefix in real adapters
    expect(await sweepOrphans(deps)).toBe(2);
    expect(provider.machines.get(kept)!.state).not.toBe("terminated");
    expect(provider.machines.get(stray.id)!.state).toBe("terminated");
  });

  it("serialises orders: one open rental per account, a capital limit, and no leaked holds", async () => {
    await order(me);
    await expect(order(me)).rejects.toBeInstanceOf(ComputeLimitError);
    await expect(order(other, 60, { capitalMicro: 1_000n })).rejects.toMatchObject({ reason: "capital" });
    // Two 60-minute rentals fit 2 x cost, but the cap also counts each one's 20-minute provider slack.
    await expect(order(other, 60, { capitalMicro: COST * 2n })).rejects.toMatchObject({ reason: "capital" });
    await expect(order(other, 60, { reserveMicro: 50_000_000n })).rejects.toBeInstanceOf(
      InsufficientCreditError,
    );
    expect(await getBalance(db, other)).toBe(10_000_000n);
    const results = await Promise.allSettled([order(other), order(other)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await getBalance(db, other)).toBe(9_000_000n);
  });

  it("review fixes: no billing before login is possible, after a cancel, or while the machine is not running", async () => {
    // Running but no SSH endpoint yet: still booting, not billed.
    const a = await order(me);
    await tick();
    advance(30_000);
    const m = provider.machines.get((await job(a.id)).providerJobId!)!;
    await provider.get(m.id); // boots it
    m.ssh = null;
    await tick();
    expect((await job(a.id)).status).toBe("launching");
    m.ssh = { host: "203.0.113.10", port: 40001, username: "root" };
    advance(15_000);
    await tick();
    const running = await job(a.id);
    expect(running.startedAt).toEqual(clock); // billing starts at the observation, not the provider timestamp

    // The machine restarts (provider or the renter's pod-scoped key): billing stops.
    advance(3 * 60_000);
    m.state = "pending";
    m.createdAt = clock; // a restart boots again from now
    await tick();
    expect([(await job(a.id)).status, (await job(a.id)).stopReason, (await job(a.id)).billedSeconds]).toEqual(
      ["stopped", "provider_exited", 180],
    );

    // A cancel that lands while the worker is looking at the machine is never billed.
    const b = await order(me);
    await tick();
    await requestComputeStop(db, b.id, me, clock);
    expect(await markRunning(db, b.id, clock, { host: "h", port: 22, username: "root" })).toBe(false);
    advance(30_000);
    await tick();
    expect([(await job(b.id)).status, (await job(b.id)).chargedMicro]).toEqual(["failed", 0n]);
  });

  it("review fixes: retries stop at the boot allowance, and a stubborn terminate cannot hold credit forever", async () => {
    const a = await order(me);
    provider.failNext.launch = new ProviderError("timeout");
    await tick();
    advance(BOOT_TIMEOUT_MS + 60_000); // worker or provider API was down meanwhile
    await tick();
    expect([(await job(a.id)).status, (await job(a.id)).stopReason]).toEqual(["failed", "boot_timeout"]);
    expect(provider.machines.size).toBe(0); // no fresh machine launched for a stale rental

    const b = await order(me);
    await tick();
    advance(30_000);
    await tick();
    advance(60_000);
    await requestComputeStop(db, b.id, me, clock);
    const stubborn = {
      ...provider,
      terminate: async () => {
        throw new ProviderError("unauthorized", 401);
      },
    };
    deps = { ...deps, provider: stubborn };
    await tick();
    expect((await job(b.id)).status).toBe("stopping");
    advance(TERMINATE_GRACE_MS + 15_000);
    await tick();
    const closed = await job(b.id);
    expect([closed.status, closed.billedSeconds]).toEqual(["stopped", 60]);
    expect(await getBalance(db, me)).toBe(10_000_000n - closed.chargedMicro!);
  });

  it("review fixes: one machine that refuses to terminate does not shield the other orphans", async () => {
    const stop = new Date(clock.getTime() + 1e7);
    const ids = [];
    for (const ref of ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]) {
      ids.push(
        (
          await provider.launch({
            clientRef: ref,
            gpuTypeId: "g",
            image: "i",
            minCudaVersion: null,
            diskGb: 20,
            sshPublicKey: KEY,
            stopAt: stop,
          })
        ).id,
      );
    }
    provider.failNext.terminate = new ProviderError("unavailable", 503);
    expect(await sweepOrphans(deps)).toBe(1);
    expect(provider.machines.get(ids[1]!)!.state).toBe("terminated");
  });

  it("extends a running rental: holds the new total, moves the deadline and the provider backstop", async () => {
    const j = await order(me, 10);
    const extend = (minutes: number, at = clock) =>
      extendComputeJob(db, {
        jobId: j.id,
        accountId: me,
        extraSeconds: minutes * 60,
        maxTotalSeconds: 60 * 60,
        reserveFor: reservationFor,
        extraWorstCostMicro: (c) => (c * BigInt(minutes)) / 60n,
        capitalMicro: 100_000_000n,
        now: at,
      });
    await expect(extend(10)).rejects.toMatchObject({ reason: "not_running" });
    await tick();
    advance(30_000);
    await tick(); // running; the backstop is re-anchored to the real start
    const machine = provider.machines.get((await job(j.id)).providerJobId!)!;
    advance(8 * 60_000);
    const extended = await extend(20);
    expect(extended!.maxSeconds).toBe(30 * 60);
    expect(await getBalance(db, me)).toBe(10_000_000n - reservationFor(1800, PRICE)); // one hold, for the new total
    await expect(extend(40)).rejects.toMatchObject({ reason: "max_length" });
    await expect(
      extendComputeJob(db, {
        jobId: j.id,
        accountId: other,
        extraSeconds: 600,
        maxTotalSeconds: 3600,
        reserveFor: reservationFor,
        extraWorstCostMicro: () => 0n,
        capitalMicro: 1n << 60n,
        now: clock,
      }),
    ).resolves.toBeNull();
    await expect(extend(10, new Date(clock.getTime() + 22 * 60_000 - 30_000))).rejects.toMatchObject({
      reason: "too_late",
    });

    await tick();
    const started = (await job(j.id)).startedAt!;
    expect(machine.req.stopAt.getTime()).toBe(started.getTime() + 30 * 60_000 + 20 * 60_000);
    advance(5 * 60_000); // past the old 10-minute deadline
    await tick();
    expect((await job(j.id)).status).toBe("running");
    advance(20 * 60_000);
    await tick();
    const s = await job(j.id);
    expect([s.status, s.stopReason, s.billedSeconds, s.chargedMicro]).toEqual([
      "stopped",
      "deadline",
      1800,
      reservationFor(1800, PRICE),
    ]);
    expect(await getBalance(db, me)).toBe(10_000_000n - reservationFor(1800, PRICE));
  });

  it("an extension that cannot be paid changes nothing, and a stale deadline stop is refused", async () => {
    const j = await order(me, 10);
    await tick();
    advance(30_000);
    await tick();
    const before = await getBalance(db, me);
    await expect(
      extendComputeJob(db, {
        jobId: j.id,
        accountId: me,
        extraSeconds: 600,
        maxTotalSeconds: 86_400,
        reserveFor: () => 50_000_000n,
        extraWorstCostMicro: () => 0n,
        capitalMicro: 1n << 60n,
        now: clock,
      }),
    ).rejects.toBeInstanceOf(InsufficientCreditError);
    expect(await getBalance(db, me)).toBe(before);
    expect((await job(j.id)).maxSeconds).toBe(600);
    expect(await markStopping(db, j.id, "deadline", clock, 300)).toBe(false);
    expect((await job(j.id)).status).toBe("running");
  });

  it("refreshes offers from the catalog with markup and disk cost", async () => {
    expect(await refreshOffers(deps)).toBe(5);
    const offers = await listOffers(db, "mock", 60);
    const a5000 = offers.find((o) => o.offerId === "rtx-a5000")!;
    expect(a5000.costPerHourMicro).toBe(100n + 6_850n);
    expect(a5000.pricePerHourMicro).toBe(((100n + 6_850n) * 13_000n + 9_999n) / 10_000n);
    expect(offers.find((o) => o.offerId === "h100-80gb")!.availability).toBe("none");
    // Agent Box: own disk size (20 GB for 2 vCPU), so its own disk cost.
    expect(offers.find((o) => o.offerId === "box-2")!.costPerHourMicro).toBe(30n + 2_740n);
  });
});
