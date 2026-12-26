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
  /** The two coins of a Uniswap v4 market, and the code it runs. Null: we could not find out. */
  poolOf(id: Hex): Promise<PoolKey | null>;
}
export interface PoolKey {
  currency0: Address;
  currency1: Address;
  hooks: Address;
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
  /** `ownCode`: the market runs code of its own, which we do not test. Null: unknown. */
  market: { name: string; address: Address; ownCode: boolean | null } | null;
  /** The sale we simulated. Null: it could not be tried. Shares are in hundredths of a percent. */
  sale: {
    canSell: boolean;
    lostOnBuy: number;
    lostOnSale: number;
    holdersTried: number;
    holdersCanSell: number;
  } | null;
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
const lost = (sent: bigint, arrived: bigint) =>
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
        findSale(
          reads,
          token,
          stock.filter((p) => p.held > 0n),
          recent ?? [],
        ).catch(() => undefined),
      ])
    : [null, null];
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
    const costly = (bps: number): Severity => (bps >= 5_000 ? "block" : bps >= 1_000 ? "warn" : "info");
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
          ownCode: market.quote ? false : (lastSold?.ownCode ?? null),
        }
      : null,
    sale,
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
    at(
      PERMIT2,
      encodeFunctionData({ abi: erc20Abi, functionName: "transferFrom", args: [me, market.address, part] }),
    ),
    stock,
    ...holders.flatMap((h) => [at(h.address, transfer(market.address, h.part)), stock]),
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
  const throughApp = arrived(2, 5);
  const worst = plain < throughApp ? plain : throughApp;
  // Someone who gets next to nothing for it is as stuck as someone who can't sell at all.
  const holderLoss = holders.map((h, i) => lost(h.part, arrived(5 + i * 2, 7 + i * 2)));
  const free = holderLoss.filter((l) => l < 5_000);
  const lostOnBuy = lost(bought, got);
  return {
    // With less than half left there was not enough to try both ways of selling.
    canSell: worst > 0n || (lostOnBuy > 5_000 && plain > 0n),
    lostOnBuy,
    lostOnSale: Math.max(worst > 0n ? lost(part, worst) : 0, ...free),
    holdersTried: holders.length,
    holdersCanSell: free.length,
  };
}

interface Place {
  address: Address;
  /** The other coin of a v2 or v3 market. Null: Uniswap v4, where all markets share one address. */
  quote: Address | null;
}

/**
 * A token can write any transfer it likes into its own events. So a sale counts only if the market's own
 * record says that this very token went in, and not some other trade in the same transaction.
 */
async function findSale(
  reads: TokenReads,
  token: Address,
  places: Place[],
  recent: TokenTransfer[],
): Promise<{ at: number; ownCode: boolean | null } | null> {
  const official = new Map(places.map((p) => [p.address.toLowerCase(), p]));
  const me = token.toLowerCase();
  const signed = (data: Hex, i: number) =>
    BigInt.asIntN(256, BigInt(`0x${data.slice(2 + i * 64, 66 + i * 64)}`));
  const seen = new Set<Hex>();
  for (const t of recent) {
    const place = official.get(t.to.toLowerCase());
    if (!place || seen.has(t.tx)) continue;
    if (seen.size === 4) break;
    seen.add(t.tx);
    const logs = (await reads.receiptLogs(t.tx)).filter(
      (l) => l.address.toLowerCase() === place.address.toLowerCase() && l.data.length >= 2 + 2 * 64,
    );
    for (const l of logs) {
      if (place.quote) {
        const mine = me < place.quote.toLowerCase() ? 0 : 1;
        // Both count what came in as a number above zero.
        if ((l.topics[0] === V3_SWAP || l.topics[0] === V2_SWAP) && signed(l.data, mine) > 0n)
          return { at: await reads.blockTime(t.block), ownCode: false };
        continue;
      }
      if (l.topics[0] !== V4_SWAP || !l.topics[1]) continue;
      const pool = await reads.poolOf(l.topics[1]);
      if (!pool) continue;
      const mine = [pool.currency0, pool.currency1].findIndex((x) => x.toLowerCase() === me);
      // Uniswap v4 counts from the trader's side: what they pay is below zero.
      if (mine >= 0 && signed(l.data, mine) < 0n)
        return { at: await reads.blockTime(t.block), ownCode: BigInt(pool.hooks) !== 0n };
    }
  }
  return null;
}
