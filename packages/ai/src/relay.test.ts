import { describe, expect, it } from "vitest";
import { RELAY_MODELS, relayCharge, relayHold, relayModel, relayPrice } from "./models.js";
import { MAX_OUTPUT_TOKENS, prepareRelay, readRelayAnswer, relayRequest } from "./relay.js";

const kimi = relayModel("moonshotai/kimi-k3.1-pro")!;
const ask = (over: object = {}) =>
  relayRequest.parse({ model: kimi.id, messages: [{ role: "user", content: "hi" }], ...over });

describe("relay prices", () => {
  it("adds the markup, charges cached input less, and rounds up", () => {
    expect(relayPrice(kimi, 12_500)).toEqual({ input: 2_500_000, cached: 250_000, output: 12_500_000 });
    const u = { inputTokens: 1_000, cachedTokens: 600, outputTokens: 100, costUsd: null };
    expect(relayCharge(kimi, 12_500, u)).toBe(2_400n); // 1000 + 150 + 1250
    expect(relayCharge(kimi, 12_500, { ...u, inputTokens: 1, cachedTokens: 0, outputTokens: 0 })).toBe(3n);
    // More cached than sent makes no sense and must not lower the price below zero.
    expect(relayCharge(kimi, 12_500, { ...u, cachedTokens: 5_000, outputTokens: 0 })).toBe(250n);
  });

  it("never sells below what the gateway charged", () => {
    const u = { inputTokens: 10, cachedTokens: 0, outputTokens: 10, costUsd: 0.5 };
    expect(relayCharge(kimi, 12_500, u)).toBe(625_000n);
    expect(relayCharge(kimi, 10_000, { ...u, costUsd: 0.000001 })).toBe(120n);
  });

  it("sets aside enough for any text of that size", () => {
    for (const m of RELAY_MODELS) {
      const req = prepareRelay(
        ask({ model: m.id, messages: [{ role: "user", content: "漢字🙂\n".repeat(50) }] }),
      );
      const worst = {
        inputTokens: req.inputBytes,
        cachedTokens: 0,
        outputTokens: req.maxOutputTokens,
        costUsd: null,
      };
      expect(relayHold(m, 12_500, req.inputBytes, req.maxOutputTokens)).toBeGreaterThanOrEqual(
        relayCharge(m, 12_500, worst),
      );
    }
  });
});

describe("relay requests", () => {
  it("passes on what it knows and drops what names the user or picks a provider", () => {
    const { body } = prepareRelay(
      ask({
        user: "alice@example.com",
        metadata: { a: 1 },
        provider: { order: ["cheap"] },
        models: ["other"],
        temperature: 0.2,
        top_p: null,
        messages: [
          { role: "developer", content: "be brief", cache_control: { type: "ephemeral" } },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "1", type: "function", function: { name: "ls", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "1", content: [{ type: "text", text: "a.ts" }] },
        ],
      }),
    );
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "temperature"]);
    expect(JSON.stringify(body)).not.toMatch(/alice|cache_control|developer/);
    expect((body["messages"] as { role: string }[])[0]!.role).toBe("system");
  });

  it("limits the length and refuses pictures and several answers at once", () => {
    expect(prepareRelay(ask({ max_tokens: 999_999 })).maxOutputTokens).toBe(MAX_OUTPUT_TOKENS);
    expect(prepareRelay(ask({ max_tokens: 5, max_completion_tokens: 7 })).maxOutputTokens).toBe(7);
    const bad = (over: object) => expect(() => ask(over)).toThrow();
    bad({
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://x.test/a.png" } }] },
      ],
    });
    bad({ n: 5 });
    bad({ messages: [] });
    bad({ max_tokens: -1 });
  });
});

describe("relay answers", () => {
  const usage = {
    prompt_tokens: 10,
    completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 3 },
    cost: 0.00001,
  };
  const sse = (...parts: object[]) =>
    ": note\n\n" + parts.map((p) => `data: ${JSON.stringify(p)}\n\n`).join("") + "data: [DONE]\n\n";
  const chunk = { id: "x", choices: [{ delta: { content: "he" } }] };

  it("reads the counts and reports our price instead of the gateway's", () => {
    const raw = JSON.stringify({ id: "x", choices: [{ message: { content: "hey" } }], usage });
    const a = readRelayAnswer(raw, { stream: false, wantsUsage: false });
    expect(a.usage).toEqual({ inputTokens: 10, cachedTokens: 3, outputTokens: 4, costUsd: 0.00001 });
    expect(JSON.parse(a.finish(0.5))).toMatchObject({ id: "x", usage: { prompt_tokens: 10, cost: 0.5 } });
  });

  it("sends counts in a stream only to those who asked", () => {
    const raw = sse(chunk, { id: "x", choices: [], usage });
    const quiet = readRelayAnswer(raw, { stream: true, wantsUsage: false }).finish(0.5);
    expect(quiet).toBe(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    const full = readRelayAnswer(raw, { stream: true, wantsUsage: true }).finish(0.5);
    expect(full.match(/"usage"/g)).toHaveLength(1);
    expect(full).toContain('"cost":0.5');
    expect(full.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("refuses an answer without counts, without choices, or that is not JSON", () => {
    const bad = (raw: string, stream = false) =>
      expect(() => readRelayAnswer(raw, { stream, wantsUsage: true })).toThrow("bad_response");
    bad(JSON.stringify({ choices: [{ message: { content: "hey" } }] }));
    bad(JSON.stringify({ choices: [], usage }));
    bad("<html>");
    bad("null");
    bad(sse(chunk), true);
    bad("data: {broken\n\n", true);
    bad(JSON.stringify({ choices: [{}], usage: { ...usage, completion_tokens: -5 } }));
  });
});
