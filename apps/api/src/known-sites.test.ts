import { describe, expect, it } from "vitest";
import { KnownSites } from "./known-sites.js";
import { checkDomainHost } from "./security-routes.js";

const make = () =>
  new KnownSites({
    fetchedAt: "2026-12-18T00:00:00.000Z",
    blacklist: ["Evil.example", "pages.example", "robinhood-drop.example", "nodot"],
    whitelist: ["good.pages.example"],
  });
const answer = (body: unknown, init?: ResponseInit) =>
  (async () =>
    new Response(init?.status === 304 ? null : JSON.stringify(body), init)) as unknown as typeof fetch;
const many = (n: number) => Array.from({ length: n }, (_, i) => `s${i}.example`);

describe("known phishing sites", () => {
  it("finds a site and everything under it, and lets the closest name win", () => {
    const k = make();
    expect(k.find("evil.example")).toBe("evil.example");
    expect(k.find("a.b.EVIL.example")).toBe("evil.example");
    expect(k.find("notevil.example")).toBeNull();
    expect(k.find("bad.pages.example")).toBe("pages.example");
    expect(k.find("x.good.pages.example")).toBeNull();
    expect(k.info()).toEqual({ sites: 3, namingRobinhood: 1, updatedAt: "2026-12-18T00:00:00.000Z" });
  });

  it("takes a plausible new list and refuses the rest", async () => {
    const k = make();
    await expect(k.refresh(answer({ blacklist: many(1), whitelist: [] }))).rejects.toThrow("implausible");
    await expect(k.refresh(answer({ blacklist: many(50), whitelist: [] }))).rejects.toThrow("implausible");
    await expect(k.refresh(answer({ hello: 1 }))).rejects.toThrow();
    await expect(k.refresh(answer({}, { status: 500 }))).rejects.toThrow("HTTP 500");
    expect(k.find("evil.example")).toBe("evil.example");
    await k.refresh(answer({ blacklist: many(4), whitelist: [] }, { headers: { etag: "x" } }));
    expect(k.find("s3.example")).toBe("s3.example");
    expect(k.find("evil.example")).toBeNull();
    await k.refresh(answer(null, { status: 304 }));
    expect(k.info().sites).toBe(4);
  });

  it("ships a list that blocks real fakes and spares real sites", () => {
    const k = KnownSites.shipped();
    expect(k.info().sites).toBeGreaterThan(100_000);
    expect(k.find("airdrop-robinhood.com")).toBe("airdrop-robinhood.com");
    for (const ok of [
      "robinhood.com",
      "app.uniswap.org",
      "noderune.com",
      "github.com",
      "metamask.io",
      "x.com",
      "google.com",
      "dexscreener.com",
    ])
      expect(k.find(ok), ok).toBeNull();
  });

  it("blocks in a link check, and says whose list it is", async () => {
    const r = await checkDomainHost(
      { listedDomain: async () => null, knownSites: make() },
      "www.evil.example",
    );
    expect(r).toMatchObject({ verdict: "BLOCK", findings: [{ code: "KNOWN_PHISHING", severity: "block" }] });
    expect(r.findings[0]!.message).toContain("MetaMask");
  });
});
