import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeFunctionData,
  getAddress,
  hashTypedData,
  parseAbi,
  recoverTypedDataAddress,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { agentPaymentTypedData } from "@noderune/chain";
import { addThreat, listedAddresses, listedDomain, type Db } from "@noderune/db";
import type { SimCall } from "@noderune/security";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import { loadGuard } from "./guard.js";

const ORIGIN = "https://app.example.test";
const WALLET = getAddress("0x1111111111111111111111111111111111111111");
const OWNER = getAddress("0x2222222222222222222222222222222222222222");
const AGENT = getAddress("0x3333333333333333333333333333333333333333");
const SHOP = getAddress("0x4444444444444444444444444444444444444444");
const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const KEY = `0x${"11".repeat(32)}` as Hex;
const NOW = new Date("2026-12-21T12:00:00Z");

describe("the guard of agent wallets", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let sims: SimCall[];
  let state: { agent: Address; guard: Address; works: boolean; down: boolean };
  const guardAddress = privateKeyToAccount(KEY).address;

  beforeEach(async () => {
    db = await createTestDb();
    sims = [];
    state = { agent: AGENT, guard: guardAddress, works: true, down: false };
    const guard = loadGuard(
      {
        readContract: (async (q: { functionName: string; args?: unknown[] }) => {
          if (q.functionName === "isWallet") return q.args?.[0] === WALLET;
          return { owner: OWNER, agent: state.agent, guard: state.guard, nonce: 7n }[q.functionName];
        }) as never,
      },
      { AGENT_WALLET_FACTORY: USDG, GUARD_PRIVATE_KEY: KEY },
    )!;
    app = createApp({
      db,
      config: loadApiConfig({
        NODERUNE_NETWORK: "mainnet",
        DATABASE_URL: "postgres://unused",
        PAYMENT_RECEIVER_ADDRESS: OWNER,
        APP_ORIGIN: ORIGIN,
      }),
      chainId: 4663,
      verifySiwe: async () => false,
      simulateAuthorization: async () => null,
      now: () => NOW,
      guard,
      security: {
        chain: {
          chainId: 4663,
          getCode: async (a) => (a === USDG || a === WALLET ? "0x6080" : "0x"),
          simulate: async (call) => {
            if (state.down) throw new Error("down");
            sims.push(call);
            return state.works
              ? { ok: true, changes: [], approvals: [], recipients: [] }
              : { ok: false, error: "balance too low", changes: [], approvals: [], recipients: [] };
          },
        },
        threats: { listedAddresses: (a) => listedAddresses(db, a) },
        listedDomain: (d) => listedDomain(db, d),
        delegateAllowlist: [],
      },
    });
  });
  afterEach(() => db.close());

  const ask = async (change: Record<string, unknown> = {}) => {
    const res = await app.request("/api/v1/agent-wallet/payment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: WALLET, token: USDG, to: SHOP, amount: "2000000", ...change }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, never> & { findings: never[] } };
  };
  const codes = (r: Awaited<ReturnType<typeof ask>>) => r.body.findings.map((f: { code: string }) => f.code);

  it("signs exactly the payment it checked", async () => {
    const r = await ask();
    expect(r.body).toMatchObject({ allowed: true, nonce: "7", deadline: `${NOW.getTime() / 1000 + 120}` });
    const message = {
      agent: AGENT,
      token: USDG,
      to: SHOP,
      amount: 2_000_000n,
      nonce: 7n,
      deadline: BigInt(r.body.deadline!),
    };
    const signature = r.body.signature! as Hex;
    const by = await recoverTypedDataAddress({ ...agentPaymentTypedData(4663, WALLET, message), signature });
    expect(by).toBe(guardAddress);
    // What was simulated is the transfer the contract will make: from the wallet, not from the agent.
    expect(sims[0]).toMatchObject({ from: WALLET, to: USDG });
    expect(
      decodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), data: sims[0]!.data! })
        .args,
    ).toEqual([SHOP, 2_000_000n]);
  });

  it("checks ETH as a plain transfer", async () => {
    expect((await ask({ token: zeroAddress })).body.allowed).toBe(true);
    expect(sims[0]).toMatchObject({ from: WALLET, to: SHOP, value: 2_000_000n });
  });

  it("refuses a listed recipient, a listed site and a payment that would fail", async () => {
    await addThreat(db, { kind: "address", value: SHOP, reason: "drainer", source: "manual" });
    await addThreat(db, { kind: "domain", value: "bad.example", reason: "phishing", source: "manual" });
    const listed = await ask();
    expect(listed.body).toMatchObject({ allowed: false });
    expect(listed.body.signature).toBeUndefined();
    expect(codes(listed)).toContain("LISTED_THREAT");
    expect(codes(await ask({ to: AGENT, site: "https://pay.bad.example/x" }))).toEqual(["LISTED_THREAT"]);
    state.works = false;
    expect(codes(await ask({ to: AGENT }))).toEqual(["SIMULATION_REVERTED"]);
  });

  it("refuses an address that only looks like one the agent or owner knows", async () => {
    const real = getAddress("0xabcd000000000000000000000000000000001234");
    const fake = getAddress("0xabcd999999999999999999999999999999991234");
    expect((await ask({ to: fake })).body.allowed).toBe(true);
    expect((await ask({ to: fake, known: [real] })).body.allowed).toBe(false);
    expect((await ask({ to: real, known: [real] })).body.allowed).toBe(true);
  });

  it("refuses when a check cannot run", async () => {
    state.down = true;
    const r = await ask();
    expect(r.body.allowed).toBe(false);
    expect(codes(r)).toContain("CHECK_UNAVAILABLE");
  });

  it("answers only for our wallets that have an agent and use this guard", async () => {
    expect(await ask({ wallet: SHOP })).toMatchObject({ status: 404, body: { error: "unknown_wallet" } });
    state.guard = SHOP;
    expect((await ask()).body.error).toBe("other_guard");
    state.guard = guardAddress;
    state.agent = zeroAddress;
    expect((await ask()).body.error).toBe("agent_stopped");
    state.agent = AGENT;
    for (const amount of ["0", "-1", "1.5", "0x1", 5]) expect((await ask({ amount })).status).toBe(400);
    expect((await ask({ site: "not a site" })).status).toBe(400);
  });

  it("has the same digest as the contract", () => {
    // Fixed vector, also checked in contracts/test/AgentWallet.t.sol.
    const digest = hashTypedData(
      agentPaymentTypedData(4663, WALLET, {
        agent: AGENT,
        token: USDG,
        to: SHOP,
        amount: 2_000_000n,
        nonce: 7n,
        deadline: 1_800_000_000n,
      }),
    );
    expect(digest).toMatchInlineSnapshot(
      `"0x0c08004a65703043ce08d3fda41f6f34582c17af7f5b09ec77a3d52114cde8f6"`,
    );
  });

  it("starts only with both settings, and never prints the key", () => {
    const client = { readContract: (async () => null) as never };
    expect(loadGuard(client, {})).toBeNull();
    expect(() => loadGuard(client, { GUARD_PRIVATE_KEY: KEY })).toThrow(/^AGENT_WALLET_FACTORY/);
    expect(() => loadGuard(client, { AGENT_WALLET_FACTORY: USDG, GUARD_PRIVATE_KEY: "0xsecret" })).toThrow(
      /^GUARD_PRIVATE_KEY is missing or malformed$/,
    );
  });
});
