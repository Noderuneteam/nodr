import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { getAddress, isAddress, type Hex } from "viem";
import { z } from "zod";
import { findSession, type Db, type SessionInfo } from "@noderune/db";
import type { ApiConfig } from "./config.js";
import { RateLimiter } from "./rate-limit.js";

export type AppEnv = { Variables: { session: SessionInfo } };
export type App = Hono<AppEnv>;
export type AppContext = Context<AppEnv>;
type Middleware = MiddlewareHandler<AppEnv>;

/** What every group of routes needs: limits, sign-in and the owner check. */
export interface RouteKit {
  cookieName: string;
  clientIp(c: Context): string;
  limitIp(name: string, perMinute: number): Middleware;
  limitAccount(name: string, perMinute: number): Middleware;
  readSession(c: Context): Promise<SessionInfo | null>;
  requireSession: Middleware;
  isAdmin(address: string): boolean;
  /** In front of every owner route, on top of the gate that covers all of /admin. */
  adminOnly: readonly [Middleware, Middleware, Middleware];
}

export class BadJsonError extends Error {}

export async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new BadJsonError();
  }
}

export const sha256 = (v: string): string => createHash("sha256").update(v).digest("hex");

/**
 * One visitor, one name: a home connection holds a whole /64 of IPv6 addresses and can switch between
 * them at will, so those count as one. An IPv4 address written as IPv6 is still that IPv4 address.
 */
export function networkOf(ip: string): string {
  const address = ip.split("%")[0]!;
  if (!isIPv6(address)) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  // The URL parser writes every spelling of an address the same way.
  const [head = "", tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const all = [...start, ...Array<string>(8 - start.length - end.length).fill("0"), ...end];
  return `${all.slice(0, 4).join(":")}::/64`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string): boolean => UUID.test(v);

export const addressField = z
  .string()
  .refine((v) => isAddress(v, { strict: false }), "invalid address")
  .transform((v) => getAddress(v));

export const hexField = (bytes: number) =>
  z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`)) as unknown as z.ZodType<Hex>;

export function createRouteKit(
  db: Db,
  config: ApiConfig,
  peerAddress?: (c: Context) => string | undefined,
): RouteKit {
  // __Host- cookies must be Secure, path=/ and host-only: they cannot be set by a sibling subdomain.
  const cookieName = config.APP_ORIGIN.startsWith("https:") ? "__Host-noderune_session" : "noderune_session";

  const clientIp = (c: Context): string => {
    if (config.TRUST_PROXY) {
      // The proxy appends the address it saw; anything to the left is client-supplied.
      const last = c.req.header("x-forwarded-for")?.split(",").pop()?.trim();
      if (last) return networkOf(last);
    }
    return networkOf(peerAddress?.(c) ?? "unknown");
  };

  // Routes that use the same name share one budget, as long as they ask for the same one.
  const limiters = new Map<string, { limiter: RateLimiter; perMinute: number }>();
  const limit = (name: string, perMinute: number, key: (c: AppContext) => string): Middleware => {
    const known = limiters.get(name);
    if (known && known.perMinute !== perMinute) throw new Error(`two different limits named ${name}`);
    const limiter = known?.limiter ?? new RateLimiter(perMinute, 60_000);
    limiters.set(name, { limiter, perMinute });
    return async (c, next) => {
      if (!limiter.take(key(c))) return c.json({ error: "rate_limited" }, 429);
      await next();
    };
  };
  const limitIp: RouteKit["limitIp"] = (name, perMinute) => limit(`ip:${name}`, perMinute, clientIp);
  const limitAccount: RouteKit["limitAccount"] = (name, perMinute) =>
    limit(`account:${name}`, perMinute, (c) => c.get("session").accountId);

  const readSession = async (c: Context): Promise<SessionInfo | null> => {
    const token = getCookie(c, cookieName);
    return token && token.length <= 100 ? findSession(db, sha256(token)) : null;
  };

  const requireSession: Middleware = async (c, next) => {
    const session = await readSession(c);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    // The page says whose account it is showing. Another tab may have signed in as somebody else since.
    const shown = c.req.header("x-account");
    if (shown !== undefined && shown.toLowerCase() !== session.address.toLowerCase())
      return c.json({ error: "other_account" }, 401);
    c.set("session", session);
    await next();
  };

  const admins = new Set(config.ADMIN_ADDRESSES.map((a) => a.toLowerCase()));
  const isAdmin = (address: string) => admins.has(address.toLowerCase());
  const requireAdmin: Middleware = async (c, next) => {
    if (!isAdmin(c.get("session").address)) return c.json({ error: "not_found" }, 404);
    await next();
  };

  return {
    cookieName,
    clientIp,
    limitIp,
    limitAccount,
    readSession,
    requireSession,
    isAdmin,
    adminOnly: [limitIp("admin-ip", 120), requireSession, requireAdmin],
  };
}
