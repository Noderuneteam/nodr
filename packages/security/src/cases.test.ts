import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { CASES, NOW, SITE_CASES, type World } from "./cases.js";
import { checkAddress, checkTransaction, checkTypedData, type EngineDeps } from "./engine.js";
import { RULES } from "./rules.js";

const depsOf = (w: World = {}): EngineDeps => ({
  now: () => NOW,
  chain: {
    chainId: 4663,
    async getCode(a) {
      if (w.down === "code") throw new Error("down");
      return w.codes?.[getAddress(a)] ?? "0x";
    },
    async simulate() {
      if (w.down === "simulation") throw new Error("down");
      return w.sim ?? { ok: true, changes: [], approvals: [], recipients: [] };
    },
  },
  threats: {
    async listedAddresses(list) {
      if (w.down === "threats") throw new Error("down");
      return new Map(list.flatMap((a) => (w.listed?.[a] ? [[a, w.listed[a]] as const] : [])));
    },
  },
});

describe("the public cases", () => {
  it.each(CASES.map((c) => [c.kind, c.name, c] as const))("%s: %s", async (_kind, _name, c) => {
    const deps = depsOf(c.world);
    const r =
      c.kind === "transaction"
        ? await checkTransaction(deps, c.tx, c.opts)
        : c.kind === "signature"
          ? await checkTypedData(deps, c, c.opts)
          : await checkAddress(deps, c, c.opts);
    expect([...new Set(r.findings.map((f) => f.code))].sort()).toEqual([...c.expect.codes].sort());
    expect(r.verdict).toBe(c.expect.verdict);
  });
});

describe("the public list of rules", () => {
  const all = [...CASES, ...SITE_CASES];

  it("names every finding the code can give, and nothing else", () => {
    const here = new URL(".", import.meta.url);
    const source = [
      ...readdirSync(here)
        .filter((f) => f.endsWith(".ts") && !/cases|rules|test/.test(f))
        .map((f) => new URL(f, here)),
      new URL("../../../apps/api/src/security-routes.ts", here),
    ]
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    const said = new Set(
      [...source.matchAll(/code:([^,;]*)[,;]/g)].flatMap((m) =>
        [...m[1]!.matchAll(/"([A-Z0-9_]+)"/g)].map((x) => x[1]!),
      ),
    );
    expect([...said].sort()).toEqual(RULES.map((r) => r.code).sort());
  });

  it("has a case for every rule, in every kind of check it applies to", () => {
    for (const r of RULES)
      for (const where of r.applies) {
        const cases = where === "site" ? SITE_CASES : CASES.filter((c) => c.kind === where);
        const hit = cases.filter((c) => c.expect.codes.includes(r.code));
        expect(hit.length, `${r.code} on a ${where}`).toBeGreaterThan(0);
      }
  });

  it("has a case that blocks for every rule that can block", () => {
    for (const r of RULES.filter((x) => x.gives !== "WARN"))
      expect(
        all.some((c) => c.expect.verdict === "BLOCK" && c.expect.codes.includes(r.code)),
        r.code,
      ).toBe(true);
  });

  it("never blocks on warnings alone", () => {
    const blocking = new Set(RULES.filter((r) => r.gives !== "WARN").map((r) => r.code));
    for (const c of all)
      if (c.expect.verdict === "BLOCK")
        expect(
          c.expect.codes.some((x) => blocking.has(x)),
          c.name,
        ).toBe(true);
  });
});
