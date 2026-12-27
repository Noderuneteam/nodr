import { randomBytes } from "node:crypto";
import {
  bytesToHex,
  decodeFunctionResult,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  maxUint256,
  multicall3Abi,
  parseAbi,
  parseAbiItem,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { MAINNET } from "@noderune/chain";
import { listedAddresses, type Db } from "@noderune/db";
import { classifyCode, PERMIT2, type Severity, type Verdict } from "@noderune/security";
import { brokeIt, symbolOf } from "./permissions.js";

/** One call of a simulation, and what came back. */
export interface SimStep {
  from: Address;
  to: Address;
  data: Hex;
  value?: bigint;
}
export interface SimAnswer {
  ok: boolean;
  data: Hex;
}
export interface TokenTransfer {
  from: Address;
  to: Address;
  tx: Hex;
  block: bigint;
}

/** What this needs from the chain. Every read throws when the chain does not answer. */
export interface TokenReads {
  call(to: Address, data: Hex): Promise<Hex>;
  getCode(address: Address): Promise<Hex | undefined>;
  getSlot(address: Address, slot: Hex): Promise<Hex | undefined>;
  blockTime(block: bigint): Promise<number>;
  head(): Promise<bigint>;
  /** The second list runs an hour later than the first, after everything the first one did. */
  simulate(now: SimStep[], later: SimStep[]): Promise<[SimAnswer[], SimAnswer[]]>;
  /** Null when the range holds more than the RPC gives at once. */
  transfers(token: Address, fromBlock: bigint, toBlock: bigint): Promise<TokenTransfer[] | null>;
  receiptLogs(tx: Hex): Promise<{ address: string; topics: readonly Hex[]; data: Hex }[]>;
  /** What a Uniswap v4 market is made of. Null: we could not find out. `search` looks further, at a price. */
  poolOf(id: Hex, search: boolean): Promise<PoolKey | null>;
  /** Buys a token in a Uniswap v4 market for `spend` of its other coin and sells it again an hour later. */
  trade(pool: PoolKey, token: Address, spend: bigint): Promise<TradeAnswer>;
}
export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}
export interface TradeAnswer {
  bought: boolean;
  /** In hundredths of a percent, all fees included. Null: it could not be sold. */
  lost: number | null;
}

export interface TokenOptions {
  /** Tokens whose name we vouch for. */
  known: { address: Address; symbol: string }[];
  weth: Address;
  usdg: Address;
}

export interface TokenFinding {
  code: string;
  severity: Severity;
  message: string;
}

export interface TokenReport {
  address: Address;
  symbol: string | null;
  known: boolean;
  verdict: Verdict;
  findings: TokenFinding[];
  /** `ownCode`: the market runs code of its own. Null: unknown. */
  market: { name: string; address: Address; ownCode: boolean | null } | null;
  /** The sale we simulated. Null: it could not be tried. Shares are in hundredths of a percent. */
  sale: {
    canSell: boolean;
    lostOnBuy: number;
    lostOnSale: number;
    holdersTried: number;
    holdersCanSell: number;
  } | null;
  /** A buy and a sale through a Uniswap v4 market. `lost` has all fees in it. Null: not tried, or not possible. */
  trade: { canSell: boolean; lost: number } | null;
  /** When somebody last really sold it, in seconds. Null: none seen, or see recentRead. */
  lastSale: number | null;
  /** False: the newest transfers could not be read, so nothing is known about real sales. */
  recentRead: boolean;
  owner: Address | null;
  powers: string[];
  codeCanChange: boolean;
}

/** The chain did not answer. Never the same as "nothing found". */
export class TokenUnavailableError extends Error {}
export class NotATokenError extends Error {}

/** Uniswap's own contracts on this chain (developers.uniswap.org). A pool counts only if one of these made it. */
const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const V3_FACTORY: Address = "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA";
const V2_FACTORY: Address = "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f";
const factoryAbi = parseAbi([
  "function getPool(address a, address b, uint24 fee) view returns (address)",
  "function getPair(address a, address b) view returns (address)",
]);
const ownerAbi = parseAbi(["function owner() view returns (address)"]);
const [V4_SWAP, V3_SWAP, V2_SWAP] = [
  parseAbiItem(
    "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
  ),
  parseAbiItem(
    "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  ),
  parseAbiItem(
    "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
  ),
].map((e) => encodeEventTopics({ abi: [e] })[0]!) as [Hex, Hex, Hex];

const TRANSFER = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer" })[0]!;

const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const BEACON_SLOT: Hex = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const CLONE = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3/i;
const DEAD = "0x000000000000000000000000000000000000dead";

/** Functions that let someone change the rules after you bought. Found by their number in the code. */
const POWERS: [what: string, signatures: string[]][] = [
  ["make new tokens", ["mint(address,uint256)", "mint(uint256)", "issue(uint256)"]],
  [
    "stop all transfers",
    ["pause()", "setPaused(bool)", "setTrading(bool)", "setTradingEnabled(bool)", "disableTrading()"],
  ],
  [
    "block single wallets",
    [
      "blacklist(address)",
      "blacklist(address,bool)",
      "addBlacklist(address)",
      "addToBlacklist(address)",
      "setBlacklist(address,bool)",
      "blacklistAddress(address,bool)",
      "blockAddress(address)",
      "freeze(address)",
      "setBot(address,bool)",
      "setBots(address[],bool)",
      "addBots(address[])",
      "blockBots(address[])",
    ],
  ],
  [
    "change what a trade costs",
    [
      "setFee(uint256)",
      "setFees(uint256,uint256)",
      "setTax(uint256)",
      "setTaxes(uint256,uint256)",
      "setBuyFee(uint256)",
      "setSellFee(uint256)",
      "setBuyTax(uint256)",
      "setSellTax(uint256)",
      "updateFees(uint256,uint256)",
      "setTaxFeePercent(uint256)",
    ],
  ],
  [
    "limit how much you may hold or sell",
    [
      "setMaxTxAmount(uint256)",
      "setMaxTxPercent(uint256)",
      "setMaxWallet(uint256)",
      "setMaxWalletSize(uint256)",
    ],
  ],
];
const POWER_CODES = POWERS.map(
  ([what, signatures]) => [what, signatures.map((s) => `63${toFunctionSelector(s).slice(2)}`)] as const,
);

/** What the code lets someone do. Only whole bytes count, or half of two numbers would look like one. */
export function powersIn(code: string): string[] {
  const hex = code.toLowerCase().replace(/^0x/, "");
  const has = (needle: string) => {
    for (let i = hex.indexOf(needle); i >= 0; i = hex.indexOf(needle, i + 1)) if (i % 2 === 0) return true;
    return false;
  };
  return POWER_CODES.filter(([, codes]) => codes.some(has)).map(([what]) => what);
}

const WINDOWS = [100_000n, 9_000_000n];
const HOLDERS = 4;
const uint = (data: Hex | null | undefined) => (data && data.length >= 66 ? BigInt(data.slice(0, 66)) : null);
const asAddress = (data: Hex | null | undefined): Address | null =>
  data && data.length === 66 && /^0x0{24}/.test(data) && BigInt(data) !== 0n
    ? getAddress(`0x${data.slice(26)}`)
    : null;
const balanceOf = (who: Address) =>
  encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] });
const transfer = (to: Address, amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] });
const percent = (bps: number) => `${(bps / 100).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
/** How much of `sent` did not arrive, in hundredths of a percent. */
export const lost = (sent: bigint, arrived: bigint) =>
  arrived >= sent ? 0 : Number(((sent - arrived) * 10_000n) / sent);

/**
 * Can this token be sold, and who can still change its rules? Everything is read or simulated at the
 * newest block; nothing is sent. The markets come from Uniswap's own factories and the test wallet is a new
 * random one, so a token can neither point us to a market of its own nor make an exception for our test.
 */
export async function checkToken(
  db: Db,
  reads: TokenReads,
  o: TokenOptions,
  token: Address,
): Promise<TokenReport> {
  const down = (cause?: unknown): never => {
    throw new TokenUnavailableError("the chain did not answer", { cause });
  };
  /** Null for the whole list: the token itself broke the request. */
  const batch = async (list: { to: Address; data: Hex }[]): Promise<(Hex | null)[]> => {
    try {
      const data = await reads.call(
        MAINNET.multicall3,
        encodeFunctionData({
          abi: multicall3Abi,
          functionName: "aggregate3",
          args: [list.map((c) => ({ target: c.to, allowFailure: true, callData: c.data }))],
        }),
      );
      return decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data }).map((r) =>
        r.success ? r.returnData : null,
      );
    } catch (err) {
      if (brokeIt(err)) return list.map(() => null);
      return down(err);
    }
  };

  const code = await reads.getCode(token).catch(down);
  if (classifyCode(token, code).kind !== "contract") throw new NotATokenError("no contract there");

  // ---- Where it trades, from contracts that the token has no say in ----
  const quotes = [o.weth, o.usdg].filter((q) => q.toLowerCase() !== token.toLowerCase());
  const lookups = quotes.flatMap((q) => [
    ...[100, 500, 3000, 10000].map((fee) => ({
      name: "Uniswap v3",
      quote: q,
      to: V3_FACTORY,
      data: encodeFunctionData({ abi: factoryAbi, functionName: "getPool", args: [token, q, fee] }),
    })),
    {
      name: "Uniswap v2",
      quote: q,
      to: V2_FACTORY,
      data: encodeFunctionData({ abi: factoryAbi, functionName: "getPair", args: [token, q] }),
    },
  ]);
  const [found, implementation, beacon, listed] = await Promise.all([
    batch(lookups),
    reads.getSlot(token, IMPLEMENTATION_SLOT).catch(down),
    reads.getSlot(token, BEACON_SLOT).catch(down),
    listedAddresses(db, [token]),
  ]);
  if (found.every((f) => f === null)) down();
  const places = [
    { name: "Uniswap v4", address: POOL_MANAGER, quote: null },
    ...found.flatMap((f, i) => {
      const address = asAddress(f);
      return address ? [{ name: lookups[i]!.name, address, quote: lookups[i]!.quote }] : [];
    }),
  ];

  const facts = await batch([
    { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "symbol" }) },
    { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "totalSupply" }) },
    { to: token, data: encodeFunctionData({ abi: ownerAbi, functionName: "owner" }) },
    ...places.map((p) => ({ to: token, data: balanceOf(p.address) })),
  ]);
  if (uint(facts[1]) === null || uint(facts[3]) === null)
    throw new NotATokenError("it does not answer like a token");
  const stock = places.map((p, i) => ({ ...p, held: uint(facts[3 + i]) ?? 0n }));
  const market = stock.reduce((a, b) => (b.held > a.held ? b : a));
  /** Less than this is dust that somebody left behind, not a market. */
  const traded = market.held >= 4_000n;

  // ---- Who can change it ----
  const target = asAddress(implementation);
  const codeCanChange = target !== null || asAddress(beacon) !== null;
  const clone = CLONE.exec(code!)?.[1];
  const behind = target ?? (clone ? getAddress(`0x${clone}`) : null);
  const powers = powersIn(code! + ((behind && (await reads.getCode(behind).catch(down))) ?? "").slice(2));
  const ownerAnswer = facts[2];
  const owner = asAddress(ownerAnswer);
  // Only a plain zero, or the dead address, means that nobody is left. Any other strange answer is a warning.
  const givenUp = (ownerAnswer?.length === 66 && BigInt(ownerAnswer) === 0n) || owner?.toLowerCase() === DEAD;

  // ---- Can it be sold ----
  // These are the widest reads, so the first to be refused on a busy day. The test of a sale goes on
  // without them, and the answer says what is missing.
  const recent = traded ? await newest(reads, token).catch(() => null) : [];
  const [sale, lastSold] = traded
    ? await Promise.all([
        trySale(reads, batch, token, market, recent ?? []),
        findSales(
          reads,
          o,
          token,
          // All of them: how much of it a market holds is what the token says, and it may lie.
          stock,
          recent ?? [],
        ).catch(() => undefined),
      ])
    : [null, null];
  const onV4 = traded && market.quote === null;
  // What the token says it holds decides nothing here. The other coin does, and that one can't lie.
  const plainMoney = market.quote
    ? (uint((await batch([{ to: market.quote, data: balanceOf(market.address) }]))[0]) ?? 0n)
    : 0n;
  const plainCounts = market.quote !== null && plainMoney >= (realMoney(o, market.quote) ?? 0n);
  const inMarket = await tryMarkets(reads, o, token, lastSold?.pools ?? [], plainCounts).catch(down);
  const recentRead = recent !== null && lastSold !== undefined;
  const lastSale = lastSold?.at ?? null;

  // ---- What it means ----
  const knownAs = o.known.find((k) => k.address.toLowerCase() === token.toLowerCase());
  const symbol = knownAs?.symbol ?? symbolOf(facts[0]);
  const original =
    !knownAs && symbol
      ? [...o.known, { symbol: "ETH", address: null }].find(
          (k) => k.symbol.toLowerCase() === symbol.toLowerCase(),
        )
      : undefined;
  const findings: TokenFinding[] = [];
  const add = (code: string, severity: Severity, message: string) =>
    findings.push({ code, severity, message });
  /** Real for every token, but no reason to doubt one that we know. */
  const unlessKnown = (s: Severity): Severity => (knownAs ? "info" : s);

  const costly = (bps: number): Severity => (bps >= 5_000 ? "block" : bps >= 1_000 ? "warn" : "info");

  const reason = listed.get(token);
  if (reason) add("LISTED", "block", `It is on the threat list: ${reason}.`);
  if (original)
    add(
      "BORROWED_NAME",
      "block",
      original.address
        ? `It calls itself ${symbol}, but it is not the ${original.symbol} you may know. That one is ${original.address}.`
        : "It calls itself ETH. The real ETH of this chain is not a token and has no address.",
    );
  if (!traded)
    add(
      "NO_MARKET",
      "warn",
      "We found no Uniswap market that holds it, so we could not test a sale. It may trade somewhere else, or nowhere.",
    );
  else if (!sale)
    add(
      "NOT_TESTED",
      "warn",
      "A new wallet could not get it from the market in our test, so we don’t know if you could sell it. Trading may be closed.",
    );
  else {
    if (!sale.canSell)
      add("CANNOT_SELL", "block", "A new wallet could buy it in our test, but could not sell it again.");
    else
      add("CAN_SELL", "info", "In our test, a new wallet bought it and could sell it again an hour later.");
    if (sale.lostOnBuy > 0)
      add(
        "COST_ON_BUY",
        costly(sale.lostOnBuy),
        `${percent(sale.lostOnBuy)} of what you buy does not arrive in your wallet.`,
      );
    if (sale.canSell && sale.lostOnSale > 0)
      add(
        "COST_ON_SALE",
        costly(sale.lostOnSale),
        `Up to ${percent(sale.lostOnSale)} of what you sell is lost on the way to the market.`,
      );
    const stuck = sale.holdersTried - sale.holdersCanSell;
    if (stuck > 0)
      add(
        "HOLDERS_STUCK",
        stuck === sale.holdersTried ? "block" : "warn",
        `${stuck} of ${sale.holdersTried} recent holders could not sell it in our test.`,
      );
    if (!recentRead)
      add(
        "RECENT_UNREAD",
        "warn",
        "We could not read its newest transfers just now, so we don’t know when it was last sold. Check again in a minute.",
      );
    else {
      if (lastSale === null)
        add(
          "NO_SALE_SEEN",
          unlessKnown("warn"),
          "Among its newest transfers we could not confirm a real sale by anyone.",
        );
      if (sale.holdersTried === 0)
        add(
          "NO_HOLDER_TESTED",
          unlessKnown("warn"),
          "We found no recent holder to test, so we don’t know if people get stuck after they buy.",
        );
    }
  }
  if (traded) {
    const { trade } = inMarket;
    if (trade && !trade.canSell)
      add(
        "MARKET_BLOCKS_SALE",
        "block",
        "In its market a new wallet could buy it in our test, but could not sell it back.",
      );
    else if (trade && trade.lost > 0)
      add(
        "TRADE_COST",
        costly(trade.lost),
        `Buying it in its market and selling it again cost ${percent(trade.lost)} in our test, all fees included.`,
      );
    if (inMarket.otherBlocks)
      add(
        "ONE_MARKET_BLOCKS",
        "warn",
        "In one of its markets it could be bought in our test, but not sold back. Look at which market you use.",
      );
    if (inMarket.otherLost >= 1_000)
      add(
        "ONE_MARKET_COSTS",
        "warn",
        `In one of its markets buying and selling it cost ${percent(inMarket.otherLost)} in our test. Look at which market you use.`,
      );
    // Without a confirmed sale there is no market to try, and that has a warning of its own.
    if (inMarket.thin || (market.quote && !plainCounts && !trade))
      add(
        "THIN_MARKET",
        unlessKnown("warn"),
        "Its market holds less than about $100, so there is next to nothing to sell it for.",
      );
    if (inMarket.refused)
      add(
        "MARKET_REFUSED_US",
        unlessKnown("warn"),
        onV4
          ? "A new wallet could not buy it in its market in our test, so we don’t know if you could sell it there. Trading may be limited right now."
          : "In one of its smaller markets a new wallet could not buy it in our test. Look at which market you use.",
      );
    else if (inMarket.untested || lastSold?.unknownMarket || (onV4 && lastSold && inMarket.ownCode === null))
      add(
        "MARKET_NOT_TESTED",
        unlessKnown("warn"),
        inMarket.untested || lastSold?.unknownMarket
          ? "We could not try a trade in one of its markets, so we don’t know what happens there."
          : "We could not find out which Uniswap v4 market it trades in, so we could not try a trade there.",
      );
  }
  if (codeCanChange)
    add("CODE_CAN_CHANGE", unlessKnown("warn"), "Its code can be swapped for other code at any time.");
  if (powers.length > 0) {
    const what = listText(powers);
    if (givenUp) add("POWERS_UNUSED", "info", `The code can ${what}, but its owner has given up control.`);
    else
      add(
        "POWERS",
        unlessKnown("warn"),
        owner
          ? `Its owner can ${what}.`
          : `The code can ${what}, and we could not see who is allowed to do that.`,
      );
  } else if (!codeCanChange)
    add("NO_POWERS", "info", "We found no function in its code that changes the rules later.");

  const rank = { info: 0, warn: 1, block: 2 };
  findings.sort((a, b) => rank[b.severity] - rank[a.severity]);
  const worst = findings[0]?.severity ?? "info";
  return {
    address: getAddress(token),
    symbol,
    known: !!knownAs,
    verdict: worst === "block" ? "BLOCK" : worst === "warn" ? "WARN" : "ALLOW",
    findings,
    market: traded
      ? {
          name: market.name,
          address: getAddress(market.address),
          ownCode: market.quote ? false : inMarket.ownCode,
        }
      : null,
    sale,
    trade: inMarket.trade,
    lastSale,
    recentRead,
    owner: givenUp ? null : owner,
    powers,
    codeCanChange,
  };
}

const listText = (parts: string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** The newest transfers, newest first. Quiet tokens need a longer look back than busy ones. */
async function newest(reads: TokenReads, token: Address): Promise<TokenTransfer[]> {
  const head = await reads.head();
  const back = (blocks: bigint) => reads.transfers(token, head > blocks ? head - blocks : 0n, head);
  let best: TokenTransfer[] = [];
  for (const blocks of WINDOWS) {
    const got = await back(blocks);
    // Too much for one answer: what a shorter look back finds has to do.
    if (got === null) {
      if (blocks === WINDOWS[0]) best = (await back(2_000n)) ?? (await back(50n)) ?? [];
      break;
    }
    best = got;
    if (best.length >= 40) break;
  }
  return best.sort((a, b) => (a.block === b.block ? 0 : a.block > b.block ? -1 : 1));
}

const permit2Abi = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "function transferFrom(address from, address to, uint160 amount, address token)",
]);
export const allowOnPermit2 = (from: Address, token: Address, spender: Address): SimStep => ({
  from,
  to: PERMIT2,
  data: encodeFunctionData({
    abi: permit2Abi,
    functionName: "approve",
    args: [token, spender, 2n ** 160n - 1n, 2 ** 47],
  }),
});
/** Called by the wallet itself, as in a real sale: Permit2 is never the one who sends a transaction. */
const throughPermit2 = (me: Address, to: Address, token: Address, amount: bigint): SimStep[] => [
  allowOnPermit2(me, token, me),
  {
    from: me,
    to: PERMIT2,
    data: encodeFunctionData({
      abi: permit2Abi,
      functionName: "transferFrom",
      args: [me, to, amount, token],
    }),
  },
];

/** Null when a new wallet cannot even get the token, so that selling it could not be tried. */
async function trySale(
  reads: TokenReads,
  batch: (list: { to: Address; data: Hex }[]) => Promise<(Hex | null)[]>,
  token: Address,
  market: { address: Address; held: bigint },
  recent: TokenTransfer[],
): Promise<TokenReport["sale"]> {
  const skip = new Set([zeroAddress, DEAD, token.toLowerCase(), market.address.toLowerCase()]);
  const people = [...new Set(recent.map((t) => t.to.toLowerCase()))]
    .filter((a) => !skip.has(a))
    .slice(0, 60) as Address[];
  const held = people.length ? await batch(people.map((p) => ({ to: token, data: balanceOf(p) }))) : [];
  const holders = people
    .map((address, i) => ({ address, part: (uint(held[i]) ?? 0n) / 4n }))
    .filter((h) => h.part > 0n)
    .slice(0, HOLDERS);

  // Small enough for tokens that limit how much one wallet may hold.
  const bought = market.held / 1_000n;
  const part = bought / 4n;
  if (part === 0n) return null;
  const me = getAddress(bytesToHex(randomBytes(20)));
  const at = (from: Address, data: Hex): SimStep => ({ from, to: token, data });
  const stock = at(me, balanceOf(market.address));
  const later: SimStep[] = [
    stock,
    at(me, transfer(market.address, part)),
    stock,
    // Most apps sell through Permit2, which some tokens treat differently from a plain transfer.
    at(me, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] })),
    ...throughPermit2(me, market.address, token, part),
    stock,
    ...holders.flatMap((h) => [
      at(me, balanceOf(h.address)),
      at(h.address, transfer(market.address, h.part)),
      stock,
    ]),
  ];
  let first: SimAnswer[];
  let then: SimAnswer[];
  try {
    [first, then] = await reads.simulate(
      [at(market.address, transfer(me, bought)), at(me, balanceOf(me))],
      later,
    );
  } catch (err) {
    if (brokeIt(err)) return null;
    throw new TokenUnavailableError("the chain did not answer", { cause: err });
  }
  // What arrived counts, not what the token claims: some answer "true" and move nothing.
  const got = first[1]?.ok ? uint(first[1].data) : null;
  if (!first[0]?.ok || !got) return null;
  const stockAt = (i: number) => (then[i]?.ok ? uint(then[i]!.data) : null);
  const arrived = (before: number, after: number) => {
    const a = stockAt(before);
    const b = stockAt(after);
    return a !== null && b !== null && b > a ? b - a : 0n;
  };
  const plain = arrived(0, 2);
  const throughApp = arrived(2, 6);
  const worst = plain < throughApp ? plain : throughApp;
  // Someone who gets next to nothing for it is as stuck as someone who can't sell at all.
  const holderLoss = holders.flatMap((h, i) => {
    const base = 6 + i * 3;
    // Whoever moved it away since we looked can't send it, and that says nothing about the token.
    return (stockAt(base + 1) ?? 0n) < h.part ? [] : [lost(h.part, arrived(base, base + 3))];
  });
  const free = holderLoss.filter((l) => l < 5_000);
  const lostOnBuy = lost(bought, got);
  return {
    // With less than half left there was not enough to try both ways of selling.
    canSell: worst > 0n || (lostOnBuy > 5_000 && plain > 0n),
    lostOnBuy,
    lostOnSale: Math.max(worst > 0n ? lost(part, worst) : 0, ...free),
    holdersTried: holderLoss.length,
    holdersCanSell: free.length,
  };
}

interface Place {
  address: Address;
  /** The other coin of a v2 or v3 market. Null: Uniswap v4, where all markets share one address. */
  quote: Address | null;
}
interface Market {
  pool: PoolKey;
  /** In millionths of what `realMoney` says. */
  depth: bigint;
}
interface Sales {
  /** When the newest one happened. */
  at: number;
  /** The Uniswap v4 markets it was traded in, the deepest first. */
  pools: Market[];
  /** It was traded in a market that we could not identify. */
  unknownMarket: boolean;
}

/** One check may ask for this much and no more, however a token fills its transactions. */
const SALES_LOOKED_AT = 4;
const POOLS_LOOKED_UP = 6;
const POOLS_TRIED = 3;
/** A plain market with less than this in it is no place to sell, whatever the token says. About $100. */
const REAL_USDG = 100_000_000n;
const REAL_ETH = 3n * 10n ** 16n;
/** About $100 of a coin that we can judge. Null: any other coin. */
function realMoney(o: TokenOptions, coin: Address): bigint | null {
  const c = coin.toLowerCase();
  if (c === zeroAddress || c === o.weth.toLowerCase()) return REAL_ETH;
  return c === o.usdg.toLowerCase() ? REAL_USDG : null;
}
const SALES_MS = 12_000;

/**
 * A token can write any transfer it likes into its own events. So a sale counts only if the market's own
 * record says that this very token went in, and not some other trade in the same transaction.
 */
async function findSales(
  reads: TokenReads,
  o: TokenOptions,
  token: Address,
  places: Place[],
  recent: TokenTransfer[],
): Promise<Sales | null> {
  const until = Date.now() + SALES_MS;
  const official = new Map(places.map((p) => [p.address.toLowerCase(), p]));
  const me = token.toLowerCase();
  const signed = (data: Hex, i: number) =>
    BigInt.asIntN(256, BigInt(`0x${data.slice(2 + i * 64, 66 + i * 64)}`));
  const pools = new Map<Hex, PoolKey | null>();
  let searched = false;
  const poolOf = async (id: Hex): Promise<PoolKey | null> => {
    const known = pools.get(id);
    if (known !== undefined) return known;
    if (pools.size === POOLS_LOOKED_UP) return null;
    let pool = await reads.poolOf(id, false);
    if (!pool && !searched) {
      searched = true;
      pool = await reads.poolOf(id, true);
    }
    pools.set(id, pool);
    return pool;
  };
  const seen = new Set<Hex>();
  const markets = new Map<Hex, Market>();
  let unknownMarket = false;
  let at: number | null = null;
  for (const t of recent) {
    const place = official.get(t.to.toLowerCase());
    if (!place || seen.has(t.tx)) continue;
    if (seen.size === SALES_LOOKED_AT) break;
    if (Date.now() > until) throw new Error("it takes too long");
    seen.add(t.tx);
    const all = await reads.receiptLogs(t.tx);
    /** The amounts of this token that moved, to recognise its trades in markets that we can't identify. */
    const moved = new Set(
      all
        .filter((l) => l.address.toLowerCase() === me && l.topics[0] === TRANSFER && l.data.length === 66)
        .map((l) => BigInt(l.data)),
    );
    const logs = all.filter(
      (l) => l.address.toLowerCase() === place.address.toLowerCase() && l.data.length >= 2 + 2 * 64,
    );
    for (const l of logs) {
      if (place.quote) {
        const mine = me < place.quote.toLowerCase() ? 0 : 1;
        // Both count what came in as a number above zero.
        if ((l.topics[0] !== V3_SWAP && l.topics[0] !== V2_SWAP) || signed(l.data, mine) <= 0n) continue;
        at ??= await reads.blockTime(t.block);
        break;
      }
      const id = l.topics[1];
      if (l.topics[0] !== V4_SWAP || !id || (at !== null && markets.has(id))) continue;
      const pool = await poolOf(id);
      if (!pool) {
        const size = (i: number) => (signed(l.data, i) < 0n ? -signed(l.data, i) : signed(l.data, i));
        if (moved.has(size(0)) || moved.has(size(1))) unknownMarket = true;
        continue;
      }
      const mine = [pool.currency0, pool.currency1].findIndex((x) => x.toLowerCase() === me);
      // Uniswap v4 counts from the trader's side: what they pay is below zero.
      if (mine < 0) continue;
      if (signed(l.data, mine) < 0n) at ??= await reads.blockTime(t.block);
      // Where it was only bought is worth a try too: that is how a trap looks.
      if (!markets.has(id)) markets.set(id, { pool, depth: depthOf(o, pool, l.data, mine) });
    }
  }
  return at === null
    ? null
    : {
        at,
        pools: [...markets.values()].sort((x, y) => (x.depth < y.depth ? 1 : x.depth > y.depth ? -1 : 0)),
        unknownMarket,
      };
}

/**
 * How much money the market has around its price, from its own record of a trade. Counted in the coin that
 * we know and not in the token, whose amounts mean nothing. Zero: against a coin that we can't judge.
 */
function depthOf(o: TokenOptions, pool: PoolKey, data: Hex, mine: number): bigint {
  const unit = realMoney(o, mine === 0 ? pool.currency1 : pool.currency0);
  const [price, liquidity] = [2, 3].map((i) => BigInt(`0x${data.slice(2 + i * 64, 66 + i * 64) || "0"}`));
  if (!unit || !price || !liquidity) return 0n;
  const money = mine === 0 ? (liquidity * price) >> 96n : (liquidity << 96n) / price;
  return (money * 1_000_000n) / unit;
}

interface MarketTest {
  ownCode: boolean | null;
  trade: TokenReport["trade"];
  /** What another of its markets did: it did not let us sell, or this much was lost. */
  otherBlocks: boolean;
  otherLost: number;
  /** We had the money, and still could not buy it in any of them. */
  refused: boolean;
  /** We got nowhere with one of them. */
  untested: boolean;
  /** The main one holds next to nothing. */
  thin: boolean;
}

/**
 * Code inside a Uniswap v4 market can take a fee or refuse a sale, whatever the token itself does. So we buy
 * and sell through the markets too. The deepest one counts. What the others do is a warning and not more,
 * since anybody can open a bad market for a good token, and a good one to hide a bad one.
 */
async function tryMarkets(
  reads: TokenReads,
  o: TokenOptions,
  token: Address,
  markets: Market[],
  /** Most of it is in a plain v2 or v3 market, so none of these is the main one. */
  aside: boolean,
): Promise<MarketTest> {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const own = (p: PoolKey) => BigInt(p.hooks) !== 0n;
  const pools = markets.map((m) => m.pool);
  const done: (Market & { lost: number | null })[] = [];
  let tried = false;
  let untested = false;
  let trades = 0;
  for (const { pool, depth } of markets) {
    const other = same(pool.currency0, token) ? pool.currency1 : pool.currency0;
    const unit = realMoney(o, other);
    // A few dollars: small enough for a small market.
    const got = unit === null || trades === POOLS_TRIED ? null : await reads.trade(pool, token, unit / 30n);
    if (got) {
      tried = true;
      trades++;
    }
    if (got?.bought) done.push({ pool, depth, lost: got.lost });
    // A plain market against a coin that we don't know is no concern, as long as there is a better one.
    else if (own(pool) || unit !== null) untested = true;
  }
  const main = aside ? undefined : done[0];
  const others = aside ? done : done.slice(1);
  return {
    ownCode: main ? own(main.pool) : pools.length ? pools.some(own) : null,
    trade: main ? { canSell: main.lost !== null, lost: main.lost ?? 10_000 } : null,
    otherBlocks: others.some((x) => x.lost === null),
    otherLost: Math.max(0, ...others.map((x) => x.lost ?? 0)),
    refused: tried && done.length === 0,
    untested: untested || (!aside && pools.length > 0 && done.length === 0),
    thin: main !== undefined && main.depth < 1_000_000n,
  };
}
