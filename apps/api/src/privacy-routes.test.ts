import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAddress, verifyMessage, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { insertAnnouncements, insertWalletTransfers, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { generateStealthKeys, type Activity, type TransferEvent } from "@noderune/privacy";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";

const ORIGIN = "https://app.example.test";
const NOW = new Date("2027-01-15T12:00:00Z");
const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const CEX = getAddress("0x2000000000000000000000000000000000000002");
const WALLET = getAddress("0x1000000000000000000000000000000000000001");
const user = privateKeyToAccount(generatePrivateKey());
const admin = privateKeyToAccount(generatePrivateKey());
const keys = generateStealthKeys();

const config = loadApiConfig({
  NODERUNE_NETWORK: "mainnet",
  DATABASE_URL: "postgres://unused",
  PAYMENT_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
  APP_ORIGIN: ORIGIN,
  ADMIN_ADDRESSES: admin.address,
});

describe("privacy routes", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let registry: Map<Address, Hex>;
  let activityCalls: Address[];
  let gate: Promise<void> | null;

  beforeEach(async () => {
    db = await createTestDb();
    registry = new Map([[WALLET, `${keys.spendingPublicKey}${keys.viewingPublicKey.slice(2)}` as Hex]]);
    activityCalls = [];
    gate = null;
    app = createApp({
      db,
      config,
      chainId: 4663,
      verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => null,
      now: () => NOW,
      privacy: {
        readMetaAddress: async (a) => registry.get(a) ?? "0x",
        sentCount: async () => 1,
        blockTime: async (b) => 1_800_000_000 + Number(b),
        activity: async (a): Promise<Activity> => {
          activityCalls.push(a);
          if (gate) await gate;
          const ev: TransferEvent = {
            token: USDG,
            from: CEX,
            to: a,
            value: 5n,
            blockNumber: 1n,
            logIndex: 0,
            txHash: `0x${"01".repeat(32)}`,
          };
          return {
            events: [ev],
            sentCount: 1,
            coverage: { tokens: [USDG], fromBlock: 0n, toBlock: 10n, complete: true, nativeTransfers: false },
          };
        },
      },
    });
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

  it("looks up stealth meta-addresses from the registry", async () => {
    expect(await (await req(`/api/v1/privacy/stealth/meta/${WALLET.toLowerCase()}`)).json()).toEqual({
      address: WALLET,
      registered: true,
      metaAddress: `st:eth:${keys.spendingPublicKey}${keys.viewingPublicKey.slice(2)}`,
    });
    expect(await (await req(`/api/v1/privacy/stealth/meta/${CEX}`)).json()).toEqual({
      address: CEX,
      registered: false,
      metaAddress: null,
    });
    registry.set(CEX, `0x04${"11".repeat(64)}`);
    expect(await (await req(`/api/v1/privacy/stealth/meta/${CEX}`)).json()).toMatchObject({
      registered: true,
      metaAddress: null,
      error: "invalid_registry_value",
    });
    expect((await req("/api/v1/privacy/stealth/meta/0x1234")).status).toBe(400);
  });

  it("serves the same announcement pages to everyone", async () => {
    await insertAnnouncements(
      db,
      4663,
      Array.from({ length: 3 }, (_, i) => ({
        blockNumber: BigInt(i + 1),
        logIndex: 0,
        txHash: `0x${(i + 1).toString(16).padStart(64, "0")}`,
        schemeId: 1n,
        stealthAddress: `0x${"ab".repeat(20)}`,
        caller: `0x${"cd".repeat(20)}`,
        ephemeralPubKey: `0x02${"11".repeat(32)}`,
        metadata: "0x07",
        viewTag: 7,
      })),
    );
    const first = (await (await req("/api/v1/privacy/stealth/announcements?limit=2")).json()) as {
      announcements: { id: string }[];
      next: string | null;
    };
    expect(first.announcements).toHaveLength(2);
    const second = (await (
      await req(`/api/v1/privacy/stealth/announcements?after=${first.next}&limit=2`)
    ).json()) as typeof first;
    expect(second).toMatchObject({ next: null });
    expect(second.announcements).toHaveLength(1);
    expect((await req("/api/v1/privacy/stealth/announcements?limit=5000")).status).toBe(400);
  });

  async function runFootprint(cookie: string, body: unknown) {
    const start = await req("/api/v1/privacy/footprint", { cookie, body });
    expect([200, 202]).toContain(start.status);
    const { id } = (await start.json()) as { id: string };
    for (let i = 0; i < 50; i++) {
      const job = (await (await req(`/api/v1/privacy/footprint/${id}`, { cookie })).json()) as {
        status: string;
        result?: { findings: { code: string }[] };
      };
      if (job.status === "done" || job.status === "failed") return { id, ...job };
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("job did not finish");
  }

  it("scores footprints as owner-only jobs, with admin labels", async () => {
    expect((await req("/api/v1/privacy/footprint", { body: { address: WALLET } })).status).toBe(401);
    const cookie = await login(user);
    const first = await runFootprint(cookie, { address: WALLET });
    expect(first.result!.findings.map((f) => f.code)).toEqual(["FIRST_FUNDER_PUBLIC"]);

    // Labels are admin-only; everyone else gets a 404. Jobs are visible to their owner only.
    const label = { address: CEX, kind: "exchange", name: "Some Exchange", source: "manual check" };
    expect((await req("/api/v1/admin/labels", { cookie, body: label })).status).toBe(404);
    const adminCookie = await login(admin);
    expect((await req(`/api/v1/privacy/footprint/${first.id}`, { cookie: adminCookie })).status).toBe(404);
    expect((await req("/api/v1/admin/labels", { cookie: adminCookie, body: label })).status).toBe(200);

    const second = await runFootprint(adminCookie, { address: WALLET });
    expect(second.result!.findings.map((f) => f.code)).toEqual(["FUNDED_BY_IDENTIFIED"]);
    expect(
      await (await req(`/api/v1/admin/labels/${CEX}`, { method: "DELETE", cookie: adminCookie })).json(),
    ).toEqual({ removed: true });
    expect(
      (
        await req("/api/v1/privacy/footprint", {
          cookie,
          body: { address: WALLET, ownWallets: Array(11).fill(CEX) },
        })
      ).status,
    ).toBe(400);
  });

  it("queues jobs one at a time and keeps one open job per account", async () => {
    const [a, b] = await Promise.all([admin, user].map(login));
    let open!: () => void;
    gate = new Promise<void>((r) => (open = r));
    const j1 = (await (
      await req("/api/v1/privacy/footprint", { cookie: a!, body: { address: WALLET } })
    ).json()) as { id: string; status: string };
    const j2res = await req("/api/v1/privacy/footprint", { cookie: b!, body: { address: CEX } });
    expect(j2res.status).toBe(202);
    const j2 = (await j2res.json()) as { id: string; status: string; position: number };
    expect(j2).toMatchObject({ status: "queued", position: 1 });
    // Asking again returns the open job instead of queueing another.
    const again = await req("/api/v1/privacy/footprint", { cookie: b!, body: { address: WALLET } });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(j2.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(activityCalls).toEqual([WALLET]); // one at a time
    open();
    gate = null;
    for (const [cookie, id] of [
      [a!, j1.id],
      [b!, j2.id],
    ] as const) {
      for (let i = 0; i < 50; i++) {
        const s = (
          (await (await req(`/api/v1/privacy/footprint/${id}`, { cookie })).json()) as { status: string }
        ).status;
        if (s === "done") break;
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    expect(activityCalls).toEqual([WALLET, CEX]);
  });

  it("tracks only the signed-in wallet and scores it from stored transfers without RPC reads", async () => {
    const cookie = await login(user);
    expect(await (await req("/api/v1/privacy/tracking", { cookie })).json()).toEqual({ tracking: null });
    const t = (await (await req("/api/v1/privacy/tracking", { cookie, body: {} })).json()) as {
      tracking: { address: string; backfill: string };
    };
    expect(t.tracking).toMatchObject({ address: user.address, backfill: "pending" });

    // Pending backfill: footprint still goes through the RPC job.
    await runFootprint(cookie, { address: user.address });
    expect(activityCalls).toEqual([user.address]);

    await insertWalletTransfersForTest(user.address);
    const res = await req("/api/v1/privacy/footprint", { cookie, body: { address: user.address } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      result: { findings: { code: string }[]; coverage: { complete: boolean } };
    };
    expect(body.status).toBe("done");
    expect(body.result.findings.map((f) => f.code)).toEqual(["FIRST_FUNDER_PUBLIC"]);
    expect(body.result.coverage.complete).toBe(true);
    expect(activityCalls).toHaveLength(1); // no new RPC history read

    // Another wallet is never served from the tracked data.
    await runFootprint(cookie, { address: WALLET });
    expect(activityCalls).toHaveLength(2);

    expect(await (await req("/api/v1/privacy/tracking", { method: "DELETE", cookie })).json()).toEqual({
      removed: true,
    });
    expect(await (await req("/api/v1/privacy/tracking", { cookie })).json()).toEqual({ tracking: null });
  });

  async function insertWalletTransfersForTest(address: Address) {
    const { rows } = await db.query<{ id: string }>("SELECT id FROM accounts WHERE address = $1", [
      address.toLowerCase(),
    ]);
    await db.query(
      "UPDATE tracked_wallets SET backfill_status = 'done', backfilled_to = 10 WHERE account_id = $1",
      [rows[0]!.id],
    );
    await insertWalletTransfers(db, 4663, [
      {
        address,
        token: USDG,
        blockNumber: 5n,
        logIndex: 0,
        txHash: `0x${"0a".repeat(32)}`,
        from: CEX,
        to: address,
        value: 9n,
      },
    ]);
  }
});
