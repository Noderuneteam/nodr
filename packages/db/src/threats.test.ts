import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "./db.js";
import { createTestDb } from "./testing.js";
import { addThreat, listedAddresses, listedDomain, normalizeDomain, removeThreat } from "./threats.js";

const BAD = "0x00000000000000000000000000000000000000Ba";
const OK = "0x00000000000000000000000000000000000000Cc";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  await db.close();
});

describe("threat list", () => {
  it("normalizes domains, including IDNs and URLs", () => {
    expect(normalizeDomain("HTTPS://Claim.Example.COM./airdrop?x=1")).toBe("claim.example.com");
    expect(normalizeDomain("exаmple.com")).toBe("xn--exmple-4nf.com"); // Cyrillic "а"
    expect(normalizeDomain("https://claim_now.evil.xyz/a")).toBe("claim_now.evil.xyz");
    expect(normalizeDomain("localhost")).toBeNull();
    expect(normalizeDomain("not a domain")).toBeNull();
  });

  it("lists, looks up case-insensitively, refuses duplicates and delists", async () => {
    expect(await addThreat(db, { kind: "address", value: BAD, reason: "drainer", source: "seed" })).toBe(
      true,
    );
    expect(
      await addThreat(db, { kind: "address", value: BAD.toLowerCase(), reason: "again", source: "seed" }),
    ).toBe(false);

    const hits = await listedAddresses(db, [BAD, OK]);
    expect([...hits]).toEqual([[BAD, "drainer"]]);

    expect(await removeThreat(db, "address", BAD)).toBe(true);
    expect((await listedAddresses(db, [BAD])).size).toBe(0);
    // Relisting after a delisting is a new row.
    expect(await addThreat(db, { kind: "address", value: BAD, reason: "back", source: "manual" })).toBe(true);
    expect((await listedAddresses(db, [BAD])).get(BAD)).toBe("back");
  });

  it("matches listed parent domains but not the bare TLD", async () => {
    await addThreat(db, { kind: "domain", value: "evil-claim.xyz", reason: "phishing", source: "seed" });
    expect(await listedDomain(db, "https://app.evil-claim.xyz/connect")).toEqual({
      domain: "evil-claim.xyz",
      reason: "phishing",
    });
    expect(await listedDomain(db, "good.xyz")).toBeNull();
  });

  it("rejects invalid entries", async () => {
    await expect(
      addThreat(db, { kind: "address", value: "0x1234", reason: "x", source: "seed" }),
    ).rejects.toThrow();
    await expect(
      addThreat(db, { kind: "domain", value: "nope", reason: "x", source: "seed" }),
    ).rejects.toThrow();
    await expect(
      addThreat(db, { kind: "address", value: OK, reason: "   ", source: "seed" }),
    ).rejects.toThrow();
  });
});
