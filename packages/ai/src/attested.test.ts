import { describe, expect, it } from "vitest";
import {
  ACCEPTED_RELEASES,
  createAttestedProvider,
  loadAiProvider,
  matchRelease,
  ProviderError,
  readTdxQuote,
  type AttestedConfig,
} from "./index.js";

const R = ACCEPTED_RELEASES[0]!;
const MODEL = "google/gemma-4-31b-it";
const ID_LINES = ["id-1", "id-2", "id-3", "id-4", "id-6"];
const RC_LINES = ["receipt-1", "receipt-2", "receipt-3", "receipt-4", "upstream-1", "upstream-2"];

function quote(
  over: Partial<{
    mrtd: string;
    rtmr1: string;
    rtmr2: string;
    debug: boolean;
    version: number;
    tee: number;
    bodyType: number;
  }> = {},
): string {
  const version = over.version ?? 4;
  const body = version === 5 ? 54 : 48;
  const q = Buffer.alloc(body + 584 + 64);
  q.writeUInt16LE(version, 0);
  q.writeUInt32LE(over.tee ?? 0x81, 4);
  if (version === 5) {
    q.writeUInt16LE(over.bodyType ?? 2, 48);
    q.writeUInt32LE(584, 50);
  }
  q[body + 120] = over.debug ? 1 : 0;
  q.write(over.mrtd ?? R.mrtd, body + 136, "hex");
  q.write(over.rtmr1 ?? R.rtmr1, body + 376, "hex");
  q.write(over.rtmr2 ?? R.rtmr2, body + 424, "hex");
  return q.toString("hex");
}

interface World {
  clock: number;
  connects: number;
  closed: number;
  sent: number;
  quote: string;
  compose: string;
  idLines: { id: string; status: string }[];
  rcLines: { id: string; status: string }[];
  upstream: Record<string, unknown>;
  connectError: Error | null;
  fetchErrors: Error[];
  receipt: boolean;
  verified: boolean;
  hang: boolean;
  events: string[];
  onFetch?: (() => void) | undefined;
}

function setup(over: Partial<World> = {}, cfg: Partial<AttestedConfig> = {}) {
  const w: World = {
    clock: 1_800_000_000_000,
    connects: 0,
    closed: 0,
    sent: 0,
    quote: quote(),
    compose: R.composeHash,
    idLines: ID_LINES.map((id) => ({ id, status: "pass" })),
    rcLines: RC_LINES.map((id) => ({ id, status: "pass" })),
    upstream: { type: "upstream.verified", result: "verified", required: true, model_id: MODEL },
    connectError: null,
    fetchErrors: [],
    receipt: true,
    verified: true,
    hang: false,
    events: [],
    ...over,
  };
  const connect = async () => {
    w.connects++;
    if (w.connectError) throw w.connectError;
    return {
      baseURL: "https://tee.test/v1",
      get identity() {
        return {
          composeHash: w.compose,
          tlsSpkiPins: ["ab".repeat(32)],
          workloadKeysetDigest: "sha256:00",
          report: { attestation: { evidence: { quote: w.quote } } },
          transcript: { verdict: { verified: true, line: "" }, lines: w.idLines },
        };
      },
      async fetch(_url: unknown, init: RequestInit) {
        w.sent++;
        w.onFetch?.();
        if (w.hang)
          await new Promise((_, rej) =>
            init.signal!.addEventListener("abort", () => rej(new Error("aborted"))),
          );
        const err = w.fetchErrors.shift();
        if (err) throw err;
        return new Response(JSON.stringify({ choices: [{ message: { content: "hello" } }] }), {
          headers: w.receipt ? { "x-receipt-id": "rcpt-1" } : {},
        });
      },
      async verifyReceipt(id: string) {
        expect(id).toBe("rcpt-1");
        return {
          receipt: { event_log: [w.upstream] },
          transcript: { verdict: { verified: w.verified, line: "" }, lines: w.rcLines },
        };
      },
      async close() {
        w.closed++;
      },
    } as any;
  };
  const provider = createAttestedProvider({
    baseUrl: "https://tee.test/v1",
    apiKey: "sk-secret-value",
    model: MODEL,
    label: "L",
    connect,
    now: () => w.clock,
    log: (e, d) => w.events.push(`${e} ${JSON.stringify(d ?? {})}`),
    ...cfg,
  });
  const ask = () => provider.complete([{ role: "user", content: "hi" }], { maxTokens: 10 });
  return { w, provider, ask };
}
const refused = { name: "Error", reason: "attestation" };

describe("TDX quote measurements", () => {
  it("reads v4 and v5 quotes and matches only a full, non-debug, reviewed release", () => {
    for (const version of [4, 5])
      expect(
        matchRelease(`sha256:${R.composeHash}`, readTdxQuote(quote({ version })), ACCEPTED_RELEASES)?.name,
      ).toBe(R.name);
    const other = ACCEPTED_RELEASES[1]!;
    const reject = (q: string, compose = R.composeHash) =>
      expect(matchRelease(compose, readTdxQuote(q), ACCEPTED_RELEASES)).toBeNull();
    reject(quote({ debug: true }));
    reject(quote({ rtmr2: "11".repeat(48) })); // same software on another OS image
    reject(quote({ mrtd: other.mrtd })); // values mixed from two releases
    reject(quote(), other.composeHash);
    reject(quote({ tee: 0 })); // SGX
    reject(quote({ version: 3 }));
    reject(quote({ version: 5, bodyType: 1 })); // an SGX report inside a v5 quote
    for (const bad of ["", "zz", "04", quote().slice(0, 400)]) expect(readTdxQuote(bad)).toBeNull();
  });
});

describe("attested relay", () => {
  const opts = { model: MODEL, servedAs: "short-name", timeoutMs: 5_000 };

  it("returns the exact answer once its receipt names the right model", async () => {
    const { w, provider } = setup();
    await expect(provider.relay!({ stream: true }, opts)).rejects.toMatchObject(refused);
    w.upstream = { ...w.upstream, model_id: "short-name" };
    expect(JSON.parse(await provider.relay!({ stream: true }, opts))).toMatchObject({ choices: [{}] });
    w.receipt = false;
    await expect(provider.relay!({}, opts)).rejects.toMatchObject(refused);
  });

  it("stops at its own deadline", async () => {
    const { provider } = setup({ hang: true });
    await expect(provider.relay!({}, { ...opts, timeoutMs: 20 })).rejects.toMatchObject({
      reason: "timeout",
    });
  });
});

describe("attested provider", () => {
  it("verifies once, then checks the receipt of every answer", async () => {
    const { w, ask, provider } = setup();
    expect(await Promise.all([ask(), ask()])).toEqual(["hello", "hello"]);
    expect([w.connects, w.sent]).toEqual([1, 2]);
    expect(await provider.attestation!()).toMatchObject({
      release: R.name,
      composeHash: R.composeHash,
      verifiedAt: new Date(w.clock).toISOString(),
    });
  });

  it("sends nothing when the machine is not proven", async () => {
    const cases: Partial<World>[] = [
      { connectError: new Error("quote rejected") },
      { quote: quote({ rtmr1: "22".repeat(48) }) },
      { quote: "" },
      { compose: "33".repeat(32) },
      ...ID_LINES.map((id) => ({
        idLines: ID_LINES.map((x) => ({ id: x, status: x === id ? "skip" : "pass" })),
      })),
      { idLines: [] },
    ];
    for (const c of cases) {
      const { w, ask, provider } = setup(c);
      await expect(ask()).rejects.toMatchObject(refused);
      expect(w.sent).toBe(0);
      expect(await provider.attestation!()).toBeNull();
    }
  });

  it("withholds an answer when the identity changed to an unreviewed one meanwhile, and starts afresh", async () => {
    const { w, ask } = setup();
    await ask();
    const real = w.compose;
    w.onFetch = () => (w.compose = "00".repeat(32));
    await expect(ask()).rejects.toMatchObject(refused);
    w.onFetch = undefined;
    w.compose = real;
    await expect(ask()).resolves.toBe("hello");
    expect(w.connects).toBe(2);
  });

  it("withholds an answer whose receipt does not fully verify", async () => {
    const cases: Partial<World>[] = [
      { receipt: false },
      { verified: false },
      ...RC_LINES.map((id) => ({
        rcLines: RC_LINES.map((x) => ({ id: x, status: x === id ? "skip" : "pass" })),
      })),
      {
        upstream: { type: "upstream.verified", result: "verified", required: true, model_id: "other/model" },
      },
      { upstream: { type: "upstream.verified", result: "failed", required: true, model_id: MODEL } },
      { upstream: { type: "upstream.verified", result: "verified", required: false, model_id: MODEL } },
    ];
    for (const c of cases) await expect(setup(c).ask()).rejects.toMatchObject(refused);
  });

  it("re-verifies once when the gateway's key changed, and stops asking again while verification fails", async () => {
    const a = setup({ fetchErrors: [new Error("pin mismatch")] });
    expect(await a.ask()).toBe("hello");
    expect(a.w.connects).toBe(2);

    const b = setup({ fetchErrors: [new Error("1"), new Error("2")] });
    await expect(b.ask()).rejects.toBeInstanceOf(ProviderError);
    expect(b.w.sent).toBe(2);

    const c = setup({ connectError: new Error("down") });
    for (let i = 0; i < 5; i++) await expect(c.ask()).rejects.toMatchObject(refused);
    expect(c.w.connects).toBe(1);
    c.w.connectError = null;
    c.w.clock += 31_000;
    expect(await c.ask()).toBe("hello");
  });

  it("renews in the background after an hour and refuses a proof older than three", async () => {
    const { w, ask } = setup();
    await ask();
    w.clock += 61 * 60_000;
    w.connectError = new Error("down");
    expect(await ask()).toBe("hello"); // still within its age limit
    expect(w.connects).toBe(2);
    w.clock += 2 * 60 * 60_000;
    await expect(ask()).rejects.toMatchObject(refused);
    w.connectError = null;
    w.clock += 31_000;
    expect(await ask()).toBe("hello");
  });

  it("stops at its deadline and never logs the key or the prompt", async () => {
    const { w, ask } = setup({ hang: true }, { timeoutMs: 30 });
    await expect(ask()).rejects.toMatchObject({ reason: "timeout" });
    const bad = setup({ rcLines: [] });
    await expect(bad.ask()).rejects.toMatchObject(refused);
    expect([...w.events, ...bad.w.events].join()).not.toMatch(/sk-secret|hi"/);
  });

  it("is what AI_TIER=tee loads; only https is accepted", () => {
    const env = { AI_BASE_URL: "https://api.example.test/v1", AI_API_KEY: "sk-secret-value", AI_MODEL: "m" };
    expect(loadAiProvider(env)!.attestation).toBeTypeOf("function");
    expect(loadAiProvider({ ...env, AI_TIER: "standard" })!.attestation).toBeUndefined();
    expect(() => loadAiProvider({ ...env, AI_BASE_URL: "http://plain.example" })).toThrow(/https/);
  });
});
