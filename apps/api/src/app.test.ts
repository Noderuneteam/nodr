import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyMessage, type Hex } from "viem";
import { createSiweMessage } from "viem/siwe";
import { usdgTypedData, type SeenPayment, type UsdgAuthorization } from "@noderune/chain";
import { credit, ensureAccount, recordDeposit, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";

const ORIGIN = "https://app.example.test";
const RECEIVER = "0x1111111111111111111111111111111111111111";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const NOW = new Date("2027-01-15T12:00:00Z");
const NOW_S = BigInt(NOW.getTime() / 1000);

const config = loadApiConfig({
  NODERUNE_NETWORK: "mainnet",
  DATABASE_URL: "postgres://unused",
  PAYMENT_RECEIVER_ADDRESS: RECEIVER,
  APP_ORIGIN: ORIGIN,
  PAYMENTS: "on",
});

const user = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());

describe("API", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let simulateResult: string | null;
  let seen: SeenPayment[];

  beforeEach(async () => {
    db = await createTestDb();
    simulateResult = null;
    seen = [];
    app = createApp({
      db,
      config,
      chainId: 4663,
      verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => simulateResult,
      findUnconfirmedPayments: async () => ({ payments: seen, safeBlock: 100n, headBlock: 200n }),
      now: () => NOW,
    });
  });
  afterEach(async () => {
    await db.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
      body: JSON.stringify(body),
    });

  async function siwe(signer = user, patch: Partial<Parameters<typeof createSiweMessage>[0]> = {}) {
    const { nonce } = (await (await app.request("/api/v1/auth/nonce")).json()) as { nonce: string };
    const message = createSiweMessage({
      address: signer.address,
      chainId: 4663,
      domain: "app.example.test",
      nonce,
      uri: ORIGIN,
      version: "1",
      issuedAt: NOW,
      ...patch,
    });
    return { message, signature: await signer.signMessage({ message }) };
  }

  async function login(signer = user): Promise<string> {
    const res = await post("/api/v1/auth/verify", await siwe(signer));
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-noderune_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    return cookie.split(";")[0]!;
  }

  it("serves health and payment info", async () => {
    expect((await app.request("/api/health")).status).toBe(200);
    const info = (await (await app.request("/api/v1/payment-info")).json()) as Record<string, unknown>;
    expect(info).toMatchObject({ chainId: 4663, receiver: RECEIVER, minTopupUsd: "1.00" });
  });

  it("signs in with SIWE and returns the balance", async () => {
    const cookie = await login();
    const accountId = await ensureAccount(db, user.address);
    await credit(db, { accountId, kind: "deposit", amount: 12_340_000n, key: "t1", memo: { asset: "USDG" } });
    const me = (await (await app.request("/api/v1/me", { headers: { cookie } })).json()) as Record<
      string,
      string
    >;
    expect(me.address).toBe(user.address);
    expect(me.balanceUsd).toBe("12.34");
    const ledger = (await (await app.request("/api/v1/ledger", { headers: { cookie } })).json()) as {
      entries: unknown[];
    };
    expect(ledger.entries).toHaveLength(1);
  });

  it("refuses to reuse a nonce", async () => {
    const body = await siwe();
    expect((await post("/api/v1/auth/verify", body)).status).toBe(200);
    const again = await post("/api/v1/auth/verify", body);
    expect(again.status).toBe(401);
    expect(await again.json()).toMatchObject({ reason: "unknown_nonce" });
  });

  it("refuses messages for another domain, chain, origin or time", async () => {
    const cases: Array<[Partial<Parameters<typeof createSiweMessage>[0]>, string]> = [
      [{ domain: "evil.example" }, "wrong_domain"],
      [{ chainId: 1 }, "wrong_chain"],
      [{ uri: "https://evil.example/login" }, "wrong_uri"],
      [{ issuedAt: new Date(NOW.getTime() - 3_600_000) }, "stale_message"],
      [{ expirationTime: new Date(NOW.getTime() - 1_000) }, "expired_message"],
    ];
    for (const [patch, reason] of cases) {
      const res = await post("/api/v1/auth/verify", await siwe(user, patch));
      expect(await res.json(), reason).toMatchObject({ reason });
    }
  });

  it("refuses a nonce that was never issued and a forged signature", async () => {
    const forged = createSiweMessage({
      address: user.address,
      chainId: 4663,
      domain: "app.example.test",
      nonce: "abcdefgh12345678",
      uri: ORIGIN,
      version: "1",
      issuedAt: NOW,
    });
    const r1 = await post("/api/v1/auth/verify", {
      message: forged,
      signature: await user.signMessage({ message: forged }),
    });
    expect(await r1.json()).toMatchObject({ reason: "unknown_nonce" });

    const { message } = await siwe(user);
    const r2 = await post("/api/v1/auth/verify", {
      message,
      signature: await other.signMessage({ message }),
    });
    expect(await r2.json()).toMatchObject({ reason: "bad_signature" });
  });

  it("blocks cross-origin writes and unauthenticated reads", async () => {
    const res = await post("/api/v1/auth/verify", await siwe(), { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    const noOrigin = await app.request("/api/v1/auth/logout", { method: "POST" });
    expect(noOrigin.status).toBe(403);
    expect((await app.request("/api/v1/me")).status).toBe(401);
    expect(
      (await app.request("/api/v1/me", { headers: { cookie: "__Host-noderune_session=forged" } })).status,
    ).toBe(401);
  });

  it("revokes the session on logout", async () => {
    const cookie = await login();
    expect((await post("/api/v1/auth/logout", {}, { cookie })).status).toBe(200);
    expect((await app.request("/api/v1/me", { headers: { cookie } })).status).toBe(401);
  });

  async function authorization(patch: Partial<UsdgAuthorization> = {}, signer = user) {
    const base: UsdgAuthorization = {
      from: user.address,
      to: RECEIVER,
      value: 5_000_000n,
      validAfter: 0n,
      validBefore: NOW_S + 3_600n,
      nonce: `0x${"cd".repeat(32)}` as Hex,
      signature: "0x",
      ...patch,
    };
    const signature = await signer.signTypedData(usdgTypedData(4663, USDG, base));
    return Object.fromEntries(
      Object.entries({ ...base, signature }).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]),
    );
  }

  it("queues a valid USDG authorization once", async () => {
    const cookie = await login();
    const body = await authorization();
    const res = await post("/api/v1/topup/usdg", body, { cookie });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const again = await post("/api/v1/topup/usdg", body, { cookie });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id });

    const status = await app.request(`/api/v1/topup/${id}`, { headers: { cookie } });
    expect(await status.json()).toMatchObject({ status: "pending", valueUsd: "5.00" });
  });

  it("hides another user's top-up", async () => {
    const cookie = await login();
    const res = await post("/api/v1/topup/usdg", await authorization(), { cookie });
    const { id } = (await res.json()) as { id: string };
    const otherCookie = await login(other);
    expect((await app.request(`/api/v1/topup/${id}`, { headers: { cookie: otherCookie } })).status).toBe(404);
  });

  it("rejects authorizations that pay someone else, come from someone else, or would revert", async () => {
    const cookie = await login();
    const wrongTo = await post("/api/v1/topup/usdg", await authorization({ to: other.address }), { cookie });
    expect(await wrongTo.json()).toMatchObject({ code: "WRONG_RECIPIENT" });

    const notMine = await post("/api/v1/topup/usdg", await authorization({ from: other.address }, other), {
      cookie,
    });
    expect(notMine.status).toBe(403);

    simulateResult = "insufficient balance";
    const reverts = await post(
      "/api/v1/topup/usdg",
      await authorization({ nonce: `0x${"ee".repeat(32)}` as Hex }),
      { cookie },
    );
    expect(await reverts.json()).toMatchObject({ code: "WOULD_REVERT" });
  });

  it("rejects malformed bodies without leaking internals", async () => {
    const cookie = await login();
    const res = await post("/api/v1/topup/usdg", { from: "nope" }, { cookie });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request" });
  });

  it("burns the nonce after a bad signature", async () => {
    const { message, signature } = await siwe(user);
    const bad = await post("/api/v1/auth/verify", {
      message,
      signature: await other.signMessage({ message }),
    });
    expect(await bad.json()).toMatchObject({ reason: "bad_signature" });
    const retry = await post("/api/v1/auth/verify", { message, signature });
    expect(await retry.json()).toMatchObject({ reason: "unknown_nonce" });
  });

  it("answers malformed JSON with 400", async () => {
    const res = await app.request("/api/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });

  it("answers a retried top-up from the database, even once the authorization is spent", async () => {
    const cookie = await login();
    const body = await authorization({ nonce: `0x${"ab".repeat(32)}` as Hex });
    const first = (await (await post("/api/v1/topup/usdg", body, { cookie })).json()) as { id: string };
    simulateResult = "authorization is used"; // the settler has submitted it meanwhile
    const retry = await post("/api/v1/topup/usdg", body, { cookie });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ id: first.id });
  });
});

describe("deposits endpoint", () => {
  it("lists credited deposits and payments still confirming, without duplicates", async () => {
    const db = await createTestDb();
    const tx1 = `0x${"01".repeat(32)}` as const;
    const tx2 = `0x${"02".repeat(32)}` as const;
    const app = createApp({
      db,
      config,
      chainId: 4663,
      verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => null,
      findUnconfirmedPayments: async () => ({
        payments: [
          { asset: "USDG", txHash: tx1, logIndex: 0, blockNumber: 90n, amountRaw: 1_000_000n }, // already credited
          { asset: "USDG", txHash: tx2, logIndex: 3, blockNumber: 150n, amountRaw: 2_000_000n },
        ],
        safeBlock: 100n,
        headBlock: 200n,
      }),
      now: () => NOW,
    });
    await recordDeposit(db, {
      chainId: 4663,
      txHash: tx1,
      logIndex: 0,
      blockNumber: 90n,
      asset: "USDG",
      payer: user.address,
      amountRaw: 1_000_000n,
      usdMicro: 1_000_000n,
    });
    const { nonce } = (await (await app.request("/api/v1/auth/nonce")).json()) as { nonce: string };
    const message = createSiweMessage({
      address: user.address,
      chainId: 4663,
      domain: "app.example.test",
      nonce,
      uri: ORIGIN,
      version: "1",
      issuedAt: NOW,
    });
    const login = await app.request("/api/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ message, signature: await user.signMessage({ message }) }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const body = (await (await app.request("/api/v1/deposits", { headers: { cookie } })).json()) as {
      deposits: Array<{ txHash: string; usd: string }>;
      confirming: Array<{ txHash: string }>;
    };
    expect(body.deposits).toHaveLength(1);
    expect(body.deposits[0]).toMatchObject({ txHash: tx1, usd: "1.00" });
    expect(body.confirming.map((p) => p.txHash)).toEqual([tx2]);
    await db.close();
  });
});

describe("RateLimiter", () => {
  it("evicts the oldest key instead of locking everyone out when full", async () => {
    const { RateLimiter } = await import("./rate-limit.js");
    const rl = new RateLimiter(1, 60_000, 2);
    expect(rl.take("a", 0)).toBe(true);
    expect(rl.take("b", 0)).toBe(true);
    expect(rl.take("c", 0)).toBe(true); // table full: "a" is evicted, "c" still served
    expect(rl.take("c", 1)).toBe(false); // but "c" is limited
  });
});
