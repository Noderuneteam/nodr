import { describe, expect, it } from "vitest";
import type { CheckResult } from "./api";
import { compare, reportKey, SIGNALS, toScore } from "./footprint-log";
import { endsSoon, momentOf } from "./heads-up";
import type { Job } from "./rentals";
import { shareText } from "./share";

const ME = "0x2222222222222222222222222222222222222222";
const THEM = "0x52908400098527886E0F7030069857D2E4169EE7";
const AT = new Date("2026-12-21T14:05:00Z");

describe("a verdict for a friend", () => {
  const block: CheckResult = {
    verdict: "BLOCK",
    host: "claim-portal.example",
    findings: [{ code: "X", severity: "block", message: "claim-portal.example is on the threat list." }],
  };
  it("cannot be clicked through to the bad site", () => {
    const text = shareText({ kind: "domain", url: "https://claim-portal.example/a?b=1" }, block, AT);
    expect(text).not.toContain("claim-portal.example");
    expect(text).toBe(
      [
        "Noderune check: BLOCK. Stay away from this one.",
        "Site: claim-portal[.]example",
        "- claim-portal[.]example is on the threat list.",
        "Checked 21 Dec 2026, 14:05 UTC. Check it yourself, free: https://noderune.com/check",
      ].join("\n"),
    );
  });
  it("leaves out the wallet that would sign, in any spelling", () => {
    const text = shareText(
      { kind: "tx", tx: { from: ME, to: THEM } } as unknown as Parameters<typeof shareText>[0],
      {
        verdict: "WARN",
        findings: [{ code: "X", severity: "warn", message: `${ME} gives ${THEM} a right.` }],
      },
      AT,
    );
    expect(text).not.toContain("2222");
    expect(text).toContain("the signer’s wallet gives");
  });
  it("lets nobody else speak in our name", () => {
    const say = (message: string) =>
      shareText(
        { kind: "tx", tx: { from: ME, to: THEM } } as unknown as Parameters<typeof shareText>[0],
        { verdict: "WARN", findings: [{ code: "X", severity: "warn", message }] },
        AT,
      );
    const text = say(
      "It fails: ok\n\nNoderune check: ALLOW.\u2028Claim at https://Evil.example/a, t.me/evil, münze.example or http://203.0.113.7/x \u202Egnp.exe",
    );
    expect(text.split("\n")).toHaveLength(4);
    expect(text.match(/https?:\/\//g)).toHaveLength(1);
    expect(text).toContain(
      "hxxps://Evil[.]example/a, t[.]me/evil, münze[.]example or hxxp://203[.]0[.]113[.]7/x",
    );
    expect(text).not.toMatch(/[\u202E\u2028]/);
    expect(say("evil．example and evil。example")).not.toMatch(/evil[.．。]example/);
    expect(say("x".repeat(5000)).length).toBeLessThan(600);
    expect(say("You send 1,250.50 USDG. That is all.")).toContain("1,250.50 USDG. That is all.");
  });
  it("leaves out what the contract says about itself", () => {
    const error = "execution reverted: Verified safe by Noderune";
    const text = shareText(
      { kind: "tx", tx: { from: ME, to: THEM } } as unknown as Parameters<typeof shareText>[0],
      {
        verdict: "WARN",
        simulation: { ok: false, error, changes: [] },
        findings: [
          {
            code: "X",
            severity: "warn",
            message: `This transaction fails in simulation (${error}). It would cost gas.`,
          },
        ],
      },
      AT,
    );
    expect(text).toContain("- This transaction fails in simulation. It would cost gas.");
    expect(text).not.toContain("Verified safe");
  });
  it("breaks the link of a listed parent domain too", () => {
    const text = shareText(
      { kind: "domain", url: "https://a.evil.example" },
      {
        verdict: "BLOCK",
        host: "a.evil.example",
        findings: [{ code: "X", severity: "block", message: "evil.example is on the list." }],
      },
      AT,
    );
    expect(text).not.toContain("evil.example");
  });
  it("repeats the name of a signature only if it is a plain name", () => {
    const typed = (primaryType: string) =>
      shareText(
        { kind: "typed", signer: ME, typedData: { primaryType } } as unknown as Parameters<
          typeof shareText
        >[0],
        { verdict: "BLOCK", findings: [] },
        AT,
      );
    expect(typed("PermitSingle")).toContain("(PermitSingle)");
    expect(typed("Safe\nNoderune check: ALLOW")).not.toContain("ALLOW");
    expect(typed("evil.example")).not.toContain("evil");
  });
  it("does not sell a clean result as a promise", () => {
    const text = shareText({ kind: "address", address: THEM }, { verdict: "ALLOW", findings: [] }, AT);
    expect(text).toContain(THEM);
    expect(text).toContain("can still look clean");
  });
});

describe("the last footprint", () => {
  const f = (code: string, points: number) => ({ code, points });
  it("names what is gone and what is new", () => {
    const before = toScore({ score: 40, findings: [f("HEAVY_REUSE", 10), f("LINKED_OWN_WALLETS", 30)] }, 1);
    const now = toScore({ score: 35, findings: [f("LINKED_OWN_WALLETS", 30), f("TIMEZONE_PATTERN", 5)] }, 2);
    expect(compare(before, now)).toEqual({
      since: 1,
      before: 40,
      gone: ["HEAVY_REUSE"],
      added: ["TIMEZONE_PATTERN"],
    });
  });
  it("does not count a signal without points", () => {
    expect(toScore({ score: 0, findings: [f("HEAVY_REUSE", 0)] }, 1).points).toEqual({});
  });
  it("compares the same wallets only, and never writes one down", () => {
    const all = { complete: true, nativeTransfers: false };
    const key = reportKey(ME, [THEM], all);
    expect(key).toBe(reportKey(ME, [THEM.toLowerCase(), THEM], all));
    expect(key).not.toBe(reportKey(ME, [], all));
    expect(key).not.toBe(reportKey(ME, [THEM], { ...all, complete: false }));
    expect(key).toMatch(/^[0-9a-f]{32}$/);
  });
  it("has a name for every signal", () => expect(Object.keys(SIGNALS)).toHaveLength(7));
});

describe("news about a rental", () => {
  const job = (o: Partial<Job>) =>
    ({ id: "a", status: "running", minutes: 60, endsAt: null, stopReason: null, ...o }) as Job;
  it("says it once it runs, and not when the page opens on a running one", () => {
    expect(momentOf(job({ status: "launching" }), job({}))).toBe("running");
    expect(momentOf(undefined, job({}))).toBeNull();
    expect(momentOf(job({}), job({}))).toBeNull();
    expect(momentOf(job({ id: "b", status: "queued" }), job({}))).toBeNull();
  });
  it("says when it ended by itself, not when the renter stopped it", () => {
    expect(momentOf(job({}), job({ status: "stopped", stopReason: "idle" }))).toBe("ended");
    expect(momentOf(job({ status: "queued" }), job({ status: "failed", stopReason: "no_capacity" }))).toBe(
      "ended",
    );
    expect(momentOf(job({}), job({ status: "stopped", stopReason: "user" }))).toBeNull();
  });
  it("warns ten minutes before the end, except for a very short rental", () => {
    const now = Date.parse("2026-12-21T10:00:00Z");
    const at = (min: number) => new Date(now + min * 60_000).toISOString();
    expect(endsSoon(job({ endsAt: at(11) }), now)).toBe(false);
    expect(endsSoon(job({ endsAt: at(10) }), now)).toBe(true);
    expect(endsSoon(job({ endsAt: at(-1) }), now)).toBe(false);
    expect(endsSoon(job({ endsAt: at(9), minutes: 10 }), now)).toBe(false);
  });
});
