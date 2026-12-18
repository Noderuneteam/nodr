import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyMessage, type Address } from "viem";
import { createSiweMessage } from "viem/siwe";
import {
  advanceCursor,
  credit,
  ensureAccount,
  insertPriceSample,
  paymentCursorName,
  recordDeposit,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import type { OwnWallets } from "./admin-routes.js";
import { loadApiConfig } from "./config.js";

const ORIGIN = "https://app.example.test";
const user = privateKeyToAccount(generatePrivateKey());
const admin = privateKeyToAccount(generatePrivateKey());
const at = (n: number) => `0x${n.toString().repeat(40)}` as Address;
const WALLETS: OwnWallets = {
  owner: at(4),
  contract: { address: at(1), wei: 10n ** 16n, usdgMicro: 100_000_000n },
  payout: { address: at(2), wei: 3n * 10n ** 15n, usdgMicro: 9_000_000n },
  settler: { address: at(3), wei: 2n * 10n ** 15n, usdgMicro: 0n },
};

describe("the owner's page", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let logged: { event: string; data?: Record<string, unknown> }[];
  let arriving = { wei: 0n, usdgMicro: 0n };
  let chainSays: boolean | null;
  const build = (ownWallets: () => Promise<OwnWallets>, admins = admin.address as string) =>
    createApp({
      db,
      config: loadApiConfig({
        NODERUNE_NETWORK: "mainnet",
        DATABASE_URL: "postgres://unused",
        PAYMENT_RECEIVER_ADDRESS: at(1),
        APP_ORIGIN: ORIGIN,
        ADMIN_ADDRESSES: admins,
        PAYMENTS: "on",
        WITHDRAW_AUTO_USD: "50",
      }),
      chainId: 4663,
      verifySiwe: async (address, message, signature) =>
        chainSays ?? verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => null,
      ownWallets,
      incoming: async () => arriving,
      log: (event, data) => void logged.push({ event, ...(data ? { data } : {}) }),
    });
  const call = (
    path: string,
    cookie = "",
    o: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) =>
    app.request(path, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"),
      headers: { origin: ORIGIN, "content-type": "application/json", cookie, ...o.headers },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    });
  const json = async (r: Response | Promise<Response>) => (await (await r).json()) as Record<string, any>;
  async function login(signer: typeof user) {
    const { nonce } = await json(call("/api/v1/auth/nonce"));
    const message = createSiweMessage({
      address: signer.address,
      chainId: 4663,
      domain: "app.example.test",
      nonce,
      uri: ORIGIN,
      version: "1",
    });
    const res = await call("/api/v1/auth/verify", "", {
      body: { message, signature: await signer.signMessage({ message }) },
    });
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }
  /** Every admin route there is, taken from the app itself, so that a new one is covered at once. */
  const adminRoutes = () => {
    const all = app.routes
      .filter((r) => r.path.startsWith("/api/v1/admin/") && r.method !== "ALL")
      .map((r) => `${r.method} ${r.path.replace(/:id/, crypto.randomUUID()).replace(/:address/, at(5))}`);
    return [...new Set(all)].map((r) => r.split(" ") as [string, string]);
  };
  const ask = (method: string, path: string, cookie: string) =>
    call(path, cookie, { method, ...(method === "POST" ? { body: {} } : {}) });

  beforeEach(async () => {
    db = await createTestDb();
    logged = [];
    arriving = { wei: 0n, usdgMicro: 0n };
    chainSays = null;
    await advanceCursor(db, paymentCursorName(4663, at(1)), 100n);
    app = build(async () => WALLETS);
  });
  afterEach(() => db.close());

  it("answers everyone else exactly like a path that does not exist", async () => {
    const cookie = await login(user);
    const missing = await call("/api/v1/nothing-here", cookie);
    const want = [missing.status, await missing.text()];
    const routes = adminRoutes();
    expect(routes.length).toBeGreaterThanOrEqual(11);
    for (const [method, path] of routes) {
      for (const who of [
        "",
        cookie,
        "__Host-noderune_session=made-up",
        `__Host-noderune_session=${"x".repeat(500)}`,
      ]) {
        const r = await ask(method, path, who);
        expect([r.status, await r.text()], `${method} ${path}`).toEqual(want);
      }
    }
  });

  it("cannot be talked into it with other spellings or headers", async () => {
    const cookie = await login(user);
    for (const path of [
      "/api/v1/admin",
      "/api/v1/admin/",
      "/api/v1/ADMIN/overview",
      "/api/v1//admin/overview",
      "/api/v1/%61dmin/overview",
      "/api/v1/admin%2foverview",
      "/api/v1/x/../admin/overview",
      "/api/v1/admin/overview/",
      "/api/v1/admin/overview?admin=true",
    ]) {
      expect((await call(path, cookie)).status, path).toBe(404);
    }
    for (const headers of [
      { "x-account": admin.address },
      { "x-forwarded-for": "127.0.0.1" },
      { "x-original-url": "/api/v1/admin/overview" },
      { "x-http-method-override": "GET" },
    ] as Record<string, string>[]) {
      const r = await call("/api/v1/admin/overview", cookie, { headers });
      expect(r.status).toBe(404);
    }
  });

  it("never takes the chain's word for who an admin is", async () => {
    chainSays = true;
    const tryAs = async (address: Address, signature: string) => {
      const { nonce } = await json(call("/api/v1/auth/nonce"));
      const message = createSiweMessage({
        address,
        chainId: 4663,
        domain: "app.example.test",
        nonce,
        uri: ORIGIN,
        version: "1",
      });
      return (await call("/api/v1/auth/verify", "", { body: { message, signature } })).status;
    };
    for (const junk of [
      `0x${"11".repeat(65)}`,
      `0x${"11".repeat(200)}`,
      await user.signMessage({ message: "x" }),
    ])
      expect(await tryAs(admin.address, junk)).toBe(401);
    // The same answer does let a smart wallet in, so the line above is what stops it.
    expect(await tryAs(user.address, `0x${"11".repeat(200)}`)).toBe(200);
    expect((await call("/api/v1/admin/overview", await login(admin))).status).toBe(200);
  });

  it("looks like a missing path even to somebody who asks too often", async () => {
    const seen = new Set<number>();
    for (let i = 0; i < 125; i++) seen.add((await call("/api/v1/admin/gate")).status);
    expect([...seen]).toEqual([404]);
  });

  it("does not give money back that may already have left", async () => {
    const accountId = await ensureAccount(db, user.address);
    await credit(db, { accountId, kind: "deposit", amount: 60_000_000n, key: "d" });
    expect(
      (await call("/api/v1/withdrawals", await login(user), { body: { amountUsd: "51" } })).status,
    ).toBeLessThan(300);
    await db.query("UPDATE withdrawals SET payer = $1, attempts = 3", [at(2)]);
    const cookie = await login(admin);
    const { withdrawals } = await json(call("/api/v1/admin/withdrawals", cookie));
    expect(withdrawals[0]).toMatchObject({ wasSigned: true, attempts: 3 });
    const decide = (body: object) =>
      call(`/api/v1/admin/withdrawals/${withdrawals[0].id}/decision`, cookie, {
        body: { decision: "return", reason: "not paid", ...body },
      });
    const first = await decide({});
    expect([first.status, await json(first)]).toEqual([409, { error: "was_sent" }]);
    expect((await decide({ checked: true })).status).toBe(200);
    expect(await json(decide({ checked: true }))).toEqual({ error: "already_decided" });
  });

  it("has no admins at all when none are set", async () => {
    app = build(async () => WALLETS, "");
    const cookie = await login(admin);
    for (const [method, path] of adminRoutes()) expect((await ask(method, path, cookie)).status).toBe(404);
  });

  it("asks an admin for a new signature after twelve hours, and shuts when they sign out", async () => {
    const cookie = await login(admin);
    expect((await call("/api/v1/admin/overview", cookie)).status).toBe(200);
    await db.query("UPDATE sessions SET created_at = now() - interval '12 hours 1 minute'", []);
    for (const [method, path] of adminRoutes()) {
      const r = await ask(method, path, cookie);
      if (path.endsWith("/gate")) expect(r.status).toBe(204);
      else expect([r.status, await json(r)], path).toEqual([401, { error: "sign_in_again" }]);
    }
    // The rest of the site does not mind.
    expect((await call("/api/v1/me", cookie)).status).toBe(200);
    const fresh = await login(admin);
    expect((await call("/api/v1/admin/overview", fresh)).status).toBe(200);
    await call("/api/v1/auth/logout", fresh, { body: {} });
    expect((await call("/api/v1/admin/overview", fresh)).status).toBe(404);
  });

  it("refuses an admin's browser when another site sends the request", async () => {
    const cookie = await login(admin);
    const r = await call(`/api/v1/admin/withdrawals/${crypto.randomUUID()}/decision`, cookie, {
      body: { decision: "approve", reason: "from elsewhere" },
      headers: { origin: "https://evil.example" },
    });
    expect(r.status).toBe(403);
  });

  it("writes down who was refused and what an admin did", async () => {
    const cookie = await login(user);
    await call("/api/v1/admin/overview", cookie);
    expect(logged).toContainEqual({
      event: "admin.refused",
      data: { address: user.address.toLowerCase(), path: "/api/v1/admin/overview" },
    });
    const path = `/api/v1/admin/withdrawals/${crypto.randomUUID()}/decision`;
    await call(path, await login(admin), { body: { decision: "approve", reason: "checked" } });
    expect(logged).toContainEqual({
      event: "admin.action",
      data: { address: admin.address.toLowerCase(), method: "POST", path, status: 409 },
    });
  });

  it("tells only admins that they are one", async () => {
    expect(await json(call("/api/v1/me", await login(user)))).not.toHaveProperty("admin");
    expect(await json(call("/api/v1/me", await login(admin)))).toMatchObject({ admin: true });
  });

  it("counts everything that belongs to users before calling anything spare", async () => {
    const accountId = await ensureAccount(db, user.address);
    await credit(db, { accountId, kind: "deposit", amount: 60_000_000n, key: "d" });
    // A running machine: 10 set aside, of which 4 came back so far.
    await db.query(
      "INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key) VALUES ($1, 'reserve', -10000000, 'r'), ($1, 'release', 4000000, 'l')",
      [accountId],
    );
    const mine = await login(user);
    expect((await call("/api/v1/withdrawals", mine, { body: { amountUsd: "51" } })).status).toBeLessThan(300);
    const cookie = await login(admin);
    // No price: the ETH counts for nothing.
    expect(await json(call("/api/v1/admin/overview", cookie))).toMatchObject({
      ethPriceUsd: null,
      owed: { balancesUsd: "3.00", heldUsd: "6.00", withdrawalsUsd: "51.00", totalUsd: "60.00" },
      spareUsd: "49.00",
      waiting: { withdrawals: 1, reports: 0 },
      chain: {
        owner: at(4),
        contract: { address: at(1), usdgUsd: "100.00", ethUsd: null },
        payout: { address: at(2), usdgMicro: "9000000" },
        settler: { address: at(3) },
      },
    });
    await insertPriceSample(db, 4663, 5n, 2_000_000_000n);
    expect(await json(call("/api/v1/admin/overview", cookie))).toMatchObject({
      ethPriceUsd: "2000.00",
      spareUsd: "69.00",
      chain: { contract: { ethUsd: "20.00" } },
    });

    // Paid in a moment ago: 30 USDG and 0.005 ETH after the watcher's last block, and 0.002 ETH it found no price for.
    arriving = { wei: 5n * 10n ** 15n, usdgMicro: 30_000_000n };
    await recordDeposit(db, {
      chainId: 4663,
      txHash: `0x${"ab".repeat(32)}`,
      logIndex: 0,
      blockNumber: 9n,
      asset: "ETH",
      payer: user.address,
      amountRaw: 2n * 10n ** 15n,
      usdMicro: null,
    });
    expect(await json(call("/api/v1/admin/overview", cookie))).toMatchObject({
      owed: { arrivingUsd: "44.00", totalUsd: "104.00" },
      spareUsd: "25.00",
    });
    // Not knowing how far the watcher got means not knowing what is spare.
    await db.query("DELETE FROM watcher_cursors", []);
    expect(await json(call("/api/v1/admin/overview", cookie))).toMatchObject({
      owed: { arrivingUsd: null },
      spareUsd: null,
    });
  });

  it("still shows what is owed when the chain cannot be read, and claims nothing is spare", async () => {
    app = build(async () => {
      throw new Error("rpc down");
    });
    expect(await json(call("/api/v1/admin/overview", await login(admin)))).toMatchObject({
      chain: null,
      spareUsd: null,
      owed: { totalUsd: "0.00" },
    });
  });
});
