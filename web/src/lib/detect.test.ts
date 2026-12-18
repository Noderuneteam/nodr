import { describe, expect, it } from "vitest";
import { detect } from "./detect";
import { EXAMPLES, RECORDED } from "./examples";
import { explain } from "./explain";

const YOU = "0x2222222222222222222222222222222222222222";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

describe("detect", () => {
  it("never produces a request from something that could be a secret", () => {
    const phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    const key = "ab".repeat(32);
    for (const text of [
      phrase,
      phrase.toUpperCase(),
      phrase.split(" ").join("\n"),
      `${phrase} ${phrase}`,
      key,
      `0x${key}`,
      ` 0x${key} `,
    ]) {
      expect(detect(text), text).toMatchObject({ ok: false });
    }
  });

  it("reads addresses, links and every built-in example", () => {
    expect(detect(USDG.toLowerCase())).toEqual({ ok: true, request: { kind: "address", address: USDG } });
    expect(detect("robinhood.com/claim")).toMatchObject({ ok: true, request: { kind: "domain" } });
    expect(EXAMPLES.map((e) => detect(e.paste)).map((d) => (d.ok ? d.request.kind : d.message))).toEqual([
      "tx",
      "typed",
      "domain",
      "tx",
    ]);
  });

  it("asks for the wallet instead of guessing one", () => {
    const tx = JSON.stringify({ to: USDG, data: "0x" });
    expect(detect(tx)).toMatchObject({ ok: false, needsWallet: true });
    expect(detect(tx, YOU)).toMatchObject({ ok: true, request: { kind: "tx", tx: { from: YOU } } });
  });

  it("rejects damaged JSON, unknown methods and bad addresses", () => {
    for (const text of [
      '{"to":',
      '{"method":"personal_sign","params":[]}',
      '{"to":"0x12","data":"0x","from":"' + YOU + '"}',
      '{"a":1}',
      "0x1234",
      "hello there",
    ])
      expect(detect(text), text).toMatchObject({ ok: false });
  });
});

describe("explain", () => {
  it("marks the spender and the unlimited amount, and never the token itself", () => {
    const lines = explain(RECORDED.request, RECORDED.result);
    expect(lines.map((l) => l.mark)).toEqual([null, "block", "warn"]);
    const typed = detect(EXAMPLES[1]!.paste);
    if (!typed.ok) throw new Error(typed.message);
    const spender = "0x1111111111111111111111111111111111111111";
    const amount = (2n ** 160n - 1n).toString();
    const marked = explain(typed.request, {
      verdict: "BLOCK",
      findings: [
        { code: "APPROVAL_TO_EOA", severity: "block", message: "", evidence: { token: USDG, spender } },
      ],
      actions: [{ kind: "permit2_allowance", spender, details: [{ token: USDG, amount, unlimited: true }] }],
    });
    expect(marked.find((l) => l.field === "token")?.mark).toBeNull();
    expect(marked.find((l) => l.field === "spender")?.mark).toBe("block");
    expect(marked.find((l) => l.field === "amount")?.mark).toBe("warn");
  });
});
