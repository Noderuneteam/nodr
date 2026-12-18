import { describe, expect, it } from "vitest";
import { decodeFunctionData, getAddress, keccak256, sliceHex, type Address, type Hex } from "viem";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import {
  announcerAbi,
  announceCalldata,
  buildMetadata,
  collectActivity,
  computeStealthPrivateKey,
  formatMetaAddress,
  generateStealthAddress,
  generateStealthKeys,
  isMyAnnouncement,
  parseMetaAddress,
  parseMetadata,
  registerKeysCalldata,
  registryAbi,
  scoreFootprint,
  stealthKeysFromSignature,
  StealthError,
  type AddressLabel,
  RangeRefusedError,
  createPacer,
  TooLateError,
  type LogReader,
  type TransferEvent,
} from "./index.js";

const EPH = `0x${"11".repeat(32)}` as Hex;
const SPEND = `0x${"22".repeat(32)}` as Hex;
const VIEW = `0x${"33".repeat(32)}` as Hex;
const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");

describe("stealth addresses (ERC-5564 scheme 1)", () => {
  // Fixed keys: the derived values are locked so any change to the math is caught.
  const sig = `0x${SPEND.slice(2)}${VIEW.slice(2)}1b` as Hex;
  const keys = stealthKeysFromSignature(sig);

  it("derives keys from a signature like the reference SDK (keccak of r and of s)", () => {
    expect(keys.spendingPrivateKey).toBe(keccak256(SPEND));
    expect(keys.viewingPrivateKey).toBe(keccak256(VIEW));
    expect(stealthKeysFromSignature(sig)).toEqual(keys);
    expect(() => stealthKeysFromSignature("0x1234")).toThrow(StealthError);
  });

  it("sender and recipient reach the same address, and the derived key controls it", () => {
    for (let i = 0; i < 20; i++) {
      const k = generateStealthKeys();
      const g = generateStealthAddress(formatMetaAddress(k));
      expect(g.viewTag).toBeGreaterThanOrEqual(0);
      expect(g.viewTag).toBeLessThanOrEqual(255);
      expect(isMyAnnouncement(g, k)).toBe(true);
      // Point addition (sender) and scalar addition (recipient) are independent paths.
      expect(privateKeyToAddress(computeStealthPrivateKey(g, k))).toBe(g.stealthAddress);
      const other = generateStealthKeys();
      expect(isMyAnnouncement(g, other)).toBe(false);
      expect(() => computeStealthPrivateKey(g, other)).toThrow(StealthError);
    }
  });

  it("is deterministic for a fixed ephemeral key (locked vector)", () => {
    const g = generateStealthAddress(keys, EPH);
    expect(g).toEqual(generateStealthAddress(formatMetaAddress(keys, "rh"), EPH));
    // Ephemeral public key cross-checked against viem: compressed form of the account key.
    const full = privateKeyToAccount(EPH).publicKey;
    const y = BigInt(`0x${full.slice(66)}`);
    expect(g.ephemeralPublicKey).toBe(`0x${y % 2n === 0n ? "02" : "03"}${full.slice(4, 68)}`);
    expect(g).toMatchSnapshot();
  });

  it("validates meta-addresses", () => {
    const k = generateStealthKeys();
    const uri = formatMetaAddress(k);
    expect(uri).toMatch(/^st:eth:0x[0-9a-f]{132}$/);
    expect(parseMetaAddress(uri)).toEqual({
      spendingPublicKey: k.spendingPublicKey,
      viewingPublicKey: k.viewingPublicKey,
    });
    expect(parseMetaAddress(k.spendingPublicKey)).toEqual({
      spendingPublicKey: k.spendingPublicKey,
      viewingPublicKey: k.spendingPublicKey,
    });
    const notOnCurve = `0x02${"ff".repeat(32)}`;
    for (const bad of [
      `st:eth:${notOnCurve}${k.viewingPublicKey.slice(2)}`,
      `0x04${"11".repeat(64)}`,
      "st:eth",
      "st:eth:0x12",
      "st:e th:0x00",
      "0xzz",
    ]) {
      expect(() => parseMetaAddress(bad)).toThrow(StealthError);
    }
  });

  it("never throws on junk announcements", () => {
    const k = generateStealthKeys();
    const junk = {
      stealthAddress: getAddress(`0x${"ab".repeat(20)}`),
      ephemeralPublicKey: "0x1234" as Hex,
      viewTag: 1,
    };
    expect(isMyAnnouncement(junk, k)).toBe(false);
    expect(isMyAnnouncement({ ...junk, ephemeralPublicKey: `0x02${"ff".repeat(32)}` }, k)).toBe(false);
  });

  it("encodes metadata and calldata the standard way", () => {
    const g = generateStealthAddress(keys, EPH);
    const native = buildMetadata(g.viewTag, { kind: "native", amount: 10n ** 18n });
    expect(sliceHex(native, 1, 5)).toBe("0xeeeeeeee");
    expect(parseMetadata(native)).toEqual({
      viewTag: g.viewTag,
      asset: { kind: "native", amount: 10n ** 18n },
    });
    const erc20 = buildMetadata(7, { kind: "erc20", token: USDG, amount: 5_000_000n });
    expect(parseMetadata(erc20)).toEqual({
      viewTag: 7,
      asset: { kind: "erc20", token: USDG, amount: 5_000_000n },
    });
    expect(parseMetadata(buildMetadata(9))).toEqual({ viewTag: 9, asset: null });
    expect(parseMetadata("0x")).toBeNull();
    expect(parseMetadata(`0x01${"99".repeat(60)}`)).toEqual({ viewTag: 1, asset: null });
    expect(() => buildMetadata(256)).toThrow(StealthError);

    const call = decodeFunctionData({
      abi: announcerAbi,
      data: announceCalldata(g, { kind: "erc20", token: USDG, amount: 1n }),
    });
    expect(call.args).toEqual([
      1n,
      g.stealthAddress,
      g.ephemeralPublicKey,
      buildMetadata(g.viewTag, { kind: "erc20", token: USDG, amount: 1n }),
    ]);
    const reg = decodeFunctionData({ abi: registryAbi, data: registerKeysCalldata(keys) });
    expect(reg.args[1]).toBe(`${keys.spendingPublicKey}${keys.viewingPublicKey.slice(2)}`);
  });
});

const ME = getAddress("0x1000000000000000000000000000000000000001");
const MINE2 = getAddress("0x1000000000000000000000000000000000000002");
const CEX = getAddress("0x2000000000000000000000000000000000000002");
const SHOP = getAddress("0x3000000000000000000000000000000000000003");
let n = 0;
const ev = (from: Address, to: Address, value: bigint, block: bigint, timestamp?: number): TransferEvent => ({
  token: USDG,
  from,
  to,
  value,
  blockNumber: block,
  logIndex: 0,
  txHash: `0x${(++n).toString(16).padStart(64, "0")}` as Hex,
  ...(timestamp !== undefined ? { timestamp } : {}),
});
const coverage = { tokens: [USDG], fromBlock: 0n, toBlock: 100n, complete: true, nativeTransfers: false };

describe("footprint score", () => {
  it("scores a quiet wallet low", () => {
    const r = scoreFootprint({
      address: ME,
      ownWallets: [],
      events: [ev(SHOP, ME, 5n, 10n)],
      sentCount: 2,
      labels: new Map(),
      coverage,
    });
    expect(r.level).toBe("low");
    expect(r.findings.map((f) => f.code)).toEqual(["FIRST_FUNDER_PUBLIC"]);
  });

  it("finds identity links, own-wallet links, pass-throughs, time zones and reuse", () => {
    const labels = new Map<Address, AddressLabel>([[CEX, { kind: "exchange", name: "Some Exchange" }]]);
    const day = 1_800_000_000 - (1_800_000_000 % 86_400);
    const events = [
      ev(CEX, ME, 1_000_000n, 1n, day + 9 * 3600),
      ev(ME, MINE2, 1_000_000n, 2n, day + 10 * 3600), // pass-through + own-wallet link
      ...Array.from({ length: 12 }, (_, i) =>
        ev(
          ME,
          getAddress(`0x40000000000000000000000000000000000000${(10 + i).toString(16).padStart(2, "0")}`),
          7n,
          BigInt(10 + i),
          day + (9 + (i % 6)) * 3600,
        ),
      ),
    ];
    const r = scoreFootprint({
      address: ME,
      ownWallets: [MINE2, ME],
      events,
      sentCount: 250,
      labels,
      coverage,
    });
    expect(r.findings.map((f) => f.code).sort()).toEqual([
      "FUNDED_BY_IDENTIFIED",
      "HEAVY_REUSE",
      "LINKED_OWN_WALLETS",
      "PASS_THROUGH_AMOUNTS",
      "TIMEZONE_PATTERN",
    ]);
    expect(r.level).toBe("high");
    expect(r.score).toBeLessThanOrEqual(100);
    expect(r.findings.find((f) => f.code === "TIMEZONE_PATTERN")!.evidence.windowStartUtc).toBe(7);
  });

  it("matches each deposit with one payment only", () => {
    const score = (events: TransferEvent[]) =>
      scoreFootprint({ address: ME, ownWallets: [], events, sentCount: 3, labels: new Map(), coverage });
    const pairs = (events: TransferEvent[]) =>
      (score(events).findings.find((f) => f.code === "PASS_THROUGH_AMOUNTS")?.evidence.pairs as unknown[]) ??
      [];
    const paid = [2n, 3n, 4n].map((b) => ev(ME, SHOP, 50n, b, 2_000));
    expect(pairs([ev(SHOP, ME, 50n, 1n, 1_000), ...paid])).toHaveLength(1);
    // A deposit too old to count does not hide a fresh one.
    const old = ev(SHOP, ME, 50n, 1n, 1_000);
    const fresh = ev(SHOP, ME, 50n, 2n, 1_000 + 5 * 86_400);
    const out = ev(ME, SHOP, 50n, 3n, 2_000 + 5 * 86_400);
    expect(pairs([old, fresh, out])).toEqual([{ in: fresh.txHash, out: out.txHash }]);
  });

  it("reads a time zone only from transactions this wallet sent", () => {
    const codes = (events: TransferEvent[]) =>
      scoreFootprint({
        address: ME,
        ownWallets: [],
        events,
        sentCount: 1,
        labels: new Map(),
        coverage,
      }).findings.map((f) => f.code);
    const inbound = Array.from({ length: 12 }, (_, i) => ev(SHOP, ME, BigInt(i + 1), BigInt(i + 1), 36_000));
    expect(codes(inbound)).not.toContain("TIMEZONE_PATTERN");
    const swap = Array.from({ length: 12 }, (_, i) => ({
      ...ev(ME, SHOP, BigInt(i + 1), 5n, 36_000),
      logIndex: i,
      txHash: `0x${"7".repeat(64)}` as Hex,
    }));
    expect(codes(swap)).not.toContain("TIMEZONE_PATTERN");
  });

  it("does not depend on how addresses are written", () => {
    const low = (a: Address) => a.toLowerCase() as Address;
    const maker = getAddress("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
    const r = scoreFootprint({
      address: low(ME),
      ownWallets: [],
      events: [ev(low(maker), low(ME), 5n, 1n)],
      sentCount: 1,
      labels: new Map([[low(maker), { kind: "exchange", name: "Some Exchange" }]]),
      coverage,
    });
    expect(r.findings.map((f) => f.code)).toEqual(["FUNDED_BY_IDENTIFIED"]);
  });

  it("does not call an old echo a pass-through", () => {
    const r = scoreFootprint({
      address: ME,
      ownWallets: [],
      events: [ev(SHOP, ME, 50n, 1n, 1_000), ev(ME, SHOP, 50n, 2n, 1_000 + 3 * 86_400)],
      sentCount: 1,
      labels: new Map(),
      coverage,
    });
    expect(r.findings.some((f) => f.code === "PASS_THROUGH_AMOUNTS")).toBe(false);
  });
});

describe("activity collector", () => {
  function reader(logs: TransferEvent[], maxRange: bigint, head = 1_000n) {
    const calls: [bigint, bigint][] = [];
    const r: LogReader = {
      head: async () => head,
      async transferLogs(_t, from, to, side, who) {
        calls.push([from, to]);
        if (to - from + 1n > maxRange) throw new RangeRefusedError("range too large");
        return logs.filter(
          (l) => l.blockNumber >= from && l.blockNumber <= to && (side === "from" ? l.from : l.to) === who,
        );
      },
      blockTime: async (b) => 1_700_000_000 + Number(b),
      sentCount: async () => 3,
    };
    return { r, calls };
  }

  it("splits refused ranges, dedupes self-transfers and stamps times", async () => {
    const logs = [ev(SHOP, ME, 1n, 5n), ev(ME, ME, 2n, 700n), ev(ME, SHOP, 3n, 999n)];
    const { r, calls } = reader(logs, 300n);
    const a = await collectActivity(r, ME, {
      tokens: [USDG],
      fromBlock: 0n,
      windowBlocks: 1_000n,
      minWindowBlocks: 100n,
    });
    expect(a.events.map((e) => e.value)).toEqual([1n, 2n, 3n]);
    expect(a.events.every((e) => e.timestamp === 1_700_000_000 + Number(e.blockNumber))).toBe(true);
    expect(a.coverage.complete).toBe(true);
    expect(calls.length).toBeGreaterThan(2);
  });

  it("stops at the call and event caps and says so, keeping the oldest events", async () => {
    const logs = Array.from({ length: 50 }, (_, i) => ev(SHOP, ME, BigInt(i), BigInt(i * 10)));
    const capped = await collectActivity(reader(logs, 10_000n).r, ME, {
      tokens: [USDG],
      fromBlock: 0n,
      maxEvents: 10,
    });
    expect(capped.events).toHaveLength(10);
    expect(capped.events[0]!.blockNumber).toBe(0n);
    expect(capped.coverage.complete).toBe(false);
    let clock = 0;
    const slow = await collectActivity(reader(logs, 10_000n).r, ME, {
      tokens: [USDG],
      fromBlock: 0n,
      windowBlocks: 100n,
      deadlineMs: 3,
      now: () => clock++,
    });
    expect(slow.coverage.complete).toBe(false);
    expect(slow.events.length).toBeLessThan(50);
    const refused = await collectActivity(reader(logs, 1n).r, ME, {
      tokens: [USDG],
      fromBlock: 0n,
      minWindowBlocks: 500n,
      maxCalls: 5,
    });
    expect(refused.coverage.complete).toBe(false);
  });
});

describe("review fixes (round 5)", () => {
  const k = generateStealthKeys();

  it("refuses junk signatures that would give publicly known keys", () => {
    const r = "22".repeat(32);
    const s = "33".repeat(32);
    for (const bad of [
      `0x${"00".repeat(65)}`,
      `0x${"00".repeat(32)}${s}1b`,
      `0x${r}${"ff".repeat(32)}1b`,
      `0x${r}${s}05`,
      `0x${r}${s}1`,
    ]) {
      expect(() => stealthKeysFromSignature(bad as Hex)).toThrow(StealthError);
    }
    expect(() => stealthKeysFromSignature(`0x${r}${s}1c`)).not.toThrow();
  });

  it("accepts EIP-3770 short names with hyphens", () => {
    const hex = formatMetaAddress(k).slice("st:eth:".length);
    expect(parseMetaAddress(`st:arb-sep:${hex}`).spendingPublicKey).toBe(k.spendingPublicKey);
    expect(() => parseMetaAddress(`st:-bad:${hex}`)).toThrow(StealthError);
  });

  it("scans junk without throwing, but fails fast on bad keys", () => {
    const g = generateStealthAddress(k);
    expect(isMyAnnouncement({ ...g, stealthAddress: "0x1234" as Address }, k)).toBe(false);
    expect(() => isMyAnnouncement(g, { ...k, spendingPublicKey: "0x02ff" as Hex })).toThrow(StealthError);
  });

  it("parses only single-asset, whole-byte metadata", () => {
    const one = buildMetadata(3, { kind: "erc20", token: USDG, amount: 9n });
    expect(parseMetadata(`${one}f` as Hex)).toBeNull();
    expect(parseMetadata(`${one}${one.slice(4)}` as Hex)).toEqual({ viewTag: 3, asset: null });
    expect(parseMetadata(`${one.slice(0, 4)}23b872dd${one.slice(12)}` as Hex)?.asset).toEqual({
      kind: "erc20",
      token: USDG,
      amount: 9n,
    });
    expect(() => buildMetadata(1, { kind: "native", amount: 1n << 256n })).toThrow(StealthError);
  });

  it("does not treat an empty ephemeral key as 'pick one for me'", () => {
    expect(() => generateStealthAddress(k, "" as Hex)).toThrow(StealthError);
    expect(() =>
      formatMetaAddress({
        spendingPublicKey: `0x04${"11".repeat(64)}`,
        viewingPublicKey: k.viewingPublicKey,
      }),
    ).toThrow(StealthError);
  });
});

describe("rate-limit safety", () => {
  it("spaces calls out across callers", async () => {
    let t = 0;
    const waits: number[] = [];
    const p = createPacer(
      2_000,
      () => t,
      async (ms) => void waits.push(ms),
    );
    await Promise.all([p.take(), p.take(), p.take()]);
    expect(waits).toEqual([2_000, 4_000]);
    t = 10_000;
    await p.take();
    expect(waits).toHaveLength(2);
  });

  it("does not take a turn that comes after the deadline", async () => {
    const waits: number[] = [];
    const p = createPacer(
      2_000,
      () => 0,
      async (ms) => void waits.push(ms),
    );
    await p.take(1_000);
    await expect(p.take(1_000)).rejects.toThrow(TooLateError);
    await p.take(5_000); // the refused turn is still free
    expect(waits).toEqual([2_000]);
  });

  it("does not split ranges on a rate limit or outage", async () => {
    let calls = 0;
    const reader: LogReader = {
      head: async () => 100_000_000n,
      transferLogs: async () => {
        calls++;
        throw new Error("Too Many Requests");
      },
      blockTime: async () => 0,
      sentCount: async () => 0,
    };
    const waits: number[] = [];
    const a = await collectActivity(reader, ME, {
      tokens: [USDG],
      fromBlock: 0n,
      wait: async (ms) => void waits.push(ms),
    });
    expect(calls).toBe(44); // 11 windows (0 … 100M) x 2 sides, one retry each, never split
    expect(waits.every((w) => w === 10_000)).toBe(true);
    expect(a.coverage.complete).toBe(false);

    // A single 429 followed by success leaves the result complete.
    let failOnce = true;
    const flaky: LogReader = {
      ...reader,
      transferLogs: async () => (failOnce ? ((failOnce = false), Promise.reject(new Error("429"))) : []),
    };
    expect(
      (await collectActivity(flaky, ME, { tokens: [USDG], fromBlock: 0n, wait: async () => {} })).coverage
        .complete,
    ).toBe(true);
  });
});
