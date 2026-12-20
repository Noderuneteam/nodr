import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadComputeConfig } from "@noderune/compute";
import {
  createApiKey,
  credit,
  ensureAccount,
  finishComputeJob,
  getBalance,
  listApiKeys,
  markLaunching,
  markRunning,
  openAiCall,
  replaceOffers,
  revokeApiKey,
  setProviderJobId,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import { sha256 } from "./http.js";

// Rentals count for the day they are made on in the database, so this clock has to be the real one.
const NOW = new Date();
const owner = privateKeyToAccount(generatePrivateKey()).address;
const secretOf = (n: number) => `ndr_${String(n).padStart(43, "0")}`;
const SCRIPT = { machine: "rtx-a5000", program: "run-script", minutes: 60 };

let db: Db;
let app: ReturnType<typeof createApp>;
let accountId: string;

const build = (env: Record<string, string> = {}) =>
  createApp({
    db,
    config: loadApiConfig({
      NODERUNE_NETWORK: "mainnet",
      DATABASE_URL: "postgres://unused",
      PAYMENT_RECEIVER_ADDRESS: owner,
      APP_ORIGIN: "https://app.example.test",
    }),
    chainId: 4663,
    verifySiwe: async () => false,
    simulateAuthorization: async () => null,
    now: () => NOW,
    compute: loadComputeConfig({
      COMPUTE_PROVIDER: "runpod",
      COMPUTE_ACCESS: "all",
      COMPUTE_POD_PREFIX: "noderune-stg-",
      COMPUTE_CAPITAL_USD: "100",
      ...env,
    }),
  });
const key = async (n: number, dailyLimitMicro = 1_000_000n, canRent = true) =>
  (await createApiKey(db, {
    accountId,
    name: `key ${n}`,
    keyHash: sha256(secretOf(n)),
    hint: "abcd",
    dailyLimitMicro,
    canRent,
  }))!;
/** No cookie and no Origin header: this is what a program sends. */
const ask = async (path: string, n: number | null, body?: unknown) => {
  const res = await app.request(`/api/gpu/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(n === null ? {} : { authorization: `Bearer ${secretOf(n)}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
};

beforeEach(async () => {
  db = await createTestDb();
  await replaceOffers(db, "runpod", [
    {
      offerId: "rtx-a5000",
      gpuTypeId: "NVIDIA RTX A5000",
      name: "RTX A5000",
      memoryGb: 24,
      diskGb: 50,
      costPerHourMicro: 200_000n,
      pricePerHourMicro: 360_000n,
      availability: "low",
      diskAvailability: "low",
    },
  ]);
  accountId = await ensureAccount(db, owner);
  await credit(db, { accountId, kind: "deposit", amount: 5_000_000n, key: "dep" });
  app = build();
});
afterEach(() => db.close());

describe("renting with an API key", () => {
  it("rents, shows how to reach the machine, and stops", async () => {
    const keyId = await key(1);
    const made = await ask("v1/rentals", 1, { ...SCRIPT, stopWhenIdleMinutes: 30 });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      status: "queued",
      machine: "rtx-a5000",
      heldUsd: "0.360000",
      url: null,
    });
    expect(await getBalance(db, accountId)).toBe(4_640_000n);

    const id = made.body.id as string;
    await markLaunching(db, id, NOW, { status: "queued" }, NOW);
    await setProviderJobId(db, id, "pod1234567");
    await markRunning(db, id, NOW, { host: "203.0.113.1", port: 40000, username: "root" });
    const running = await ask(`v1/rentals/${id}`, 1);
    expect(running.body.url).toMatch(/^https:\/\/pod1234567-8791\..*\/open\/[0-9a-f]{48}$/);
    expect(running.body.howToRunAScript).toHaveLength(6);
    // Nobody gave a key to log in with.
    expect(running.body.ssh).toBeNull();

    expect((await ask(`v1/rentals/${id}/stop`, 1, {})).body).toEqual({ id, status: "stopping" });
    await finishComputeJob(db, id, {
      status: "stopped",
      reason: "user",
      billedSeconds: 600,
      chargeMicro: 60_000n,
    });
    expect((await ask(`v1/rentals/${id}`, 1)).body).toMatchObject({ chargedUsd: "0.060000", url: null });
    expect((await listApiKeys(db, accountId)).find((k) => k.id === keyId)?.usedTodayMicro).toBe(60_000n);
  });

  it("only takes a key that may rent and is not switched off", async () => {
    const keyId = await key(1);
    await key(2, 1_000_000n, false);
    expect(await ask("v1/rentals", null)).toMatchObject({ status: 401, body: { error: "missing_key" } });
    expect((await ask("v1/rentals", 9)).status).toBe(401);
    expect(await ask("v1/rentals", 2, SCRIPT)).toMatchObject({
      status: 403,
      body: { error: "key_may_not_rent" },
    });
    expect((await ask("mcp", 2, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(403);
    await revokeApiKey(db, accountId, keyId);
    expect((await ask("v1/rentals", 1, SCRIPT)).status).toBe(401);
    expect(await getBalance(db, accountId)).toBe(5_000_000n);
  });

  it("keeps a key within its day, together with its AI answers", async () => {
    const keyId = await key(1, 400_000n);
    expect(await ask("v1/rentals", 1, { ...SCRIPT, minutes: 70 })).toMatchObject({
      status: 402,
      body: { error: "key_limit", availableUsd: "0.400000" },
    });
    const answer = () =>
      openAiCall(db, { keyId, accountId, model: "m", holdMicro: 50_000n, everyoneDailyMicro: 10_000_000n });
    await answer();
    expect((await ask("v1/rentals", 1, SCRIPT)).body).toMatchObject({
      error: "key_limit",
      availableUsd: "0.350000",
    });
    expect((await ask("v1/rentals", 1, { ...SCRIPT, minutes: 50 })).status).toBe(201);
    await answer();
    await expect(answer()).rejects.toMatchObject({ reason: "key_limit" });
    expect(await getBalance(db, accountId)).toBe(5_000_000n - 300_000n - 100_000n);
  });

  it("shows and stops only what this key rented", async () => {
    await key(1);
    await key(2);
    const { body } = await ask("v1/rentals", 1, SCRIPT);
    expect((await ask("v1/rentals", 2)).body).toEqual({ rentals: [] });
    expect((await ask(`v1/rentals/${body.id}`, 2)).status).toBe(404);
    expect((await ask(`v1/rentals/${body.id}/stop`, 2, {})).status).toBe(404);
    expect((await ask("v1/rentals", 2, SCRIPT)).body.error).toBe("open_job_exists");
    expect((await ask("v1/rentals", 1)).body.rentals).toHaveLength(1);
    expect((await ask("v1/rentals/x", 1)).status).toBe(404);
  });

  it("says what is wrong in its own words, and follows the rules of the site", async () => {
    await key(1);
    const wrong = async (over: object) => (await ask("v1/rentals", 1, { ...SCRIPT, ...over })).body;
    expect(await wrong({ machine: "toaster" })).toMatchObject({ error: "unknown_machine" });
    expect(await wrong({ program: "toaster" })).toMatchObject({ error: "unknown_program" });
    expect(await wrong({ program: "ubuntu-24.04" })).toMatchObject({ error: "program_does_not_fit_machine" });
    expect(await wrong({ program: "pytorch-2.8" })).toMatchObject({ fields: ["sshPublicKey"] });
    expect(await wrong({ minutes: 5 })).toMatchObject({ error: "invalid_request", fields: ["minutes"] });
    expect(await wrong({ machine: undefined })).toMatchObject({ fields: ["machine"] });
    app = build({ COMPUTE_ACCESS: "admins" });
    expect(await wrong({})).toMatchObject({ error: "compute_restricted" });
    expect((await ask("v1/machines", null)).body).toMatchObject({ open: false });
    expect(await getBalance(db, accountId)).toBe(5_000_000n);
  });
});

describe("the same over the Model Context Protocol", () => {
  const rpc = (method: string, params?: object, id: number | undefined = 1) =>
    ask("mcp", 1, { jsonrpc: "2.0", ...(id ? { id } : {}), method, ...(params ? { params } : {}) });
  const call = async (name: string, args: object = {}) => {
    const { result } = (await rpc("tools/call", { name, arguments: args })).body;
    return { isError: result.isError as boolean, said: JSON.parse(result.content[0].text) };
  };

  it("introduces itself and lists its tools", async () => {
    await key(1);
    expect((await rpc("initialize", { protocolVersion: "2025-06-18" })).body.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "noderune-gpu" },
    });
    expect((await rpc("initialize", { protocolVersion: "1999" })).body.result.protocolVersion).toBe(
      "2025-11-25",
    );
    const { tools } = (await rpc("tools/list")).body.result;
    expect(tools.map((t: { name: string }) => t.name)).toEqual([
      "gpu_list",
      "gpu_rent",
      "gpu_status",
      "gpu_stop",
    ]);
    expect(await ask("mcp", 1, { jsonrpc: "2.0", method: "notifications/initialized" })).toEqual({
      status: 202,
      body: null,
    });
    expect((await rpc("nothing")).body.error.code).toBe(-32601);
    expect((await rpc("tools/call", { name: "nothing" })).body.error.code).toBe(-32602);
    expect((await ask("mcp", 1, "hm")).body.error.code).toBe(-32600);
    expect((await ask("mcp", 1)).status).toBe(405);
    expect((await ask("mcp", null, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  });

  it("lists, rents, looks and stops", async () => {
    await key(1);
    expect((await call("gpu_list")).said).toMatchObject({
      open: true,
      machines: [{ id: "rtx-a5000", pricePerHourUsd: "0.360000" }],
    });
    expect(await call("gpu_rent", { ...SCRIPT, minutes: 600 })).toMatchObject({ isError: true });
    const { isError, said } = await call("gpu_rent", SCRIPT);
    expect(isError).toBe(false);
    expect((await call("gpu_status")).said.rentals).toHaveLength(1);
    expect((await call("gpu_status", { id: said.id })).said).toMatchObject({ id: said.id, status: "queued" });
    expect(await call("gpu_stop")).toMatchObject({ isError: true, said: { fields: ["id"] } });
    expect((await call("gpu_stop", { id: said.id })).said).toEqual({ id: said.id, status: "stopping" });
  });
});
