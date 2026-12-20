import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { verifyMessage } from "viem";
import { createSiweMessage } from "viem/siwe";
import { addThreat, insertRoot, listActiveThreats, transitionRoot, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { buildDataset, verifyProof } from "@noderune/immunity";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";

const ORIGIN = "https://app.example.test";
const NOW = new Date("2027-01-15T12:00:00Z");
const BAD = "0x00000000000000000000000000000000000000ba";
const user = privateKeyToAccount(generatePrivateKey());
const admin = privateKeyToAccount(generatePrivateKey());
const TX = `0x${"ab".repeat(32)}`;

const config = loadApiConfig({
  NODERUNE_NETWORK: "mainnet",
  DATABASE_URL: "postgres://unused",
  PAYMENT_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
  APP_ORIGIN: ORIGIN,
  ADMIN_ADDRESSES: admin.address,
});

describe("immunity routes", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    db = await createTestDb();
    app = createApp({
      db,
      config,
      chainId: 4663,
      verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => null,
      now: () => NOW,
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

  it("files reports with a session, normalizes targets and refuses bad ones", async () => {
    expect((await req("/api/v1/reports", { body: { kind: "tx", target: TX } })).status).toBe(401);
    const cookie = await login(user);
    const created = await req("/api/v1/reports", {
      cookie,
      body: { kind: "domain", target: "HTTPS://Claim.Evil-Site.xyz/airdrop" },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      kind: "domain",
      target: "claim.evil-site.xyz",
      status: "pending",
    });
    const again = await req("/api/v1/reports", {
      cookie,
      body: { kind: "domain", target: "claim.evil-site.xyz" },
    });
    expect(again.status).toBe(200);

    expect((await req("/api/v1/reports", { cookie, body: { kind: "tx", target: "0x1234" } })).status).toBe(
      400,
    );
    expect(
      (await req("/api/v1/reports", { cookie, body: { kind: "address", target: user.address } })).status,
    ).toBe(400);
    const mine = (await (await req("/api/v1/reports", { cookie })).json()) as { reports: unknown[] };
    expect(mine.reports).toHaveLength(1);
  });

  it("lets only admins see and decide the review queue, once", async () => {
    const cookie = await login(user);
    const r = (await (
      await req("/api/v1/reports", { cookie, body: { kind: "address", target: BAD } })
    ).json()) as { id: string };
    await db.query("UPDATE threat_reports SET status = 'needs_review'");

    expect((await req("/api/v1/admin/reports", { cookie })).status).toBe(404);
    const adminCookie = await login(admin);
    const queue = (await (await req("/api/v1/admin/reports", { cookie: adminCookie })).json()) as {
      reports: { id: string }[];
    };
    expect(queue.reports.map((x) => x.id)).toEqual([r.id]);

    const path = `/api/v1/admin/reports/${r.id}/decision`;
    expect((await req(path, { cookie, body: { decision: "reject", reason: "nope" } })).status).toBe(404);
    expect(
      (await req(path, { cookie: adminCookie, body: { decision: "list", reason: "confirmed drainer" } }))
        .status,
    ).toBe(400);
    const ok = await req(path, {
      cookie: adminCookie,
      body: { decision: "list", reason: "confirmed drainer", targets: [{ kind: "address", value: BAD }] },
    });
    expect(await ok.json()).toMatchObject({ status: "verified", listed: 1 });
    expect(
      (await req(path, { cookie: adminCookie, body: { decision: "reject", reason: "changed mind" } })).status,
    ).toBe(409);
    expect(await listActiveThreats(db)).toEqual([
      { kind: "address", value: BAD, reason: "confirmed drainer" },
    ]);
  });

  it("serves proofs against the on-chain root that verify, and the public dataset", async () => {
    expect(await (await req(`/api/v1/threats/proof?kind=address&value=${BAD}`)).json()).toMatchObject({
      listed: false,
      root: null,
    });

    await addThreat(db, { kind: "address", value: BAD, reason: "drainer", source: "seed" });
    await addThreat(db, { kind: "domain", value: "evil-claim.xyz", reason: "phishing", source: "seed" });
    const ds = buildDataset(await listActiveThreats(db));
    const row = (await insertRoot(db, {
      root: ds.root,
      leafCount: ds.leafCount,
      datasetHash: ds.datasetHash,
      dataset: ds.entries,
    }))!;
    // Built but not on-chain yet: proofs still answer from the (empty) on-chain state.
    expect(await (await req(`/api/v1/threats/proof?kind=address&value=${BAD}`)).json()).toMatchObject({
      listed: false,
    });

    await transitionRoot(db, row.id, ["built"], "confirmed", { chainId: 4663, onchainVersion: 1n });
    const proof = (await (
      await req(`/api/v1/threats/proof?kind=domain&value=https://app.EVIL-claim.xyz/`)
    ).json()) as {
      listed: boolean;
      leaf: `0x${string}`;
      root: `0x${string}`;
      proof: `0x${string}`[];
    };
    expect(proof.listed).toBe(false); // subdomains are separate leaves on-chain
    const exact = (await (
      await req(`/api/v1/threats/proof?kind=domain&value=evil-claim.xyz`)
    ).json()) as typeof proof;
    expect(exact.listed).toBe(true);
    expect(verifyProof(exact.root, exact.leaf, exact.proof)).toBe(true);

    const root = (await (await req("/api/v1/threats/root")).json()) as {
      onchain: { id: string; onchainVersion: string };
    };
    expect(root.onchain.onchainVersion).toBe("1");
    const dataset = (await (await req(`/api/v1/threats/dataset/${root.onchain.id}`)).json()) as {
      entries: unknown[];
    };
    expect(dataset.entries).toHaveLength(2);
    expect((await req("/api/v1/threats/dataset/abc")).status).toBe(404);
    expect((await req("/api/v1/threats/proof?kind=address&value=zzz")).status).toBe(400);
  });

  it("shows the way of a listed report, without who sent it or what they wrote", async () => {
    const cookie = await login(user);
    const filed = (await (
      await req("/api/v1/reports", {
        cookie,
        body: { kind: "domain", target: "https://evil-claim.xyz/mint", note: "my private story" },
      })
    ).json()) as { id: string };
    const stories = async () => {
      const text = await (await req("/api/v1/threats/reports")).text();
      expect(text).not.toContain("private story");
      expect(text.toLowerCase()).not.toContain(user.address.toLowerCase().slice(2));
      return (JSON.parse(text) as { reports: { target: string; published: unknown }[] }).reports;
    };
    expect(await stories()).toEqual([]);
    const listed = await req(`/api/v1/admin/reports/${filed.id}/decision`, {
      cookie: await login(admin),
      body: {
        decision: "list",
        reason: "hidden script",
        targets: [{ kind: "domain", value: "evil-claim.xyz" }],
      },
    });
    expect(listed.status).toBe(200);
    expect(await stories()).toMatchObject([
      {
        target: "evil-claim.xyz",
        entries: [{ value: "evil-claim.xyz", reason: "hidden script" }],
        published: null,
      },
    ]);
    const ds = buildDataset(await listActiveThreats(db));
    const row = (await insertRoot(db, { ...ds, dataset: ds.entries }))!;
    await transitionRoot(db, row.id, ["built"], "confirmed", {
      chainId: 4663,
      onchainVersion: 3n,
      txHash: TX,
    });
    expect(await stories()).toMatchObject([{ published: { root: ds.root, version: "3", txHash: TX } }]);
  });
});
