import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { ProviderError, type ChatProvider } from "@noderune/ai";
import { credit, ensureAccount, getBalance, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";

const ORIGIN = "https://app.example.test";
const NOW = new Date("2027-01-15T12:00:00Z");
const MODEL = "openai/gpt-oss-120b";
const SECRET = "the launch code is 0000";
const user = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());

const usage = { prompt_tokens: 1_000, completion_tokens: 1_000, cost: 0.00075 };
const PRICE = 938n; // 1000 x $0.1875 + 1000 x $0.75 per million, rounded up
const plain = JSON.stringify({
  id: "x",
  choices: [{ message: { role: "assistant", content: "hello" } }],
  usage,
});
const streamed = [
  { id: "x", choices: [{ delta: { content: "hello" } }] },
  { id: "x", choices: [], usage },
]
  .map((p) => `data: ${JSON.stringify(p)}\n\n`)
  .concat("data: [DONE]\n\n")
  .join("");

describe("ai api", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let account: string;
  let key: string;
  let relay: ReturnType<typeof vi.fn<NonNullable<ChatProvider["relay"]>>>;
  let logged: string[];

  const build = (env: Record<string, string> = { AI_API: "on" }) =>
    createApp({
      db,
      config: loadApiConfig({
        NODERUNE_NETWORK: "mainnet",
        DATABASE_URL: "postgres://unused",
        PAYMENT_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
        APP_ORIGIN: ORIGIN,
        ...env,
      }),
      chainId: 4663,
      verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
      simulateAuthorization: async () => null,
      now: () => NOW,
      ai: { label: "t", tier: "tee", complete: async () => "", relay },
      log: (e, d) => void logged.push(`${e} ${JSON.stringify(d ?? {})}`),
    });

  async function login(who = user): Promise<string> {
    const { nonce } = (await (await app.request("/api/v1/auth/nonce")).json()) as { nonce: string };
    const message = createSiweMessage({
      address: who.address,
      chainId: 4663,
      domain: new URL(ORIGIN).host,
      uri: ORIGIN,
      version: "1",
      nonce,
      issuedAt: NOW,
      expirationTime: new Date(NOW.getTime() + 300_000),
    });
    const r = await app.request("/api/v1/auth/verify", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ message, signature: await who.signMessage({ message }) }),
    });
    return r.headers.get("set-cookie")!.split(";")[0]!;
  }
  const site = (path: string, cookie: string, body?: unknown, origin = ORIGIN) =>
    app.request(`/api/v1/ai/keys${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const call = (over: object = {}, auth = `Bearer ${key}`) =>
    app.request("/api/ai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: SECRET }],
        max_tokens: 2_000,
        ...over,
      }),
    });
  const codeOf = async (r: Response) => [r.status, ((await r.json()) as any).error.code];
  const balance = () => getBalance(db, account);

  beforeEach(async () => {
    db = await createTestDb();
    logged = [];
    relay = vi.fn(async (body) => (body["stream"] ? streamed : plain));
    app = build();
    account = await ensureAccount(db, user.address);
    await credit(db, { accountId: account, kind: "deposit", amount: 1_000_000n, key: "d" });
    const made = (await (
      await site("", await login(), { name: "laptop", dailyLimitUsd: "0.50" })
    ).json()) as any;
    key = made.key;
  });
  afterEach(() => db.close());

  it("answers with a key alone, charges the listed price and says so", async () => {
    const r = await call();
    expect([r.status, r.headers.get("content-type")]).toEqual([200, "application/json"]);
    expect(await r.json()).toMatchObject({
      choices: [{ message: { content: "hello" } }],
      usage: { prompt_tokens: 1_000, cost: Number(PRICE) / 1e6 },
    });
    expect(await balance()).toBe(1_000_000n - PRICE);
    expect(relay.mock.calls[0]![1]).toMatchObject({ model: MODEL, servedAs: "gpt-oss-120b" });
  });

  it("streams the checked answer, with counts only on request", async () => {
    const r = await call({ stream: true });
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const text = await r.text();
    expect(text).toContain('"content":"hello"');
    expect(text).not.toContain("usage");
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
    expect(await (await call({ stream: true, stream_options: { include_usage: true } })).text()).toContain(
      '"cost":0.000938',
    );
  });

  it("keeps a slow stream open and reports a late failure inside it", async () => {
    let finish!: (v: string) => void;
    relay.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval"] });
    try {
      const pending = call({ stream: true });
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"), { interval: 1 });
      await vi.advanceTimersByTimeAsync(3_000);
      const reader = (await pending).body!.getReader();
      const read = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await read()).toBe(": checking\n\n");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await read()).toBe(": checking\n\n");
      finish("data: {broken\n\n");
      const last = await read();
      expect(last).toContain('"code":"no_answer"');
      expect(await balance()).toBe(1_000_000n);
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges for an answer nobody waited for", async () => {
    let finish!: (v: string) => void;
    relay.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const r = await call({ stream: true });
    await r.body!.cancel();
    finish(streamed);
    await vi.waitFor(async () => expect(await balance()).toBe(1_000_000n - PRICE));
  }, 10_000);

  it("charges nothing when the check fails, the model fails or the answer makes no sense", async () => {
    const fails = async (how: ProviderError | string, status: number, code: string) => {
      relay.mockImplementationOnce(async () => {
        if (typeof how === "string") return how;
        throw how;
      });
      const r = await call();
      expect(r.headers.get("x-should-retry")).toBe("false");
      expect(await codeOf(r)).toEqual([status, code]);
      expect(await balance()).toBe(1_000_000n);
    };
    await fails(new ProviderError("attestation"), 502, "not_verified");
    await fails(new ProviderError("timeout"), 504, "timeout");
    await fails(new ProviderError("http", 402), 502, "no_answer");
    await fails("{}", 502, "no_answer");
    await fails(new ProviderError("http", 400, `too long: ${SECRET}`), 400, "refused_by_model");
  });

  it("never logs or stores a question, an answer or a key", async () => {
    relay.mockRejectedValueOnce(new ProviderError("http", 400, SECRET));
    relay.mockRejectedValueOnce(new Error(SECRET));
    await call();
    await call();
    await call();
    expect(logged.join()).toContain("ai_api.failed");
    const rows = await Promise.all(
      ["api_keys", "ai_calls", "ledger_entries", "reservations"].map((t) => db.query(`SELECT * FROM ${t}`)),
    );
    const kept = logged.join() + JSON.stringify(rows, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    for (const secret of [SECRET, "hello", key]) expect(kept).not.toContain(secret);
  });

  it("refuses wrong keys, unknown models, pictures and bad JSON before any money moves", async () => {
    const cookie = await login();
    for (const auth of ["", "Bearer ", "Bearer ndr_short", `Bearer ndr_${"A".repeat(43)}`, key, cookie])
      expect(await codeOf(await call({}, auth))).toEqual([401, "invalid_api_key"]);
    expect(await codeOf(await call({ model: "gpt-9" }))).toEqual([404, "model_not_found"]);
    expect(
      await codeOf(await call({ messages: [{ role: "user", content: [{ type: "image_url" }] }] })),
    ).toEqual([400, "invalid_request"]);
    const broken = await app.request("/api/ai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: "{",
    });
    expect(await codeOf(broken)).toEqual([400, "invalid_request"]);
    expect(relay).not.toHaveBeenCalled();
    expect(await balance()).toBe(1_000_000n);
  });

  it("stops at the balance, the key's limit and the total for everyone", async () => {
    const cookie = await login(other);
    const poor = (await (await site("", cookie, { name: "x", dailyLimitUsd: "5" })).json()) as any;
    expect(await codeOf(await call({}, `Bearer ${poor.key}`))).toEqual([402, "insufficient_balance"]);

    const small = (await (await site("", await login(), { name: "s", dailyLimitUsd: "0.01" })).json()) as any;
    expect(await codeOf(await call({ max_tokens: 16_000 }, `Bearer ${small.key}`))).toEqual([
      429,
      "daily_limit",
    ]);

    app = build({ AI_API: "on", AI_API_DAILY_USD: "0.001" });
    expect(await codeOf(await call())).toEqual([503, "unavailable"]);
    expect(logged.join()).toContain("ai_api.daily_total_reached");
    expect(relay).not.toHaveBeenCalled();
  });

  it("shows a key once, lists it without the secret, and stops it at once", async () => {
    const cookie = await login();
    expect(key).toMatch(/^ndr_[A-Za-z0-9_-]{43}$/);
    await call();
    const list = (await (await site("", cookie)).json()) as any;
    expect(list).toMatchObject({
      open: true,
      keys: [
        { name: "laptop", hint: key.slice(-4), dailyLimitUsd: "0.50", usedTodayMicro: "938", callsToday: 1 },
      ],
    });
    expect(JSON.stringify(list)).not.toContain(key);
    const id = list.keys[0].id;
    expect((await site(`/${id}/revoke`, await login(other), {})).status).toBe(404);
    expect((await site(`/${id}/revoke`, cookie, {}, "https://evil.example")).status).toBe(403);
    expect((await site(`/${id}/revoke`, cookie, {})).status).toBe(200);
    expect(await codeOf(await call())).toEqual([401, "invalid_api_key"]);
  });

  it("checks what a new key may be", async () => {
    const cookie = await login();
    for (const b of [
      {},
      { name: " ", dailyLimitUsd: "1" },
      { name: "a", dailyLimitUsd: "0" },
      { name: "a", dailyLimitUsd: "1001" },
      { name: "a", dailyLimitUsd: "-1" },
    ])
      expect((await site("", cookie, b)).status).toBe(400);
    expect((await site("", "", { name: "a", dailyLimitUsd: "1" })).status).toBe(401);
  });

  it("is closed unless it was opened, and always tells its prices", async () => {
    const before = key;
    app = build({});
    expect(await codeOf(await call({}, `Bearer ${before}`))).toEqual([503, "unavailable"]);
    expect((await site("", await login(), { name: "a", dailyLimitUsd: "1" })).status).toBe(503);
    const models = (await (await app.request("/api/ai/v1/models")).json()) as any;
    expect(models.open).toBe(false);
    expect(models.data.find((m: any) => m.id === MODEL)).toMatchObject({
      object: "model",
      pricing: { prompt: "0.0000001875", completion: "0.00000075" },
    });
  });
});
