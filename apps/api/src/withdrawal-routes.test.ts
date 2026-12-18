import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyMessage } from "viem";
import { createSiweMessage } from "viem/siwe";
import { credit, ensureAccount, getBalance, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";

const ORIGIN = "https://app.example.test";
const NOW = new Date("2027-01-15T12:00:00Z");
const user = privateKeyToAccount(generatePrivateKey());
const admin = privateKeyToAccount(generatePrivateKey());
const env = {
  NODERUNE_NETWORK: "mainnet",
  DATABASE_URL: "postgres://unused",
  PAYMENT_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
  APP_ORIGIN: ORIGIN,
  ADMIN_ADDRESSES: admin.address,
};

describe("withdrawal routes", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  const build = (patch: Record<string, string>) =>
    createApp({
      db,
      config: loadApiConfig({ ...env, ...patch }),
      chainId: 4663,
      verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => null,
      now: () => NOW,
    });
  const call = (path: string, cookie = "", body?: unknown) =>
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (r: Response | Promise<Response>) => (await (await r).json()) as Record<string, any>;
  async function login(signer = user) {
    const { nonce } = await json(call("/api/v1/auth/nonce"));
    const message = createSiweMessage({
      address: signer.address,
      chainId: 4663,
      domain: "app.example.test",
      nonce,
      uri: ORIGIN,
      version: "1",
      issuedAt: NOW,
    });
    const res = await call("/api/v1/auth/verify", "", {
      message,
      signature: await signer.signMessage({ message }),
    });
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }

  beforeEach(async () => {
    db = await createTestDb();
    app = build({ PAYMENTS: "on" });
    await credit(db, {
      accountId: await ensureAccount(db, user.address),
      kind: "deposit",
      amount: 1_000_000_000n,
      key: "d",
    });
  });
  afterEach(() => db.close());

  it("is closed together with top-ups, and then shows no address to pay to", async () => {
    app = build({});
    const cookie = await login();
    expect((await call("/api/v1/withdrawals", cookie, { amountUsd: "5" })).status).toBe(503);
    expect((await call("/api/v1/topup/usdg", cookie, {})).status).toBe(503);
    expect(await json(call("/api/v1/payment-info"))).toMatchObject({ open: false, receiver: null });
    expect(await json(call("/api/v1/withdrawals", cookie))).toMatchObject({
      open: false,
      withdrawableUsd: "1000.00",
    });
  });

  it("needs a session and our own origin", async () => {
    expect((await call("/api/v1/withdrawals", "", { amountUsd: "5" })).status).toBe(401);
    const cookie = await login();
    // A page that still shows another account gets nothing and can do nothing.
    const asOther = (method: string) =>
      app.request("/api/v1/withdrawals", {
        method,
        headers: { origin: ORIGIN, cookie, "x-account": admin.address, "content-type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify({ amountUsd: "5" }) } : {}),
      });
    for (const m of ["GET", "POST"]) {
      const r = await asOther(m);
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "other_account" });
    }
    expect(
      (
        await app.request("/api/v1/withdrawals", {
          headers: { cookie, "x-account": user.address.toLowerCase() },
        })
      ).status,
    ).toBe(200);
    const foreign = await app.request("/api/v1/withdrawals", {
      method: "POST",
      headers: { origin: "https://evil.example", cookie },
      body: "{}",
    });
    expect(foreign.status).toBe(403);
  });

  it("withdraws to the signed-in wallet, whatever the request says", async () => {
    const cookie = await login();
    const res = await call("/api/v1/withdrawals", cookie, {
      amountUsd: "12.5",
      to: admin.address,
      recipient: admin.address,
    });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ status: "queued", amountUsd: "12.50", to: user.address });
    expect((await call("/api/v1/withdrawals", cookie, { amountUsd: "1" })).status).toBe(409);
    const list = await json(call("/api/v1/withdrawals", cookie));
    expect(list).toMatchObject({ balanceUsd: "987.50", withdrawableUsd: "987.50" });
    expect(list.withdrawals).toHaveLength(1);
  });

  it("rejects bad amounts", async () => {
    const cookie = await login();
    for (const amountUsd of ["-5", "1e3", "0x10", "", "1.0000001", 5, null]) {
      app = build({ PAYMENTS: "on" }); // fresh rate limits
      expect((await call("/api/v1/withdrawals", cookie, { amountUsd })).status, String(amountUsd)).toBe(400);
    }
    expect((await call("/api/v1/withdrawals", cookie, { amountUsd: "0" })).status).toBe(402);
    expect((await call("/api/v1/withdrawals", cookie, { amountUsd: "1000.01" })).status).toBe(402);
  });

  it("lets an admin decide large ones and nobody else", async () => {
    const cookie = await login();
    const boss = await login(admin);
    const w = await json(call("/api/v1/withdrawals", cookie, { amountUsd: "all" }));
    expect(w.status).toBe("review");
    expect((await call("/api/v1/admin/withdrawals", cookie)).status).toBe(404);
    expect(
      (
        await call(`/api/v1/admin/withdrawals/${w.id}/decision`, cookie, {
          decision: "approve",
          reason: "mine",
        })
      ).status,
    ).toBe(404);
    expect(await json(call("/api/v1/admin/withdrawals", boss))).toMatchObject({
      openWithdrawalsUsd: "1000.00",
      balancesUsd: "0.00",
    });
    const decide = () =>
      call(`/api/v1/admin/withdrawals/${w.id}/decision`, boss, { decision: "approve", reason: "checked" });
    expect((await decide()).status).toBe(200);
    expect((await decide()).status).toBe(409);
    expect((await call(`/api/v1/withdrawals/${w.id}/cancel`, cookie, {})).status).toBe(409);
  });

  it("lets the owner cancel while it waits, not someone else", async () => {
    const cookie = await login();
    const boss = await login(admin);
    const w = await json(call("/api/v1/withdrawals", cookie, { amountUsd: "all" }));
    expect((await call(`/api/v1/withdrawals/${w.id}/cancel`, boss, {})).status).toBe(409);
    expect(await json(call(`/api/v1/withdrawals/${w.id}/cancel`, cookie, {}))).toMatchObject({
      status: "returned",
    });
    expect(await getBalance(db, await ensureAccount(db, user.address))).toBe(1_000_000_000n);
  });
});
