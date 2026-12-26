import { afterEach, beforeEach, expect, it } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  maxUint256,
  multicall3Abi,
  type Address,
  type Hex,
} from "viem";
import { addSpenders, addThreat, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import type { PermissionReport } from "./permissions.js";

const ME = "0x1111111111111111111111111111111111111111";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const MEME = at(0xa1);
const FAKE = at(0xa2);
const NOT_HELD = at(0xa3);
const HOSTILE = at(0xa4);
const APP = at(0xb1);
const SCAM = at(0xb2);
const PERSON = at(0xb3);

interface Token {
  symbol: string;
  decimals: number;
  balance: bigint;
  allowed: Record<string, bigint>;
  /** It does not say what may be taken. */
  silent?: boolean;
}
let tokens: Record<string, Token>;
let hostile: Set<string>;
let calls: number;
let trouble: string | null;
let db: Db;
let app: ReturnType<typeof createApp>;

const bool = (ok: boolean, returnData: Hex) => ({ success: ok, returnData });
function answer(target: string, data: Hex) {
  const t = tokens[target.toLowerCase()];
  if (!t) return bool(true, "0x");
  const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
  const word = (v: bigint) => bool(true, encodeAbiParameters([{ type: "uint256" }], [v]));
  if (functionName === "balanceOf") return word(t.balance);
  if (functionName === "allowance" && t.silent) return bool(false, "0x");
  if (functionName === "allowance") return word(t.allowed[String(args![1]).toLowerCase()] ?? 0n);
  if (functionName === "decimals") return word(BigInt(t.decimals));
  return bool(true, encodeAbiParameters([{ type: "string" }], [t.symbol]));
}

const build = (open = true) =>
  createApp({
    db,
    config: loadApiConfig({
      NODERUNE_NETWORK: "mainnet",
      DATABASE_URL: "postgres://unused",
      PAYMENT_RECEIVER_ADDRESS: ME,
      APP_ORIGIN: "https://app.example.test",
    }),
    chainId: 4663,
    verifySiwe: async () => false,
    simulateAuthorization: async () => null,
    ...(open
      ? {
          permissions: {
            call: async (_to: Address, data: Hex) => {
              calls++;
              if (trouble) throw new Error(trouble);
              const { args } = decodeFunctionData({ abi: multicall3Abi, data });
              const list = args![0] as readonly { target: Address; callData: Hex }[];
              if (list.some((c) => c.target.toLowerCase() === HOSTILE || hostile.has(c.target.toLowerCase())))
                throw new Error("out of gas");
              return encodeFunctionResult({
                abi: multicall3Abi,
                functionName: "aggregate3",
                result: list.map((c) => answer(c.target, c.callData)),
              });
            },
            getCode: async (a: Address) => (a.toLowerCase() === PERSON ? undefined : ("0x6080" as Hex)),
            blockTime: async () => 1_766_000_000,
          },
        }
      : {}),
  });

async function ask(body: unknown, on = app) {
  const res = await on.request("/api/v1/permissions", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://app.example.test" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as PermissionReport & { error?: string } };
}

beforeEach(async () => {
  db = await createTestDb();
  calls = 0;
  hostile = new Set();
  trouble = null;
  tokens = {
    [USDG]: { symbol: "USDG", decimals: 6, balance: 50_000_000n, allowed: { [APP]: 20_000_000n } },
    // The main tokens always answer.
    "0x0bd7d308f8e1639fab988df18a8011f41eacad73": { symbol: "WETH", decimals: 18, balance: 0n, allowed: {} },
    [MEME]: { symbol: "MEME", decimals: 18, balance: 7n, allowed: { [APP]: maxUint256 } },
    [NOT_HELD]: { symbol: "GONE", decimals: 18, balance: 0n, allowed: { [APP]: maxUint256 } },
  };
  await addSpenders(
    db,
    4663,
    { fromBlock: 500n, toBlock: 900n },
    [USDG, MEME, FAKE, NOT_HELD, HOSTILE].flatMap((token) =>
      [APP, SCAM, PERSON].map((spender, i) => ({ token, spender, seen: 9 - i })),
    ),
  );
  app = build();
});
afterEach(async () => {
  await db.close();
});

it("lists what can be taken right now, without a sign-in", async () => {
  const { status, body } = await ask({ address: ME });
  expect(status).toBe(200);
  expect(body.permissions.map((p) => [p.symbol, p.level, p.allowance, p.atRisk])).toEqual([
    ["MEME", "open", null, "7"],
    ["USDG", "limited", "20000000", "20000000"],
  ]);
  expect(body.permissions[0]).toMatchObject({
    token: getAddress(MEME),
    spender: getAddress(APP),
    spenderKind: "contract",
    spenderSeen: 9,
    imitates: false,
    listed: null,
  });
  expect(body).toMatchObject({ tokensHeld: 2, since: 1_766_000_000 });
});

it("puts listed scams and plain wallets first, and marks a borrowed name", async () => {
  await addThreat(db, { kind: "address", value: SCAM, reason: "drainer", source: "manual" });
  tokens[MEME]!.allowed[PERSON] = 3n;
  tokens[USDG]!.allowed[SCAM] = maxUint256;
  tokens[FAKE] = { symbol: "usdg", decimals: 6, balance: 1n, allowed: { [APP]: 1n } };
  const { body } = await ask({ address: ME });
  expect(body.permissions.slice(0, 2)).toMatchObject([
    { symbol: "USDG", level: "danger", listed: "drainer", atRisk: "50000000" },
    { symbol: "MEME", level: "danger", spenderKind: "wallet", listed: null, atRisk: "3" },
  ]);
  expect(body.permissions.find((p) => p.symbol === "usdg")).toMatchObject({ imitates: true });
  expect(body.permissions.find((p) => p.symbol === "USDG")).toMatchObject({ imitates: false });
});

it("reads around a token that breaks the whole batch, and remembers it", async () => {
  tokens[HOSTILE] = { symbol: "BAD", decimals: 18, balance: 1n, allowed: {} };
  const first = await ask({ address: ME });
  expect(first.status).toBe(200);
  expect(first.body.permissions).toHaveLength(2);
  const cost = calls;
  calls = 0;
  expect((await ask({ address: ME })).body.complete).toBe(true);
  expect(calls).toBeLessThanOrEqual(cost);
});

it("treats a missing answer as unknown, not as zero", async () => {
  // FAKE and HOSTILE are no working tokens in this setup.
  expect((await ask({ address: ME })).body).toMatchObject({ complete: true, tokensUnread: 2 });
  tokens[MEME]!.silent = true;
  const { body } = await ask({ address: ME });
  expect(body.permissions.map((p) => p.symbol)).toEqual(["USDG"]);
  expect(body.complete).toBe(false);
});

it("a token with a flood of fake permissions cannot hide the real ones", async () => {
  const SPAM = at(0xa5);
  tokens[SPAM] = { symbol: "SPAM", decimals: 18, balance: 1n, allowed: {} };
  await db.query("INSERT INTO permission_tokens (token, seen) VALUES ($1, 1000000)", [SPAM]);
  await db.query(
    "INSERT INTO token_spenders (token, spender, seen) SELECT $1, '0x' || lpad(to_hex(n + 1000000), 40, '0'), 1000 FROM generate_series(1, 25000) AS n",
    [SPAM],
  );
  // A listed address is read even when it is the rarest of them all.
  await addThreat(db, { kind: "address", value: SCAM, reason: "drainer", source: "manual" });
  await db.query("INSERT INTO token_spenders (token, spender, seen) VALUES ($1, $2, 1)", [SPAM, SCAM]);
  tokens[SPAM].allowed[SCAM] = 1n;
  const { status, body } = await ask({ address: ME });
  expect(status).toBe(200);
  expect(body.permissions.map((p) => p.symbol)).toEqual(["SPAM", "MEME", "USDG"]);
  expect(body.complete).toBe(false);
  expect(calls).toBeLessThan(15);
});

it("many hostile tokens cannot use up the reads of the main tokens", async () => {
  hostile = new Set(Array.from({ length: 60 }, (_, i) => at(0x9000 + i)));
  await db.query("INSERT INTO permission_tokens (token, seen) SELECT unnest($1::text[]), 5000", [
    [...hostile],
  ]);
  const { status, body } = await ask({ address: ME });
  expect(status).toBe(200);
  expect(body.permissions.map((p) => p.symbol)).toContain("USDG");
  expect(body.tokensUnread).toBeGreaterThanOrEqual(60);
  // Some tokens were never asked, so this must not read as an all-clear.
  expect(body.complete).toBe(false);
  expect(calls).toBeLessThan(130);
});

it("says how many tokens it did not look at", async () => {
  expect((await ask({ address: ME })).body.tokensLeftOut).toBe(0);
  await db.query(
    "INSERT INTO permission_tokens (token, seen) SELECT '0x' || lpad(to_hex(n + 100000), 40, '0'), 1 FROM generate_series(1, 10005) AS n",
    [],
  );
  const { status, body } = await ask({ address: ME });
  expect(status).toBe(200);
  // Five tokens of the setup and 10,005 more, against a limit of 10,000.
  expect(body.tokensLeftOut).toBe(10);
  expect(body.permissions).toHaveLength(2);
});

it("never turns trouble into “no permissions”", async () => {
  for (const t of ["Too Many Requests", "timeout", "fetch failed"]) {
    trouble = t;
    expect(await ask({ address: ME })).toMatchObject({
      status: 503,
      body: { error: "permissions_unavailable" },
    });
  }
  trouble = null;
  delete tokens[USDG];
  expect(await ask({ address: ME })).toMatchObject({ status: 503 });
  expect((await ask({ address: ME }, build(false))).status).toBe(503);
});

it("says so while the index is still empty", async () => {
  const empty = await createTestDb();
  const full = db;
  db = empty;
  expect((await ask({ address: ME }, build())).status).toBe(503);
  db = full;
  await empty.close();
});

it("refuses anything but one address, and has a limit", async () => {
  expect((await ask({ address: "0x12" })).status).toBe(400);
  expect((await ask({ address: ME, extra: 1 })).status).toBe(400);
  const all = [];
  for (let i = 0; i < 12; i++) all.push((await ask({ address: "0x12" })).status);
  expect(all).toContain(429);
});

it("finds the one permission of a wallet that is flooded with tokens", async () => {
  const spam = Array.from({ length: 1_200 }, (_, i) => at(0x10000 + i));
  for (const t of spam) tokens[t] = { symbol: "SPAM", decimals: 18, balance: 1n, allowed: {} };
  tokens[spam[1_100]!]!.allowed[APP] = maxUint256;
  await addSpenders(
    db,
    4663,
    { fromBlock: 901n, toBlock: 1_000n },
    spam.map((token) => ({ token, spender: APP, seen: 1 })),
  );
  const { body } = await ask({ address: ME });
  expect(body.permissions.some((p) => p.symbol === "SPAM")).toBe(true);
  expect(body).toMatchObject({ complete: true, tokensHeld: 1_202 });
});
