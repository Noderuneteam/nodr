import {
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hexToString,
  multicall3Abi,
  type Address,
  type Hex,
} from "viem";
import { MAINNET } from "@noderune/chain";
import { listedAddresses, permissionCoverage, permissionTokens, spendersOf, type Db } from "@noderune/db";
import { classifyCode, isUnlimited, PERMIT2 } from "@noderune/security";

/** What this needs from the chain. */
export interface PermissionReads {
  /** eth_call on the newest block. Throws when the call fails as a whole. */
  call(to: Address, data: Hex): Promise<Hex>;
  getCode(address: Address): Promise<Hex | undefined>;
  /** When a block was made, in seconds. */
  blockTime(block: bigint): Promise<number>;
}

export interface PermissionOptions {
  chainId: number;
  /** Tokens whose name we vouch for. Always checked, held or not. */
  known: { address: Address; symbol: string }[];
}

export type SpenderKind = "contract" | "wallet" | "delegated";

export interface Permission {
  token: Address;
  /** What the token calls itself, if that is plain text. */
  symbol: string | null;
  decimals: number | null;
  /** It uses the name of a token we know, at another address. */
  imitates: boolean;
  balance: string;
  /** Null: no limit. */
  allowance: string | null;
  /** What could be taken right now: the smaller of the two. */
  atRisk: string;
  spender: Address;
  /** "delegated": someone's wallet that runs an app's code (EIP-7702). */
  spenderKind: SpenderKind;
  spenderName: string | null;
  /** How many permissions for it we have seen on this chain. */
  spenderSeen: number;
  /** Why the threat list has it. */
  listed: string | null;
  level: "danger" | "open" | "limited";
}

export interface PermissionReport {
  address: Address;
  permissions: Permission[];
  /** Tokens looked at, and tokens among them this wallet holds. */
  tokensRead: number;
  /** Tokens with the fewest permissions, not looked at because there are too many of them. */
  tokensLeftOut: number;
  tokensHeld: number;
  /** Tokens that gave no usable answer, so nothing is known about them. */
  tokensUnread: number;
  /** Permissions given before this are missing. Null: everything since the chain began is in. */
  since: number | null;
  /** False when something could not be read, so the list may be too short. */
  complete: boolean;
}

/** The chain did not answer. Never the same as "no permissions". */
export class PermissionsUnavailableError extends Error {}

export const MAX_TOKENS = 10_000;
/** Wallets are flooded with worthless tokens nobody asked for, so holding hundreds is normal. */
const MAX_HELD = 3_000;
/** The main tokens have room of their own, so no flood of other tokens can push their permissions out. */
const KNOWN_PAIRS = 20_000;
const OTHER_PAIRS = 20_000;
const PAIRS_PER_TOKEN = 1_000;
const BATCH = 1_000;
const MAX_CALLS = 120;
const PLAIN_SYMBOL = /^[A-Za-z0-9$_.+-]{1,16}$/;
const BROKE = /gas|revert|execution|response size|too large/i;
/**
 * The batch itself broke, which one token in it can cause. Anything else is the RPC's own trouble. Only the
 * node's own words count: the full message repeats our request, which has the word "gas" in it.
 */
export function brokeIt(err: unknown): boolean {
  const e = err as { details?: string; shortMessage?: string; message?: string };
  return BROKE.test(e.details || e.shortMessage || e.message || "");
}

interface Call {
  to: Address;
  data: Hex;
}

/**
 * Tokens that broke a batch by themselves, and when. Left out for an hour, so that not everybody has
 * to find them again; then they get another try, in case it was the RPC's bad moment.
 */
const breakers = new Map<string, number>();
const BREAKER_MS = 60 * 60_000;
const isBreaker = (token: string) => {
  const at = breakers.get(token);
  if (at === undefined) return false;
  if (Date.now() - at < BREAKER_MS) return true;
  breakers.delete(token);
  return false;
};

/**
 * Many reads in one request. A hostile token can use up all the gas and break the whole batch, so a
 * broken batch is read in halves until that one token is alone. It then counts as unreadable.
 */
function batcher(reads: PermissionReads) {
  let calls = 0;
  let skipped = false;
  const run = async (list: Call[], again = false): Promise<(Hex | null)[]> => {
    if (list.length === 0) return [];
    if (list.length === 1 && isBreaker(list[0]!.to.toLowerCase())) return [null];
    if (++calls > MAX_CALLS) {
      skipped = true;
      return list.map(() => null);
    }
    try {
      const data = await reads.call(
        MAINNET.multicall3,
        encodeFunctionData({
          abi: multicall3Abi,
          functionName: "aggregate3",
          args: [list.map((c) => ({ target: c.to, allowFailure: true, callData: c.data }))],
        }),
      );
      const out = decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data });
      return out.map((r) => (r.success ? r.returnData : null));
    } catch (err) {
      if (!brokeIt(err)) throw new PermissionsUnavailableError("the chain did not answer");
      if (list.length === 1) {
        if (!again) return run(list, true);
        if (breakers.size > 5_000) breakers.clear();
        breakers.set(list[0]!.to.toLowerCase(), Date.now());
        return [null];
      }
      const half = Math.ceil(list.length / 2);
      return [...(await run(list.slice(0, half))), ...(await run(list.slice(half)))];
    }
  };
  return {
    /** The budget ran out, so some tokens were never asked. Not the same as a token that can't answer. */
    skipped: () => skipped,
    async all(list: Call[]): Promise<(Hex | null)[]> {
      const parts: Call[][] = [];
      for (let i = 0; i < list.length; i += BATCH) parts.push(list.slice(i, i + BATCH));
      const out: (Hex | null)[][] = [];
      // Two at a time: quick for the visitor, and still light on the RPC.
      for (let i = 0; i < parts.length; i += 2)
        out.push(...(await Promise.all(parts.slice(i, i + 2).map((p) => run(p)))));
      return out.flat();
    },
  };
}

const uint = (data: Hex | null | undefined): bigint | null =>
  data && data.length >= 66 ? BigInt(data.slice(0, 66)) : null;

export function symbolOf(data: Hex | null | undefined): string | null {
  if (!data || data.length < 66) return null;
  let text: string;
  try {
    text =
      data.length === 66
        ? hexToString(data, { size: 32 })
        : (decodeAbiParameters([{ type: "string" }], data)[0] as string);
  } catch {
    return null;
  }
  return PLAIN_SYMBOL.test(text) ? text : null;
}

/** Who may take tokens out of `who`, as the chain says right now. Nothing about `who` is kept. */
export async function readPermissions(
  db: Db,
  reads: PermissionReads,
  o: PermissionOptions,
  who: Address,
): Promise<PermissionReport> {
  const known = new Map(o.known.map((k) => [k.address.toLowerCase(), k.symbol]));
  const [common, covered] = await Promise.all([
    permissionTokens(db, MAX_TOKENS),
    permissionCoverage(db, o.chainId),
  ]);
  if (!covered) throw new PermissionsUnavailableError("the index is empty");
  const wanted = [...new Set([...known.keys(), ...common.tokens])];
  const tokens = wanted.filter((t) => known.has(t) || !isBreaker(t));
  // Reads of the main tokens never share a request, or the budget, with tokens anyone can make:
  // those can break requests on purpose until the budget is gone.
  const mainBatch = batcher(reads);
  const batch = batcher(reads);
  const split = async (list: Call[]): Promise<(Hex | null)[]> => {
    const own = (c: Call) => known.has(c.to.toLowerCase());
    const first = await mainBatch.all(list.filter(own));
    const rest = await batch.all(list.filter((c) => !own(c)));
    let i = 0;
    let j = 0;
    return list.map((c) => (own(c) ? first[i++]! : rest[j++]!));
  };

  const balances = (
    await split(
      tokens.map((t) => ({
        to: t as Address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] }),
      })),
    )
  ).map(uint);
  // The tokens that hold most of the money must have answered. Without them "nothing found" would be a guess.
  if (tokens.some((t, i) => known.has(t) && balances[i] === null))
    throw new PermissionsUnavailableError("a main token could not be read");
  const heldAll = tokens.filter((_, i) => (balances[i] ?? 0n) > 0n);
  const balanceOf = new Map(tokens.map((t, i) => [t, balances[i] ?? 0n]));
  const looked = [...new Set([...known.keys(), ...heldAll])].slice(0, MAX_HELD);

  const [main, others] = await Promise.all([
    spendersOf(db, [...known.keys()], KNOWN_PAIRS),
    spendersOf(
      db,
      looked.filter((t) => !known.has(t)),
      OTHER_PAIRS,
      PAIRS_PER_TOKEN,
    ),
  ]);
  const pairs = [...main.pairs, ...others.pairs];
  const allowances = (
    await split(
      pairs.map((p) => ({
        to: p.token as Address,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "allowance",
          args: [who, p.spender as Address],
        }),
      })),
    )
  ).map(uint);
  const open = pairs
    .map((p, i) => ({ ...p, allowance: allowances[i] ?? 0n }))
    .filter((p) => p.allowance > 0n && p.spender !== who.toLowerCase());

  const inUse = [...new Set(open.map((p) => p.token))];
  const spenders = [...new Set(open.map((p) => p.spender))];
  const [names, listed, kinds] = await Promise.all([
    batcher(reads).all(
      inUse.flatMap((t) => [
        { to: t as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: "symbol" }) },
        { to: t as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: "decimals" }) },
      ]),
    ),
    listedInParts(db, spenders),
    kindsOf(reads, spenders),
  ]);

  const permissions = open.map((p): Permission => {
    const i = inUse.indexOf(p.token);
    const symbol = known.get(p.token) ?? symbolOf(names[i * 2]);
    const decimals = uint(names[i * 2 + 1]);
    const balance = balanceOf.get(p.token) ?? 0n;
    const kind = kinds.get(p.spender)!;
    const reason = listed.get(p.spender) ?? null;
    const unlimited = isUnlimited(p.allowance);
    return {
      token: getAddress(p.token),
      symbol,
      decimals: decimals !== null && decimals <= 36n ? Number(decimals) : null,
      imitates:
        !known.has(p.token) &&
        symbol !== null &&
        [...known.values(), "ETH"].some((s) => s.toLowerCase() === symbol.toLowerCase()),
      balance: balance.toString(),
      allowance: unlimited ? null : p.allowance.toString(),
      atRisk: (p.allowance < balance ? p.allowance : balance).toString(),
      spender: getAddress(p.spender),
      spenderKind: kind,
      spenderName: p.spender === PERMIT2.toLowerCase() ? "Permit2" : null,
      spenderSeen: p.seen,
      listed: reason,
      level: reason !== null || kind === "wallet" ? "danger" : unlimited ? "open" : "limited",
    };
  });
  const order = { danger: 0, open: 1, limited: 2 };
  const weight = (p: Permission) =>
    order[p.level] * 4 + (p.atRisk === "0" ? 2 : 0) + (known.has(p.token.toLowerCase()) ? 0 : 1);
  permissions.sort((a, b) => weight(a) - weight(b));

  return {
    address: who,
    permissions,
    tokensRead: tokens.length,
    tokensLeftOut: common.total - common.tokens.length,
    tokensHeld: heldAll.length,
    tokensUnread: wanted.length - tokens.length + balances.filter((b) => b === null).length,
    since: covered.fromBlock === 0n ? null : await reads.blockTime(covered.fromBlock).catch(unavailable),
    complete:
      // An allowance without an answer is unknown, not zero.
      allowances.every((a) => a !== null) &&
      !mainBatch.skipped() &&
      !batch.skipped() &&
      looked.length >= heldAll.length &&
      !main.cut &&
      !others.cut,
  };
}

const unavailable = (): never => {
  throw new PermissionsUnavailableError("the chain did not answer");
};

/** The threat list answers for a limited number of addresses at a time. */
async function listedInParts(db: Db, addresses: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < addresses.length; i += 50)
    for (const [a, reason] of await listedAddresses(db, addresses.slice(i, i + 50))) out.set(a, reason);
  return out;
}

/** A permission held by a plain wallet is almost never an app's doing. */
async function kindsOf(reads: PermissionReads, addresses: string[]): Promise<Map<string, SpenderKind>> {
  const out = new Map<string, SpenderKind>();
  for (let i = 0; i < addresses.length; i += 5)
    await Promise.all(
      addresses.slice(i, i + 5).map(async (a) => {
        const info = classifyCode(a as Address, await reads.getCode(a as Address).catch(unavailable));
        out.set(a, info.kind === "eoa" ? "wallet" : info.kind);
      }),
    );
  return out;
}
