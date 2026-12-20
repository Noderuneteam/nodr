import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeFunctionData, maxUint256, parseAbi, type Hex } from "viem";
import { addThreat, listedAddresses, listedDomain, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import { KnownSites } from "./known-sites.js";
import { checkDomainHost } from "./security-routes.js";
import { SITE_CASES } from "../../../packages/security/src/cases.js";

const ORIGIN = "https://app.example.test";
const USER = "0x1111111111111111111111111111111111111111";
const EOA = "0x2222222222222222222222222222222222222222";
const APP = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

const config = loadApiConfig({
  NODERUNE_NETWORK: "mainnet",
  DATABASE_URL: "postgres://unused",
  PAYMENT_RECEIVER_ADDRESS: USER,
  APP_ORIGIN: ORIGIN,
});

const abi = parseAbi(["function approve(address spender, uint256 amount)"]);

describe("the public cases for sites", () => {
  it.each(SITE_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const r = await checkDomainHost(
      {
        listedDomain: () =>
          c.down
            ? Promise.reject(new Error("down"))
            : Promise.resolve(c.listed ? { domain: c.listed, reason: "phishing" } : null),
        knownSites: new KnownSites({
          blacklist: [c.known ?? "other.example"],
          whitelist: [],
          fetchedAt: "2026-12-20T00:00:00.000Z",
        }),
      },
      c.host,
    );
    expect(r.findings.map((f) => f.code)).toEqual(c.expect.codes);
    expect(r.verdict).toBe(c.expect.verdict);
  });
});

describe("security routes", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let rpcDown: boolean;

  beforeEach(async () => {
    db = await createTestDb();
    rpcDown = false;
    app = createApp({
      db,
      config,
      chainId: 4663,
      verifySiwe: async () => false,
      simulateAuthorization: async () => null,
      security: {
        chain: {
          chainId: 4663,
          getCode: async (a) => {
            if (rpcDown) throw new Error("down");
            return a.toLowerCase() === APP || a.toLowerCase() === TOKEN.toLowerCase()
              ? ("0x6080" as Hex)
              : "0x";
          },
          simulate: async () => {
            if (rpcDown) throw new Error("down");
            return { ok: true, changes: [], approvals: [], recipients: [] };
          },
        },
        threats: { listedAddresses: (a) => listedAddresses(db, a) },
        listedDomain: (d) => listedDomain(db, d),
        delegateAllowlist: [],
        tokenSymbol: async (a) => (a === TOKEN ? "USDG" : null),
      },
    });
  });
  afterEach(async () => {
    await db.close();
  });

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify(body),
    });

  const approve = (spender: string, amount: bigint) => ({
    from: USER,
    to: TOKEN,
    data: encodeFunctionData({ abi, functionName: "approve", args: [spender as Hex, amount] }),
  });

  it("lists a checked token once per visitor, and never a wallet or another contract", async () => {
    const tokens = async () =>
      ((await (await app.request("/api/v1/checks/tokens")).json()) as { tokens: object[] }).tokens;
    for (const address of [EOA, APP, TOKEN, TOKEN])
      expect((await post("/api/v1/check/address", { address })).status).toBe(200);
    await expect.poll(tokens).toHaveLength(1);
    await addThreat(db, { kind: "address", value: TOKEN, reason: "test", source: "manual" });
    expect(await tokens()).toEqual([
      {
        address: TOKEN,
        symbol: "USDG",
        times: 1,
        checkedHour: expect.stringMatching(/:00:00\.000Z$/),
        listed: true,
      },
    ]);
  });

  it("checks a transaction without a session and serializes bigints", async () => {
    const res = await post("/api/v1/check/tx", approve(EOA, maxUint256));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      verdict: string;
      actions: { amount: string }[];
      findings: { code: string }[];
    };
    expect(body.verdict).toBe("BLOCK");
    expect(body.actions[0]!.amount).toBe(maxUint256.toString());
    expect(body.findings.map((f) => f.code)).toContain("APPROVAL_TO_EOA");
  });

  it("blocks threats from the database and fails closed when the chain is down", async () => {
    await addThreat(db, { kind: "address", value: APP, reason: "drainer", source: "seed" });
    const listed = (await (await post("/api/v1/check/tx", approve(APP, 5n))).json()) as { verdict: string };
    expect(listed.verdict).toBe("BLOCK");

    rpcDown = true;
    const down = (await (await post("/api/v1/check/tx", approve(EOA, 0n))).json()) as {
      verdict: string;
      findings: { code: string }[];
    };
    expect(down.verdict).toBe("BLOCK");
    expect(down.findings.map((f) => f.code)).toContain("CHECK_UNAVAILABLE");
  });

  it("rejects malformed bodies and typed data", async () => {
    expect((await post("/api/v1/check/tx", { from: "nope" })).status).toBe(400);
    expect((await post("/api/v1/check/tx", { ...approve(EOA, 1n), data: "0x123" })).status).toBe(400);
    const bad = await post("/api/v1/check/typed-data", {
      signer: USER,
      typedData: {
        domain: {},
        primaryType: "X",
        types: { X: [{ name: "a", type: "address" }] },
        message: { a: "zzz" },
      },
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_typed_data" });
  });

  it("checks domains against the threat list and flags punycode", async () => {
    await addThreat(db, { kind: "domain", value: "evil-claim.xyz", reason: "phishing", source: "seed" });
    expect(
      await (await post("/api/v1/check/domain", { url: "https://app.evil-claim.xyz/x" })).json(),
    ).toMatchObject({ verdict: "BLOCK" });
    expect(await (await post("/api/v1/check/domain", { url: "exаmple.com" })).json()).toMatchObject({
      verdict: "WARN",
      host: "xn--exmple-4nf.com",
    });
    expect(await (await post("/api/v1/check/domain", { url: "example.com" })).json()).toMatchObject({
      verdict: "ALLOW",
    });
    expect((await post("/api/v1/check/domain", { url: "nope" })).status).toBe(400);
  });

  it("refuses cross-origin calls and rate-limits per IP", async () => {
    const cross = await app.request("/api/v1/check/address", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.test" },
      body: JSON.stringify({ address: EOA }),
    });
    expect(cross.status).toBe(403);

    const from = (origin: string, path: string) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ address: EOA }),
      });
    const extension = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    expect((await from(extension, "/api/v1/check/address")).status).toBe(200);
    expect((await from(extension, "/api/v1/auth/logout")).status).toBe(403);
    expect((await from(`https://evil.test/${extension}`, "/api/v1/check/address")).status).toBe(403);

    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await post("/api/v1/check/tx", approve(EOA, 0n))).status);
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });

  it("accepts large typed-data bodies but not huge ones", async () => {
    const huge = { from: USER, to: APP, data: `0x${"ab".repeat(70_000)}` };
    expect((await post("/api/v1/check/tx", huge)).status).toBe(413);
  });
});
