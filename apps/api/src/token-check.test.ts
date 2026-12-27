import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  multicall3Abi,
  parseAbi,
  parseAbiParameters,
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
  type PoolKey,
  type TokenReads,
  type TradeAnswer,
} from "./token-check.js";

const at = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TOKEN = at(0xa1);
const USDG = at(0xc1);
const WETH = at(0xc2);
const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const HOLDER = at(0xd1);
const V3 = at(0xb3);
const OWNER = at(0xe1);
const TRANSFER: Hex = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const V4_SWAP = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";
const lookups = parseAbi([
  "function getPool(address a, address b, uint24 fee) view returns (address)",
  "function getPair(address a, address b) view returns (address)",
  "function owner() view returns (address)",
]);
const permit2 = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "function transferFrom(address from, address to, uint160 amount, address token)",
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
  receipt: { address: Address; topics: Hex[]; data: Hex }[];
  pool: PoolKey | null;
  /** What a trade in a market with this code of its own comes to. */
  trades: (hooks: Address) => TradeAnswer;
  ownerSays: Hex | null;
  /** It has a plain Uniswap v3 market too. */
  v3?: boolean;
  v3Money?: bigint;
};
let trouble: Error | null;
let spies: { fresh: string[] };
let asked: { pools: number; spent: bigint[] };
let db: Db;

const balance = (a: string) => t.balances.get(a.toLowerCase()) ?? 0n;
function view(to: string, data: Hex): Hex | null {
  const { functionName, args } = decodeFunctionData({ abi, data });
  if (functionName === "getPool")
    return word(args![2] === 3000 && args![1] === WETH && t.v3 ? BigInt(V3) : 0n);
  if (functionName === "getPair") return word(0n);
  if (to === WETH && functionName === "balanceOf") return word(t.v3Money ?? 10n ** 18n);
  if (to.toLowerCase() !== TOKEN.toLowerCase()) return null;
  if (functionName === "symbol") return encodeAbiParameters([{ type: "string" }], [t.symbol]);
  if (functionName === "totalSupply") return word(10n ** 9n);
  if (functionName === "owner" && t.ownerSays) return t.ownerSays;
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
      const own = s.to.toLowerCase() === PERMIT2.toLowerCase();
      const { functionName, args } = decodeFunctionData({ abi: own ? permit2 : abi, data: s.data });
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
      const arrives = t.moves(from.toLowerCase(), to.toLowerCase(), amount, own ? PERMIT2 : s.from, late);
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
  receiptLogs: async () => t.receipt,
  poolOf: async () => (asked.pools++, t.pool),
  trade: async (pool, _token, spend) => (asked.spent.push(spend), t.trades(pool.hooks)),
};
/** What the market writes down about a trade: the amounts of its two coins, seen from the trader. */
const swap = (
  address: Address,
  amount0: bigint,
  amount1: bigint,
  price = 2n ** 96n,
  liquidity = 10n ** 18n,
) => ({
  address,
  topics: [V4_SWAP, word(77n)] as Hex[],
  data: encodeAbiParameters(parseAbiParameters("int128, int128, uint160, uint128"), [
    amount0,
    amount1,
    price,
    liquidity,
  ]),
});
const check = () =>
  checkToken(db, reads, { weth: WETH, usdg: USDG, known: [{ address: USDG, symbol: "USDG" }] }, TOKEN);
const codes = (r: { findings: { code: string }[] }) => r.findings.map((f) => f.code);

beforeEach(async () => {
  db = await createTestDb();
  trouble = null;
  spies = { fresh: [] };
  asked = { pools: 0, spent: [] };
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
    receipt: [swap(PM, 5n, -100n)],
    pool: { currency0: zeroAddress, currency1: TOKEN, fee: 100, tickSpacing: 1, hooks: zeroAddress },
    trades: () => ({ bought: true, lost: 200 }),
    ownerSays: null,
  };
});
afterEach(() => db.close());

describe("a token before you buy it", () => {
  it("passes one that can be sold and changed by nobody", async () => {
    const r = await check();
    expect(r).toMatchObject({
      verdict: "ALLOW",
      market: { name: "Uniswap v4", address: PM, ownCode: false },
      sale: { canSell: true, lostOnBuy: 0, lostOnSale: 0, holdersTried: 1, holdersCanSell: 1 },
      lastSale: 1_700_000_000,
    });
    expect(codes(r)).toEqual(["CAN_SELL", "TRADE_COST", "NO_POWERS"]);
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
    const real = { receipt: t.receipt, pool: t.pool };
    const fakes: Partial<typeof t>[] = [
      { receipt: [swap(TOKEN, 5n, -100n)] },
      { receipt: [swap(PM, -5n, 100n)] }, // Somebody bought it.
      { pool: { currency0: zeroAddress, currency1: USDG, fee: 100, tickSpacing: 1, hooks: zeroAddress } }, // Another token was sold.
      { pool: null },
      { receipt: [] },
    ];
    for (const fake of fakes) {
      Object.assign(t, real, fake);
      const r = await check();
      expect(r).toMatchObject({ verdict: "WARN", lastSale: null, recentRead: true });
      expect(codes(r)).toContain("NO_SALE_SEEN");
    }
    Object.assign(t, real, { pool: { ...real.pool!, hooks: at(0xf2) } });
    expect(await check()).toMatchObject({ lastSale: 1_700_000_000, market: { ownCode: true } });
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

  describe("its market", () => {
    const HOOKS = at(0xf2);
    const own = () => Object.assign(t, { pool: { ...t.pool!, hooks: HOOKS } });

    it("tells what buying and selling there costs", async () => {
      own();
      expect(await check()).toMatchObject({
        verdict: "ALLOW",
        market: { ownCode: true },
        trade: { canSell: true, lost: 200 },
      });
      expect(asked.spent).toEqual([10n ** 15n]);
      for (const [lost, verdict] of [
        [1_500, "WARN"],
        [9_800, "BLOCK"],
      ] as const) {
        t.trades = () => ({ bought: true, lost });
        const r = await check();
        expect(r.verdict).toBe(verdict);
        expect(codes(r)[0]).toBe("TRADE_COST");
      }
    });

    it("catches a market that only lets people in", async () => {
      own();
      t.trades = () => ({ bought: true, lost: null });
      const r = await check();
      expect(r).toMatchObject({ verdict: "BLOCK", sale: { canSell: true }, trade: { canSell: false } });
      expect(codes(r)[0]).toBe("MARKET_BLOCKS_SALE");
    });

    it("warns about markets that it could not test", async () => {
      // Traded against a coin that we do not know: nothing to pay with.
      Object.assign(t, { pool: { ...t.pool!, currency0: at(0xf3) } });
      const plain = await check();
      expect(plain).toMatchObject({ verdict: "WARN", market: { ownCode: false }, trade: null });
      expect(codes(plain)[0]).toBe("MARKET_NOT_TESTED");
      own();
      const r = await check();
      expect(r).toMatchObject({ verdict: "WARN", market: { ownCode: true }, trade: null });
      expect(codes(r)[0]).toBe("MARKET_NOT_TESTED");
      expect(asked.spent).toEqual([]);
    });

    it("warns when it could not buy there", async () => {
      t.trades = () => ({ bought: false, lost: null });
      const r = await check();
      expect(r).toMatchObject({ verdict: "WARN", trade: null });
      expect(codes(r)[0]).toBe("MARKET_REFUSED_US");
    });

    it("goes by the deepest market and warns about the others", async () => {
      const [DEEP, SMALL] = [at(0xf4), at(0xf5)];
      const markets = [SMALL, DEEP].map((hooks) => ({ ...t.pool!, hooks }));
      const Q96 = 2n ** 96n;
      t.receipt = [1n, 2n].map((id) => ({
        ...swap(PM, 5n, -100n, Q96, id === 1n ? 10n ** 17n : 10n ** 18n),
        topics: [V4_SWAP, word(id)],
      }));
      const poolOf = vi.spyOn(reads, "poolOf").mockImplementation(async (id) => markets[Number(id) - 1]!);
      // A cheap market of a scammer's own can't cover for the one that people use.
      t.trades = (hooks) => ({ bought: true, lost: hooks === DEEP ? null : 10 });
      expect(await check()).toMatchObject({ verdict: "BLOCK", trade: { canSell: false } });
      t.trades = (hooks) => ({ bought: true, lost: hooks === DEEP ? 9_900 : 10 });
      expect(await check()).toMatchObject({ verdict: "BLOCK", trade: { lost: 9_900 } });
      t.trades = (hooks) => ({ bought: true, lost: hooks === DEEP ? 100 : null });
      expect(codes(await check())[0]).toBe("ONE_MARKET_BLOCKS");
      t.trades = (hooks) => ({ bought: true, lost: hooks === DEEP ? 100 : 9_900 });
      expect(await check()).toMatchObject({ verdict: "WARN", trade: { lost: 100 } });
      t.trades = (hooks) => ({ bought: hooks !== DEEP, lost: 10 });
      expect(codes(await check())[0]).toBe("MARKET_NOT_TESTED");
      poolOf.mockRestore();
    });

    it("only warns when most of it is in a plain market", async () => {
      t.v3 = true;
      t.balances.set(V3.toLowerCase(), 10n ** 9n);
      const ask = async (answer: TradeAnswer) => {
        t.trades = () => answer;
        const r = await check();
        expect(r).toMatchObject({ market: { name: "Uniswap v3", ownCode: false }, trade: null });
        return [r.verdict, codes(r)[0]];
      };
      expect(await ask({ bought: true, lost: 6_700 })).toEqual(["WARN", "ONE_MARKET_COSTS"]);
      expect(await ask({ bought: true, lost: null })).toEqual(["WARN", "ONE_MARKET_BLOCKS"]);
      expect(await ask({ bought: false, lost: null })).toEqual(["WARN", "MARKET_REFUSED_US"]);
      expect((await ask({ bought: true, lost: 300 }))[0]).toBe("ALLOW");
      // A token can claim that most of it is there. An empty market covers for nothing.
      t.v3Money = 10n ** 15n;
      t.trades = () => ({ bought: true, lost: null });
      expect(await check()).toMatchObject({ verdict: "BLOCK", trade: { canSell: false } });
    });

    it("ranks all the markets it finds before it picks three", async () => {
      const DEEP = at(0xf9);
      const markets = [1, 2, 3, 4].map((n) => ({ ...t.pool!, hooks: n === 4 ? DEEP : at(0xf0 + n) }));
      t.receipt = [1n, 2n, 3n, 4n].map((id) => ({
        ...swap(PM, 5n, -100n, 2n ** 96n, id === 4n ? 10n ** 18n : 10n ** 17n),
        topics: [V4_SWAP, word(id)],
      }));
      const poolOf = vi.spyOn(reads, "poolOf").mockImplementation(async (id) => markets[Number(id) - 1]!);
      t.trades = (hooks) => ({ bought: true, lost: hooks === DEEP ? null : 10 });
      expect(await check()).toMatchObject({ verdict: "BLOCK", trade: { canSell: false } });
      expect(asked.spent).toHaveLength(3);
      poolOf.mockRestore();
    });

    it("warns about a market with almost nothing in it", async () => {
      t.receipt = [swap(PM, 5n, -100n, 2n ** 96n, 10n ** 15n)];
      expect(codes(await check())).toContain("THIN_MARKET");
      Object.assign(t, { v3: true, v3Money: 10n ** 15n, receipt: [] });
      t.balances.set(V3.toLowerCase(), 10n ** 9n);
      const r = await check();
      expect(r.verdict).toBe("WARN");
      expect(codes(r)).toContain("THIN_MARKET");
    });

    it("does not let markets against unknown coins take the place of real ones", async () => {
      const HIDDEN = at(0xf8);
      const markets = [1, 2, 3, 4].map((n) =>
        n === 4 ? { ...t.pool!, hooks: HIDDEN } : { ...t.pool!, currency0: at(0x10 + n) },
      );
      t.receipt = [1n, 2n, 3n, 4n].map((id) => ({
        ...swap(PM, 5n, -100n, 2n ** 96n, id === 4n ? 10n ** 15n : 10n ** 30n),
        topics: [V4_SWAP, word(id)],
      }));
      const poolOf = vi.spyOn(reads, "poolOf").mockImplementation(async (id) => markets[Number(id) - 1]!);
      t.trades = () => ({ bought: true, lost: null });
      expect(await check()).toMatchObject({ verdict: "BLOCK", trade: { canSell: false } });
      poolOf.mockRestore();
    });

    it("says so when it was traded in a market that nobody can name", async () => {
      const hidden = { ...swap(PM, 7n, -70n), topics: [V4_SWAP, word(99n)] as Hex[] };
      const moved = { address: TOKEN, topics: [TRANSFER, word(1n), word(2n)], data: word(70n) };
      const real = t.pool;
      const poolOf = vi
        .spyOn(reads, "poolOf")
        .mockImplementation(async (id) => (id === word(99n) ? null : real));
      // Some other coin on the way of a longer trade is no concern.
      t.receipt = [swap(PM, 5n, -100n), hidden];
      expect((await check()).verdict).toBe("ALLOW");
      t.receipt = [swap(PM, 5n, -100n), hidden, moved];
      const r = await check();
      expect(r).toMatchObject({ verdict: "WARN", trade: { canSell: true } });
      expect(codes(r)[0]).toBe("MARKET_NOT_TESTED");
      poolOf.mockRestore();
    });

    it("still counts when the plain test was not possible", async () => {
      t.moves = () => null;
      t.trades = () => ({ bought: true, lost: null });
      expect(await check()).toMatchObject({ verdict: "BLOCK", sale: null, trade: { canSell: false } });
    });

    it("finds the sale in a market that was bought in first", async () => {
      own();
      t.receipt = [swap(PM, -5n, 100n), swap(PM, 5n, -100n)];
      expect(await check()).toMatchObject({
        verdict: "ALLOW",
        lastSale: 1_700_000_000,
        trade: { lost: 200 },
      });
    });

    it("looks up only a few markets, however full a transaction is", async () => {
      t.pool = null;
      t.receipt = Array.from({ length: 200 }, (_, i) => ({
        ...swap(PM, 5n, -100n),
        topics: [V4_SWAP, word(BigInt(i))],
      }));
      expect(codes(await check())).toContain("NO_SALE_SEEN");
      expect(asked.pools).toBeLessThanOrEqual(7);
    });

    it("never turns a silent chain into an answer", async () => {
      t.trades = () => {
        throw new Error("Too Many Requests");
      };
      await expect(check()).rejects.toThrow(TokenUnavailableError);
    });
  });

  it("does not blame the token when the network is busy", async () => {
    // As viem reports it: the message repeats the request, and that has the word "gas" in it.
    const busy = Object.assign(new Error('HTTP request failed. Request body: {"gas":"0x2dc6c0"}'), {
      details: "Too Many Requests",
    });
    const simulate = vi.spyOn(reads, "simulate").mockRejectedValue(busy);
    await expect(check()).rejects.toThrow(TokenUnavailableError);
    simulate.mockRejectedValue(Object.assign(new Error("RPC Request failed."), { details: "out of gas" }));
    expect(codes(await check())).toContain("NOT_TESTED");
    simulate.mockRestore();
  });

  it("only a plain zero means that the owner is gone", async () => {
    t.code = `0x60016340c10f1914`;
    for (const strange of ["0x", word(2n ** 200n), `${word(0n)}00`, "0x00"] as Hex[]) {
      t.ownerSays = strange;
      expect(await check(), strange).toMatchObject({ verdict: "WARN", owner: null });
    }
    t.ownerSays = word(BigInt("0x000000000000000000000000000000000000dead"));
    expect((await check()).verdict).toBe("ALLOW");
  });

  it("says when there was no holder to test, and counts what holders lose", async () => {
    t.balances.delete(HOLDER.toLowerCase());
    expect(codes(await check())).toContain("NO_HOLDER_TESTED");
    t.balances.set(HOLDER.toLowerCase(), 40_000n);
    const holdersPay = (part: bigint) => {
      t.moves = (from, _to, amount) => (from === HOLDER.toLowerCase() ? amount / part : amount);
    };
    holdersPay(100n);
    expect(await check()).toMatchObject({ verdict: "BLOCK", sale: { canSell: true, holdersCanSell: 0 } });
    t.moves = (from, _to, amount) => (from === HOLDER.toLowerCase() ? (amount * 7n) / 10n : amount);
    expect(await check()).toMatchObject({ verdict: "WARN", sale: { lostOnSale: 3_000, holdersCanSell: 1 } });
  });

  it("does not count a holder who moved it away in the meantime", async () => {
    const real = reads.simulate;
    const simulate = vi.spyOn(reads, "simulate").mockImplementation((now, later) => {
      t.balances.delete(HOLDER.toLowerCase());
      return real(now, later);
    });
    const r = await check();
    simulate.mockRestore();
    expect(r).toMatchObject({ verdict: "WARN", sale: { canSell: true, holdersTried: 0 } });
    expect(codes(r)).not.toContain("HOLDERS_STUCK");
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
