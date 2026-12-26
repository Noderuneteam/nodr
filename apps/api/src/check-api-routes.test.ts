import { afterEach, beforeEach, expect, it } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  maxUint256,
  multicall3Abi,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import {
  addSpenders,
  addThreat,
  createApiKey,
  ensureAccount,
  listApiKeys,
  listCheckedTokens,
  listedAddresses,
  listedDomain,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { CHECKS_PER_MINUTE, LOOKUPS_PER_MINUTE } from "./check-api-routes.js";
import { loadApiConfig } from "./config.js";
import { sha256 } from "./http.js";

const USER = "0x1111111111111111111111111111111111111111";
const EOA = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const secretOf = (n: number) => `ndr_${String(n).padStart(43, "0")}`;

let db: Db;
let asked: number;
let down: boolean;
let app: ReturnType<typeof createApp>;

const word = (v: bigint) => encodeAbiParameters([{ type: "uint256" }], [v]);
/** Everything the chain is asked in one go: a wallet with 5 units of each token, 3 of them allowed to APP. */
const chainCall = async (_to: Address, data: Hex): Promise<Hex> => {
  if (down) throw new Error("down");
  const list = decodeFunctionData({ abi: multicall3Abi, data }).args![0] as readonly { callData: Hex }[];
  const said: Record<string, bigint> = {
    "0x70a08231": 5n,
    "0xdd62ed3e": 3n,
    "0x313ce567": 6n,
    "0x18160ddd": 9n,
  };
  return encodeFunctionResult({
    abi: multicall3Abi,
    functionName: "aggregate3",
    result: list.map((c) => ({ success: true, returnData: word(said[c.callData.slice(0, 10)] ?? 0n) })),
  });
};

const build = (open = true) =>
  createApp({
    db,
    config: loadApiConfig({
      NODERUNE_NETWORK: "mainnet",
      DATABASE_URL: "postgres://unused",
      PAYMENT_RECEIVER_ADDRESS: USER,
      APP_ORIGIN: "https://app.example.test",
    }),
    chainId: 4663,
    verifySiwe: async () => false,
    simulateAuthorization: async () => null,
    ...(open
      ? {
          security: {
            chain: {
              chainId: 4663,
              getCode: async (a) => {
                asked++;
                if (down) throw new Error("down");
                return a.toLowerCase() === TOKEN.toLowerCase() ? ("0x6080" as Hex) : "0x";
              },
              simulate: async () => {
                if (down) throw new Error("down");
                return { ok: true, changes: [], approvals: [], recipients: [] };
              },
            },
            threats: { listedAddresses: (a) => listedAddresses(db, a) },
            listedDomain: (d) => listedDomain(db, d),
            delegateAllowlist: [],
            tokenSymbol: async () => "USDG",
          },
          permissions: {
            call: chainCall,
            getCode: async () => "0x6080" as Hex,
            blockTime: async () => 1_700_000_000,
          },
          tokenCheck: {
            call: chainCall,
            getCode: async (a) => {
              if (down) throw new Error("down");
              return a === EOA ? "0x" : "0x6080";
            },
            getSlot: async () => word(0n),
            blockTime: async () => 1_700_000_000,
            head: async () => 1_000n,
            simulate: async () => [[], []],
            transfers: async () => [],
            receiptLogs: async () => [],
            poolOf: async () => null,
            trade: async () => ({ bought: false, lost: null }),
          },
        }
      : {}),
  });

async function ask(path: string, n: number | null, body: unknown) {
  const res = await app.request(`/api/check/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(n === null ? {} : { authorization: `Bearer ${secretOf(n)}` }),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const addKey = async (address: string, n: number) =>
  createApiKey(db, {
    accountId: await ensureAccount(db, address),
    name: `key ${n}`,
    keyHash: sha256(secretOf(n)),
    hint: "abcd",
    dailyLimitMicro: 1_000_000n,
    canRent: false,
  });
const approval = {
  from: USER,
  to: TOKEN,
  data: encodeFunctionData({
    abi: parseAbi(["function approve(address spender, uint256 amount)"]),
    functionName: "approve",
    args: [EOA, maxUint256],
  }),
};

beforeEach(async () => {
  db = await createTestDb();
  asked = 0;
  down = false;
  app = build();
  await addKey(USER, 1);
});
afterEach(async () => {
  await db.close();
});

it("asks for a key before it does any work", async () => {
  expect(await ask("v1/address", null, { address: TOKEN })).toMatchObject({
    status: 401,
    body: { error: "missing_key" },
  });
  expect((await ask("v1/address", 9, { address: TOKEN })).status).toBe(401);
  expect((await ask("mcp", 9, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  expect(asked).toBe(0);
});

it("gives the verdicts of the site, from anywhere and with any key", async () => {
  await addThreat(db, { kind: "domain", value: "bad.example", reason: "phishing", source: "manual" });
  const tx = await ask("v1/tx", 1, approval);
  expect(tx).toMatchObject({ status: 200, body: { verdict: "BLOCK" } });
  expect(tx.body.findings.map((f: { code: string }) => f.code)).toContain("APPROVAL_TO_EOA");
  expect((await ask("v1/domain", 1, { url: "https://bad.example/claim" })).body.verdict).toBe("BLOCK");
  expect((await ask("v1/domain", 1, { url: "good.example" })).body.verdict).toBe("ALLOW");
  const permit = {
    signer: USER,
    typedData: {
      domain: { name: "USDG", version: "1", chainId: 4663, verifyingContract: TOKEN },
      types: { Hello: [{ name: "text", type: "string" }] },
      primaryType: "Hello",
      message: { text: "hi" },
    },
  };
  expect((await ask("v1/typed-data", 1, permit)).body.verdict).toMatch(/^(ALLOW|WARN|BLOCK)$/);
});

it("never puts what a program checked on the public list", async () => {
  expect((await ask("v1/address", 1, { address: TOKEN })).body.info.kind).toBe("contract");
  await new Promise((r) => setTimeout(r, 50));
  expect(await listCheckedTokens(db)).toEqual([]);
  // Its owner still sees that the key is in use.
  expect((await listApiKeys(db, await ensureAccount(db, USER)))[0]!.lastUsedAt).not.toBeNull();
});

it("never says yes when it can't check", async () => {
  down = true;
  expect((await ask("v1/tx", 1, approval)).body.verdict).toBe("BLOCK");
  app = build(false);
  expect(await ask("v1/tx", 1, approval)).toMatchObject({
    status: 503,
    body: { error: "security_unavailable" },
  });
});

it("says what is wrong with a request", async () => {
  expect(await ask("v1/address", 1, { address: "0x12" })).toMatchObject({
    status: 400,
    body: { error: "invalid_request", fields: ["address"] },
  });
  expect((await ask("v1/domain", 1, { url: "not a site" })).body.error).toBe("invalid_domain");
});

it("never leaves out part of a transaction in silence", async () => {
  const authorization = { chainId: 4663, address: EOA, nonce: 0 };
  const seven = await ask("v1/tx", 1, { from: USER, to: USER, authorizationList: [authorization] });
  expect(seven.body.verdict).toBe("BLOCK");
  expect(await ask("v1/tx", 1, { ...approval, chainId: 1 })).toMatchObject({
    status: 400,
    body: { error: "invalid_request", fields: ["chainId"] },
  });
  expect(
    (await ask("v1/tx", 1, { ...approval, authorizationList: [{ ...authorization, r: "0x" }] })).body.fields,
  ).toEqual(["authorizationList.0.r"]);
  const { result } = (
    await ask("mcp", 1, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_transaction", arguments: { ...approval, authorization_list: [authorization] } },
    })
  ).body;
  expect(result.isError).toBe(true);
});

it("limits an account, not a key, and leaves other accounts alone", async () => {
  await addKey(USER, 2);
  await addKey(EOA, 3);
  for (let i = 0; i < CHECKS_PER_MINUTE; i++)
    expect((await ask("v1/domain", 1 + (i % 2), { url: "good.example" })).status).toBe(200);
  expect((await ask("v1/domain", 1, { url: "good.example" })).body.error).toBe("rate_limited");
  expect((await ask("v1/domain", 2, { url: "good.example" })).status).toBe(429);
  expect((await ask("v1/domain", 3, { url: "good.example" })).status).toBe(200);
});

it("does the same over the Model Context Protocol", async () => {
  const rpc = async (method: string, params?: object) =>
    (await ask("mcp", 1, { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) })).body.result;
  const call = async (name: string, args: object) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { isError: r.isError, said: JSON.parse(r.content[0].text) };
  };
  expect((await rpc("tools/list")).tools.map((t: { name: string }) => t.name)).toEqual([
    "check_transaction",
    "check_typed_data",
    "check_address",
    "check_link",
    "check_token",
    "list_permissions",
  ]);
  expect(await call("check_transaction", approval)).toMatchObject({
    isError: false,
    said: { verdict: "BLOCK" },
  });
  expect(await call("check_address", { address: TOKEN })).toMatchObject({ isError: false });
  expect(await call("check_link", { url: "good.example" })).toMatchObject({ said: { verdict: "ALLOW" } });
  expect(await call("check_address", {})).toMatchObject({
    isError: true,
    said: { error: "invalid_request", fields: ["address"] },
  });
});

it("lists permissions, each with the transaction that ends it", async () => {
  const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
  const APP = "0x00000000000000000000000000000000000000b1";
  await addSpenders(db, 4663, { fromBlock: 0n, toBlock: 9n }, [{ token: USDG, spender: APP, seen: 2 }]);
  const { status, body } = await ask("v1/permissions", 1, { address: USER });
  expect(status).toBe(200);
  expect(body).toMatchObject({ complete: true, permissions: [{ symbol: "USDG", allowance: "3" }] });
  const { to, value, data } = body.permissions[0].takeBack;
  expect([to.toLowerCase(), value]).toEqual([USDG, "0"]);
  expect(decodeFunctionData({ abi: erc20Abi, data })).toEqual({
    functionName: "approve",
    args: [getAddress(APP), 0n],
  });
});

it("checks a token, and never turns trouble into an answer", async () => {
  // Five units in a market are dust, so this token was not tested.
  expect(await ask("v1/token", 1, { address: TOKEN })).toMatchObject({ status: 200, body: { sale: null } });
  expect(await ask("v1/token", 1, { address: EOA })).toMatchObject({
    status: 400,
    body: { error: "not_a_token" },
  });
  expect(await ask("v1/token", null, { address: TOKEN })).toMatchObject({ status: 401 });
  for (const request of [{}, { address: "0x12" }, { address: TOKEN, chain: 1 }])
    expect(await ask("v1/token", 1, request)).toMatchObject({
      status: 400,
      body: { error: "invalid_request" },
    });
  down = true;
  // Not the token from above: its answer is kept for a minute.
  expect(await ask("v1/token", 1, { address: EOA })).toMatchObject({
    status: 503,
    body: { error: "token_unavailable" },
  });
  expect(await ask("v1/permissions", 1, { address: USER })).toMatchObject({
    status: 503,
    body: { error: "permissions_unavailable" },
  });
});

it("gives an account fewer of the wide lookups, and agents the same ones", async () => {
  for (let i = 0; i < LOOKUPS_PER_MINUTE; i++)
    expect((await ask("v1/token", 1, { address: EOA })).status).toBe(400);
  const { result } = (
    await ask("mcp", 1, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_token", arguments: { address: TOKEN } },
    })
  ).body;
  expect([result.isError, JSON.parse(result.content[0].text).error]).toEqual([true, "rate_limited"]);
  expect((await ask("v1/address", 1, { address: TOKEN })).status).toBe(200);
});
