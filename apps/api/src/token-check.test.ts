import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  multicall3Abi,
  parseAbi,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { addThreat, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { PERMIT2 } from "@noderune/security";
import { kept } from "./lookups.js";
import {
  checkToken,
  NotATokenError,
  powersIn,
  TokenUnavailableError,
  type TokenReads,
} from "./token-check.js";

const at = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TOKEN = at(0xa1);
const USDG = at(0xc1);
const WETH = at(0xc2);
const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const HOLDER = at(0xd1);
const OWNER = at(0xe1);
const V4_SWAP = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";
const lookups = parseAbi([
  "function getPool(address a, address b, uint24 fee) view returns (address)",
  "function getPair(address a, address b) view returns (address)",
  "function owner() view returns (address)",
]);
const abi = [...erc20Abi, ...lookups];
const word = (v: bigint) => encodeAbiParameters([{ type: "uint256" }], [v]);
const TRUE = word(1n);

/** A small token that lives in memory, with the tricks real ones use. */
let t: {
  symbol: string;
  code: Hex;
  owner: Address | null;
  slot: Hex;
  balances: Map<string, bigint>;
  /** What of an amount arrives. Null: it reverts. */
  moves: (from: string, to: string, amount: bigint, by: string, late: boolean) => bigint | null;
  logs: "ok" | "wide" | "down";
  realSale: boolean;
};
let trouble: Error | null;
let spies: { fresh: string[] };
let db: Db;

const balance = (a: string) => t.balances.get(a.toLowerCase()) ?? 0n;
function view(to: string, data: Hex): Hex | null {
  const { functionName, args } = decodeFunctionData({ abi, data });
  if (functionName === "getPool" || functionName === "getPair") return word(0n);
  if (to.toLowerCase() !== TOKEN.toLowerCase()) return null;
  if (functionName === "symbol") return encodeAbiParameters([{ type: "string" }], [t.symbol]);
  if (functionName === "totalSupply") return word(10n ** 9n);
  if (functionName === "owner") return t.owner ? word(BigInt(t.owner)) : null;
  if (functionName === "balanceOf") return word(balance(String(args![0])));
  return null;
}
const reads: TokenReads = {
  async call(_to, data) {
    if (trouble) throw trouble;
    const list = decodeFunctionData({ abi: multicall3Abi, data }).args![0] as readonly {
      target: Address;
      callData: Hex;
    }[];
    return encodeFunctionResult({
      abi: multicall3Abi,
      functionName: "aggregate3",
      result: list.map((c) => {
        const r = view(c.target, c.callData);
        return { success: r !== null, returnData: r ?? "0x" };
      }),
    });
  },
  getCode: async (a) => (a.toLowerCase() === TOKEN.toLowerCase() ? t.code : "0x"),
  getSlot: async () => t.slot,
  blockTime: async () => 1_700_000_000,
  head: async () => 50_000_000n,
  async simulate(now, later) {
    const kept = new Map(t.balances);
    const allowed = new Set<string>();
    const run = (late: boolean) => (s: { from: string; to: string; data: Hex }) => {
      const { functionName, args } = decodeFunctionData({ abi, data: s.data });
      if (functionName === "balanceOf") return { ok: true, data: word(balance(String(args![0]))) };
      if (functionName === "approve") {
        allowed.add(s.from.toLowerCase());
        return { ok: true, data: TRUE };
      }
      const [from, to, amount] = (functionName === "transfer" ? [s.from, ...args!] : args!) as [
        string,
        string,
        bigint,
      ];
      if (from.toLowerCase() === PM.toLowerCase()) spies.fresh.push(to);
      const arrives = t.moves(from.toLowerCase(), to.toLowerCase(), amount, s.from, late);
      if (arrives === null || balance(from) < amount) return { ok: false, data: "0x" as Hex };
      if (functionName === "transferFrom" && !allowed.has(from.toLowerCase()))
        return { ok: false, data: "0x" as Hex };
      if (arrives > 0n) {
        t.balances.set(from.toLowerCase(), balance(from) - amount);
        t.balances.set(to.toLowerCase(), balance(to) + arrives);
      }
      return { ok: true, data: TRUE };
    };
    const out = [now.map(run(false)), later.map(run(true))] as Awaited<ReturnType<TokenReads["simulate"]>>;
    t.balances = kept;
    return out;
  },
  async transfers() {
    if (t.logs === "down") throw new Error("Too Many Requests");
    if (t.logs === "wide") return null;
    return [
      { from: PM, to: HOLDER, tx: "0x01", block: 10n },
      { from: HOLDER, to: PM, tx: "0x02", block: 20n },
    ];
  },
  receiptLogs: async () =>
    t.realSale ? [{ address: PM, topic: V4_SWAP }] : [{ address: TOKEN, topic: V4_SWAP }],
};
const check = () =>
  checkToken(db, reads, { weth: WETH, usdg: USDG, known: [{ address: USDG, symbol: "USDG" }] }, TOKEN);
const codes = (r: { findings: { code: string }[] }) => r.findings.map((f) => f.code);

beforeEach(async () => {
  db = await createTestDb();
  trouble = null;
  spies = { fresh: [] };
  t = {
    symbol: "MEME",
    code: "0x6001",
    owner: null,
    slot: word(0n),
    balances: new Map([
      [PM.toLowerCase(), 1_000_000n],
      [HOLDER.toLowerCase(), 40_000n],
    ]),
    moves: (_f, _t, amount) => amount,
    logs: "ok",
    realSale: true,
  };
});
afterEach(() => db.close());

describe("a token before you buy it", () => {
  it("passes one that can be sold and changed by nobody", async () => {
    const r = await check();
    expect(r).toMatchObject({
      verdict: "ALLOW",
      market: { name: "Uniswap v4", address: PM },
      sale: { canSell: true, lostOnBuy: 0, lostOnSale: 0, holdersTried: 1, holdersCanSell: 1 },
      lastSale: 1_700_000_000,
    });
    expect(codes(r)).toEqual(["CAN_SELL", "NO_POWERS"]);
  });

  it("uses another unknown wallet every time", async () => {
    await check();
    await check();
    expect(new Set(spies.fresh).size).toBe(2);
  });

  it("blocks one that can only be bought", async () => {
    t.moves = (from, to, amount) => (to === PM.toLowerCase() ? null : amount);
    const r = await check();
    expect(r.verdict).toBe("BLOCK");
    expect(codes(r).slice(0, 2)).toEqual(["CANNOT_SELL", "HOLDERS_STUCK"]);
  });

  it("is not fooled by a sale that says yes and moves nothing", async () => {
    t.moves = (_f, to, amount) => (to === PM.toLowerCase() ? 0n : amount);
    expect((await check()).sale).toMatchObject({ canSell: false, holdersCanSell: 0 });
  });

  it("finds one that lets you sell only at first, or not through an app", async () => {
    t.moves = (_f, to, amount, _by, late) => (late && to === PM.toLowerCase() ? null : amount);
    expect((await check()).verdict).toBe("BLOCK");
    t.moves = (_f, _t, amount, by) => (by.toLowerCase() === PERMIT2.toLowerCase() ? null : amount);
    expect(codes(await check())).toContain("CANNOT_SELL");
  });

  it("finds one that stops people after they bought", async () => {
    t.moves = (from, _t, amount) => (from === HOLDER.toLowerCase() ? null : amount);
    const r = await check();
    expect(r).toMatchObject({ verdict: "BLOCK", sale: { canSell: true, holdersCanSell: 0 } });
  });

  it.each([
    [500n, "ALLOW"],
    [2_000n, "WARN"],
    [6_000n, "BLOCK"],
  ])("a cost of %s hundredths of a percent on a sale is %s", async (cost, verdict) => {
    t.moves = (_f, to, amount) => (to === PM.toLowerCase() ? amount - (amount * cost) / 10_000n : amount);
    const r = await check();
    expect(r.verdict).toBe(verdict);
    expect(Math.abs(r.sale!.lostOnSale - Number(cost))).toBeLessThan(50);
  });

  it("never calls an untested sale fine", async () => {
    t.moves = () => null;
    expect(await check()).toMatchObject({ verdict: "WARN", sale: null });
    t.balances.set(PM.toLowerCase(), 3n);
    const r = await check();
    expect(r).toMatchObject({ verdict: "WARN", sale: null, market: null });
    expect(codes(r)).toContain("NO_MARKET");
  });

  it("believes the market's own record of a sale, not the token's", async () => {
    t.realSale = false;
    const r = await check();
    expect(r).toMatchObject({ verdict: "WARN", lastSale: null, recentRead: true });
    expect(codes(r)).toContain("NO_SALE_SEEN");
  });

  it("still tests a sale when the newest transfers can't be read, and says so", async () => {
    t.logs = "down";
    const r = await check();
    expect(r).toMatchObject({ verdict: "WARN", recentRead: false, sale: { canSell: true, holdersTried: 0 } });
    expect(codes(r)).toContain("RECENT_UNREAD");
    t.logs = "wide";
    expect((await check()).sale?.canSell).toBe(true);
  });

  it("names who can change the rules", async () => {
    const mint = toFunctionSelector("mint(address,uint256)").slice(2);
    t.code = `0x6001${"63" + mint}14`;
    t.owner = OWNER;
    expect(await check()).toMatchObject({ verdict: "WARN", owner: OWNER, powers: ["make new tokens"] });
    t.owner = zeroAddress;
    expect(await check()).toMatchObject({ verdict: "ALLOW", owner: null });
    t.code = "0x6001";
    t.slot = word(BigInt(at(0xf1)));
    expect(await check()).toMatchObject({ verdict: "WARN", codeCanChange: true });
  });

  it("does not take half of two numbers for a function", () => {
    const mint = `63${toFunctionSelector("mint(address,uint256)").slice(2)}`;
    expect(powersIn(`0x60${mint}`)).toEqual(["make new tokens"]);
    expect(powersIn(`0x6${mint}0`)).toEqual([]);
  });

  it("blocks a borrowed name and a listed token", async () => {
    t.symbol = "usdg";
    expect(codes(await check())[0]).toBe("BORROWED_NAME");
    t.symbol = "ETH";
    expect((await check()).verdict).toBe("BLOCK");
    t.symbol = "MEME";
    await addThreat(db, { kind: "address", value: TOKEN, reason: "drainer", source: "manual" });
    expect(codes(await check())[0]).toBe("LISTED");
  });

  it("no answer from the chain is no verdict", async () => {
    trouble = new Error("Too Many Requests");
    await expect(check()).rejects.toThrow(TokenUnavailableError);
    trouble = null;
    t.code = "0x";
    await expect(check()).rejects.toThrow(NotATokenError);
  });
});

it("keeps an answer for a minute, and trouble not at all", async () => {
  let clock = 0;
  let runs = 0;
  let fail = false;
  const ask = kept(
    async () => {
      runs++;
      if (fail) throw new Error("down");
      return runs;
    },
    () => clock,
  );
  expect([await ask(TOKEN), await ask(TOKEN.toLowerCase() as Address), await ask(USDG)]).toEqual([1, 1, 2]);
  clock = 60_000;
  fail = true;
  await expect(ask(TOKEN)).rejects.toThrow("down");
  fail = false;
  expect(await ask(TOKEN)).toBe(4);
});
