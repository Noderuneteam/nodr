import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import {
  activateDisk,
  credit,
  ensureAccount,
  finishComputeJob,
  getBalance,
  HOLDER_MIN_RUNS,
  markLaunching,
  markRunning,
  recordHolderSample,
  replaceOffers,
  setProviderJobId,
  type Db,
} from "@noderune/db";
import { loadPerksConfig } from "@noderune/core";
import { createTestDb } from "@noderune/db/testing";
import { loadComputeConfig } from "@noderune/compute";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";

const ORIGIN = "https://app.example.test";
const NOW = new Date("2027-01-15T12:00:00Z");
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl laptop";
const user = privateKeyToAccount(generatePrivateKey());
const admin = privateKeyToAccount(generatePrivateKey());

const config = loadApiConfig({
  NODERUNE_NETWORK: "mainnet",
  DATABASE_URL: "postgres://unused",
  PAYMENT_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
  APP_ORIGIN: ORIGIN,
  ADMIN_ADDRESSES: admin.address,
});

describe("compute routes", () => {
  let db: Db;

  const build = (env: Record<string, string>, perks: Record<string, string> = {}) =>
    createApp({
      db,
      config,
      chainId: 4663,
      verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => null,
      now: () => NOW,
      compute: loadComputeConfig(env),
      perks: loadPerksConfig(perks),
    });
  let app: ReturnType<typeof build>;

  beforeEach(async () => {
    db = await createTestDb();
    await replaceOffers(db, "runpod", [
      {
        offerId: "rtx-a5000",
        gpuTypeId: "NVIDIA RTX A5000",
        name: "RTX A5000",
        memoryGb: 24,
        diskGb: 50,
        costPerHourMicro: 276_850n,
        pricePerHourMicro: 359_905n,
        availability: "low",
        diskAvailability: "low",
      },
      {
        offerId: "h100-80gb",
        gpuTypeId: "NVIDIA H100 80GB HBM3",
        name: "H100",
        memoryGb: 80,
        diskGb: 50,
        costPerHourMicro: 4_396_850n,
        pricePerHourMicro: 5_715_905n,
        availability: "none",
        diskAvailability: "none",
      },
    ]);
    for (const a of [user.address, admin.address]) {
      const id = await ensureAccount(db, a);
      await credit(db, { accountId: id, kind: "deposit", amount: 5_000_000n, key: `dep-${a}` });
    }
    app = build({ COMPUTE_PROVIDER: "runpod", COMPUTE_POD_PREFIX: "noderune-stg-" });
  });
  afterEach(async () => {
    await db.close();
  });

  const req = (path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) =>
    app.request(path, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        ...(init.cookie ? { cookie: init.cookie } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
  async function login(signer: PrivateKeyAccount): Promise<string> {
    const { nonce } = (await (await app.request("/api/v1/auth/nonce")).json()) as { nonce: string };
    const message = createSiweMessage({
      address: signer.address,
      chainId: 4663,
      domain: "app.example.test",
      nonce,
      uri: ORIGIN,
      version: "1",
      issuedAt: NOW,
    });
    const res = await req("/api/v1/auth/verify", {
      body: { message, signature: await signer.signMessage({ message }) },
    });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }
  const good = { offerId: "rtx-a5000", imageId: "pytorch-2.8", minutes: 120, sshPublicKey: KEY };

  it("opens programs through a secret link, without an SSH key", async () => {
    app = build({ COMPUTE_PROVIDER: "runpod", COMPUTE_ACCESS: "all", COMPUTE_POD_PREFIX: "noderune-stg-" });
    const cookie = await login(user);
    const rent = (body: object) => req("/api/v1/compute/jobs", { cookie, body });
    const { sshPublicKey: _, ...noKey } = good;
    expect((await rent(noKey)).status).toBe(400);
    const res = await rent({ ...noKey, imageId: "comfyui" });
    expect(res.status).toBe(201);
    const job = (await res.json()) as any;
    expect(job.webUrl).toBeNull();
    const token = async () =>
      (
        await db.query<{ t: string | null }>("SELECT web_token AS t FROM compute_jobs WHERE id = $1", [
          job.id,
        ])
      ).rows[0]!.t;
    const secret = await token();
    expect(secret).toMatch(/^[0-9a-f]{48}$/);
    expect(JSON.stringify(job)).not.toContain(secret);

    await markLaunching(db, job.id, NOW, { status: "queued" }, NOW);
    await setProviderJobId(db, job.id, "pod1234567");
    await markRunning(db, job.id, NOW, { host: "203.0.113.1", port: 40000, username: "root" });
    const path = `/api/v1/compute/jobs/${job.id}`;
    expect(((await (await req(path, { cookie })).json()) as any).webUrl).toBe(
      `https://pod1234567-8791.proxy.runpod.net/open/${secret}`,
    );
    expect(((await (await req(path, { cookie })).json()) as any).ssh).toBeNull();
    expect((await req(path, { cookie: await login(admin) })).status).toBe(404);
    await finishComputeJob(db, job.id, {
      status: "stopped",
      reason: "user",
      billedSeconds: 60,
      chargeMicro: 1n,
    });
    expect(await token()).toBeNull();
    expect(((await (await req(path, { cookie })).json()) as any).webUrl).toBeNull();
  });

  it("sells kept disks, attaches them and sets the automatic stop", async () => {
    const env = { COMPUTE_PROVIDER: "runpod", COMPUTE_ACCESS: "all", COMPUTE_POD_PREFIX: "noderune-stg-" };
    const cookie = await login(user);
    const post = (path: string, body: unknown) => req(`/api/v1/compute/${path}`, { cookie, body });
    const buy = (sizeGb = 50, name = "My models") => post("disks", { name, sizeGb });

    app = build(env);
    expect(await (await req("/api/v1/compute/offers")).json()).toMatchObject({ disks: { open: false } });
    expect(await (await buy()).json()).toEqual({ error: "disk_full" });
    app = build({ ...env, COMPUTE_STORAGE_GB: "500" });
    expect(await (await req("/api/v1/compute/offers")).json()).toMatchObject({
      disks: { open: true, pricePerGbDayUsd: "0.004000", path: "/workspace" },
    });
    expect((await req("/api/v1/compute/disks", { body: { name: "a", sizeGb: 50 } })).status).toBe(401);
    expect((await buy(5)).status).toBe(400);
    expect((await buy(50, "<b>")).status).toBe(400);
    const made = await buy();
    expect(made.status).toBe(201);
    const disk = (await made.json()) as any;
    expect(disk).toMatchObject({ name: "My models", status: "creating", pricePerDayUsd: "0.200000" });

    expect(await (await post("jobs", { ...good, diskId: disk.id })).json()).toEqual({
      error: "disk_not_ready",
    });
    await activateDisk(db, disk.id, "vol1234567", NOW);
    const job = await post("jobs", { ...good, diskId: disk.id, idleStopMinutes: 30 });
    expect(job.status).toBe(201);
    const { id, ...view } = (await job.json()) as any;
    expect(view).toMatchObject({ diskId: disk.id, idleStopMinutes: 30, idleSince: null });
    expect(await (await post(`disks/${disk.id}/delete`, {})).json()).toEqual({ error: "disk_in_use" });
    const list = (await (await req("/api/v1/compute/disks", { cookie })).json()) as any;
    expect(list.disks).toMatchObject([{ id: disk.id, jobId: id, status: "ready" }]);

    expect(await (await post(`jobs/${id}/idle-stop`, { minutes: null })).json()).toMatchObject({
      idleStopMinutes: null,
    });
    expect((await post(`jobs/${id}/idle-stop`, { minutes: 5 })).status).toBe(400);
    const stranger = await login(admin);
    const theirs = (path: string, body: unknown) =>
      req(`/api/v1/compute/${path}`, { cookie: stranger, body });
    expect((await theirs(`jobs/${id}/idle-stop`, { minutes: 30 })).status).toBe(404);
    expect((await theirs(`disks/${disk.id}/delete`, {})).status).toBe(404);
    expect((await theirs("jobs", { ...good, diskId: disk.id })).status).toBe(404);
  });

  it("sells agent seats at one price, only while they are open", async () => {
    const env = { COMPUTE_PROVIDER: "runpod", COMPUTE_ACCESS: "all", COMPUTE_POD_PREFIX: "noderune-stg-" };
    const cookie = await login(user);
    const seats = async () => (await (await req("/api/v1/compute/seats")).json()) as any;
    const take = (key = KEY) => req("/api/v1/compute/seats", { cookie, body: { sshPublicKey: key } });

    expect(await seats()).toMatchObject({ open: false, total: 0 });
    app = build(env);
    expect(await (await take()).json()).toEqual({ error: "seats_closed" });

    app = build({ ...env, COMPUTE_SEATS: "1" });
    expect(await seats()).toMatchObject({ open: false, machine: null }); // the machine type is not on offer
    expect((await take()).status).toBe(503);
    const box = (costPerHourMicro: bigint) =>
      replaceOffers(db, "runpod", [
        {
          offerId: "box-2",
          gpuTypeId: "cpu:cpu3c:2",
          name: "2 vCPU",
          memoryGb: 4,
          diskGb: 20,
          costPerHourMicro,
          pricePerHourMicro: costPerHourMicro * 2n,
          availability: "high",
          diskAvailability: "high",
        },
      ]);
    await box(100_001n); // dearer than planned: none is sold
    expect((await seats()).open).toBe(false);
    await box(63_000n);
    expect(await seats()).toEqual({
      open: true,
      total: 1,
      taken: 0,
      priceUsd: "5.000000",
      days: 7,
      freeHours: 24,
      machine: { name: "2 vCPU", memoryGb: 4, diskGb: 20 },
    });
    expect((await req("/api/v1/compute/seats", { body: { sshPublicKey: KEY } })).status).toBe(401);
    expect((await take("nonsense")).status).toBe(400);
    const res = await take();
    expect(res.status).toBe(201);
    const job = (await res.json()) as any;
    expect(job).toMatchObject({
      seat: true,
      minutes: 10_080,
      reservedUsd: "5.000000",
      imageId: "agent-wallet",
    });
    expect(await seats()).toMatchObject({ open: false, taken: 1 });
    expect(await (await take()).json()).toEqual({ error: "open_job_exists" });
    const longer = await req(`/api/v1/compute/jobs/${job.id}/extend`, { cookie, body: { minutes: 60 } });
    expect(await longer.json()).toEqual({ error: "seat" });
  });

  it("lists fresh offers with prices and images, and nothing when compute is off", async () => {
    const body = (await (await req("/api/v1/compute/offers")).json()) as any;
    expect(body.enabled).toBe(true);
    expect(body.access).toBe("admins");
    expect(body.offers[0]).toEqual({
      id: "rtx-a5000",
      kind: "gpu",
      diskGb: 50,
      name: "RTX A5000",
      memoryGb: 24,
      pricePerHourUsd: "0.359905",
      availability: "low",
      diskAvailability: "low",
    });
    expect(body.images[3]).toEqual({
      id: "openclaw",
      kind: "cpu",
      label: "OpenClaw",
      about: expect.any(String),
      innerPort: 18789,
      web: false,
      minMemoryGb: null,
    });
    expect(body.images.map((i: { id: string }) => i.id)).toEqual([
      "coding-agents",
      "agent-wallet",
      "task-board",
      "openclaw",
      "comfyui",
      "transcribe",
      "fine-tune",
      "run-script",
      "jupyter",
      "local-model",
      "pytorch-2.8",
      "cuda-13.2",
      "ubuntu-24.04",
    ]);
    expect(JSON.stringify(body)).not.toContain("276850"); // provider cost stays internal

    app = build({});
    const off = (await (await req("/api/v1/compute/offers")).json()) as any;
    expect([off.enabled, off.offers]).toEqual([false, []]);
    expect((await req("/api/v1/compute/jobs", { body: good, cookie: await login(admin) })).status).toBe(503);
  });

  it("lets only admins rent while access is restricted, and validates every field", async () => {
    expect((await req("/api/v1/compute/jobs", { body: good })).status).toBe(401);
    const u = await login(user);
    expect(await (await req("/api/v1/compute/jobs", { body: good, cookie: u })).json()).toEqual({
      error: "compute_restricted",
    });

    const a = await login(admin);
    const bad = async (patch: object) =>
      (await (await req("/api/v1/compute/jobs", { body: { ...good, ...patch }, cookie: a })).json()) as any;
    expect((await bad({ minutes: 5 })).error).toBe("invalid_request");
    expect((await bad({ minutes: 721 })).error).toBe("invalid_request");
    expect((await bad({ imageId: "ubuntu:latest" })).error).toBe("invalid_request");
    expect((await bad({ imageId: "pytorch-9" })).error).toBe("unknown_image");
    expect((await bad({ imageId: "ubuntu-24.04" })).error).toBe("image_does_not_fit_machine");
    expect((await bad({ sshPublicKey: "ssh-rsa AAAA" })).error).toBe("invalid_ssh_key");
    expect((await bad({ offerId: "b200" })).error).toBe("unknown_offer");
    expect((await bad({ offerId: "h100-80gb" })).error).toBe("no_capacity");
  });

  it("gives holders 10% off, fixed with the order, and never sells below cost", async () => {
    const TOKEN = "0x7777777777777777777777777777777777777777";
    const perks = { TOKEN_ADDRESS: TOKEN, TOKEN_HOLDER_MIN: "100" };
    const accountId = await ensureAccount(db, admin.address);
    for (let i = 0; i < HOLDER_MIN_RUNS; i++)
      await recordHolderSample(db, TOKEN, [{ accountId, balanceRaw: 100n * 10n ** 18n }]);
    const order = async (p: Record<string, string>) => {
      app = build({ COMPUTE_PROVIDER: "runpod", COMPUTE_POD_PREFIX: "noderune-stg-" }, p);
      const cookie = await login(admin);
      const job = (await (await req("/api/v1/compute/jobs", { body: good, cookie })).json()) as any;
      await finishComputeJob(db, job.id, {
        status: "stopped",
        reason: "user",
        billedSeconds: 0,
        chargeMicro: 0n,
      });
      return job.pricePerHourUsd;
    };
    expect(await order(perks)).toBe("0.323915"); // 0.359905 less 10%, rounded up
    expect(await order({})).toBe("0.359905"); // no token configured
    expect(await order({ ...perks, TOKEN_HOLDER_MIN: "101" })).toBe("0.359905"); // holds too little
    expect(await order({ ...perks, TOKEN_DISCOUNT_GPU_BPS: "5000" })).toBe("0.276850"); // half off stops at our cost
  });

  it("holds the full price, shows the job only to its owner, and stops on request", async () => {
    const a = await login(admin);
    const res = await req("/api/v1/compute/jobs", { body: good, cookie: a });
    expect(res.status).toBe(201);
    const job = (await res.json()) as any;
    expect(job).toMatchObject({
      status: "queued",
      minutes: 120,
      pricePerHourUsd: "0.359905",
      reservedUsd: "0.719810",
      ssh: null,
    });
    const adminId = await ensureAccount(db, admin.address);
    expect(await getBalance(db, adminId)).toBe(5_000_000n - 719_810n);
    const stored = await db.query<{ ssh_public_key: string }>(
      "SELECT ssh_public_key FROM compute_jobs WHERE id = $1",
      [job.id],
    );
    expect(stored.rows[0]!.ssh_public_key).toBe(KEY.replace(" laptop", "")); // comment dropped

    expect((await (await req("/api/v1/compute/jobs", { body: good, cookie: a })).json()) as any).toEqual({
      error: "open_job_exists",
    });
    expect(
      await (await req(`/api/v1/compute/jobs/${job.id}/extend`, { body: { minutes: 30 }, cookie: a })).json(),
    ).toEqual({ error: "not_running" });
    expect(
      (await req(`/api/v1/compute/jobs/${job.id}/extend`, { body: { minutes: 5 }, cookie: a })).status,
    ).toBe(400);
    expect(
      (await req("/api/v1/compute/jobs/not-a-uuid/extend", { body: { minutes: 30 }, cookie: a })).status,
    ).toBe(404);

    app = build({ COMPUTE_PROVIDER: "runpod", COMPUTE_ACCESS: "all", COMPUTE_POD_PREFIX: "noderune-stg-" });
    const u = await login(user);
    expect((await req(`/api/v1/compute/jobs/${job.id}`, { cookie: u })).status).toBe(404);
    expect((await req(`/api/v1/compute/jobs/${job.id}/stop`, { method: "POST", cookie: u })).status).toBe(
      404,
    );
    const big = await req("/api/v1/compute/jobs", {
      body: { ...good, minutes: 720, offerId: "rtx-a5000" },
      cookie: u,
    });
    expect(big.status).toBe(201);

    expect((await req(`/api/v1/compute/jobs/${job.id}/stop`, { method: "POST", cookie: a })).status).toBe(
      202,
    );
    const seen = (await (await req(`/api/v1/compute/jobs/${job.id}`, { cookie: a })).json()) as any;
    expect(seen.stopRequested).toBe(true);
    const list = (await (await req("/api/v1/compute/jobs", { cookie: a })).json()) as any;
    expect(list.jobs.map((j: { id: string }) => j.id)).toEqual([job.id]);
  });

  it("refuses orders the balance or the capital limit cannot cover, without holding anything", async () => {
    const a = await login(admin);
    const adminId = await ensureAccount(db, admin.address);
    app = build({
      COMPUTE_PROVIDER: "runpod",
      COMPUTE_CAPITAL_USD: "0.1",
      COMPUTE_POD_PREFIX: "noderune-stg-",
    });
    expect((await (await req("/api/v1/compute/jobs", { body: good, cookie: a })).json()) as any).toEqual({
      error: "capacity_limit",
    });
    app = build({
      COMPUTE_PROVIDER: "runpod",
      COMPUTE_MAX_MINUTES: "1440",
      COMPUTE_POD_PREFIX: "noderune-stg-",
    });
    await replaceOffers(db, "runpod", [
      {
        offerId: "h100-80gb",
        gpuTypeId: "NVIDIA H100 80GB HBM3",
        name: "H100",
        memoryGb: 80,
        diskGb: 50,
        costPerHourMicro: 4_396_850n,
        pricePerHourMicro: 5_715_905n,
        availability: "high",
        diskAvailability: "high",
      },
    ]);
    const r = (await (
      await req("/api/v1/compute/jobs", { body: { ...good, offerId: "h100-80gb", minutes: 600 }, cookie: a })
    ).json()) as any;
    expect(r.error).toBe("insufficient_credit");
    expect(await getBalance(db, adminId)).toBe(5_000_000n);
  });
});
