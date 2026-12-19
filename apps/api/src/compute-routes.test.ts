import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import {
  credit,
  ensureAccount,
  finishComputeJob,
  getBalance,
  HOLDER_MIN_RUNS,
  recordHolderSample,
  replaceOffers,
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
    });
    expect(body.images[2]).toEqual({
      id: "openclaw",
      kind: "cpu",
      label: "OpenClaw",
      about: expect.any(String),
      innerPort: 18789,
    });
    expect(body.images.map((i: { id: string }) => i.id)).toEqual([
      "coding-agents",
      "task-board",
      "openclaw",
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
      },
    ]);
    const r = (await (
      await req("/api/v1/compute/jobs", { body: { ...good, offerId: "h100-80gb", minutes: 600 }, cookie: a })
    ).json()) as any;
    expect(r.error).toBe("insufficient_credit");
    expect(await getBalance(db, adminId)).toBe(5_000_000n);
  });
});
