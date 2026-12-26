import { z } from "zod";
import type { Address } from "viem";
import type { Db } from "@noderune/db";
import { addressField, readJson, type App, type RouteKit } from "./http.js";
import {
  PermissionsUnavailableError,
  readPermissions,
  type PermissionOptions,
  type PermissionReads,
  type PermissionReport,
} from "./permissions.js";
import {
  checkToken,
  NotATokenError,
  TokenUnavailableError,
  type TokenOptions,
  type TokenReads,
  type TokenReport,
} from "./token-check.js";

/** Why there is no answer. None of these means that all is well. */
export type LookupProblem = "busy" | "permissions_unavailable" | "token_unavailable" | "not_a_token";
export class LookupError extends Error {
  constructor(readonly code: LookupProblem) {
    super(code);
  }
}

export interface Lookups {
  permissions(address: Address): Promise<PermissionReport>;
  token(address: Address): Promise<TokenReport>;
}

export interface LookupDeps {
  permissions?: PermissionReads | undefined;
  token?: TokenReads | undefined;
}

/** At most `max` at once, for everyone together: each of these makes a handful of wide reads. */
function gate<T>(max: number, run: (address: Address) => Promise<T>): (address: Address) => Promise<T> {
  let running = 0;
  return async (address) => {
    if (running >= max) throw new LookupError("busy");
    running++;
    try {
      return await run(address);
    } catch (err) {
      if (err instanceof PermissionsUnavailableError) throw new LookupError("permissions_unavailable");
      if (err instanceof TokenUnavailableError) throw new LookupError("token_unavailable");
      if (err instanceof NotATokenError) throw new LookupError("not_a_token");
      throw err;
    } finally {
      running--;
    }
  };
}

const KEEP_MS = 60_000;

/** One answer per token and minute: when everybody asks about the same new token, the chain is asked once. */
export function kept<T>(
  run: (address: Address) => Promise<T>,
  now: () => number = Date.now,
): (address: Address) => Promise<T> {
  const answers = new Map<string, { at: number; answer: Promise<T> }>();
  return (address) => {
    const key = address.toLowerCase();
    for (const [k, v] of answers) if (now() - v.at >= KEEP_MS) answers.delete(k);
    const known = answers.get(key);
    if (known) return known.answer;
    const answer = run(address);
    answers.set(key, { at: now(), answer });
    // Trouble is never kept: the next one who asks gets a new try.
    answer.catch(() => answers.delete(key));
    return answer;
  };
}

/** The site and the API for programs share these, and so also their limits. */
export function lookupsOf(db: Db, deps: LookupDeps, o: PermissionOptions & TokenOptions): Lookups {
  return {
    permissions: gate(4, async (address) => {
      if (!deps.permissions) throw new LookupError("permissions_unavailable");
      return readPermissions(db, deps.permissions, o, address);
    }),
    token: kept(
      gate(3, async (address) => {
        if (!deps.token) throw new LookupError("token_unavailable");
        return checkToken(db, deps.token, o, address);
      }),
    ),
  };
}

const body = z.strictObject({ address: addressField });

/**
 * Who may take tokens out of a wallet, and whether a token can be sold. Open to everyone, no sign-in.
 * The address arrives in the body, so it is in no access log, and it is neither stored nor logged here.
 */
export function registerLookupRoutes(app: App, kit: RouteKit, lookups: Lookups): void {
  for (const [path, kind] of [
    ["/api/v1/permissions", "permissions"],
    ["/api/v1/token-check", "token"],
  ] as const)
    app.post(path, kit.limitIp(kind === "token" ? "token-check" : kind, 12), async (c) => {
      const { address } = body.parse(await readJson(c));
      try {
        return c.json(await lookups[kind](address));
      } catch (err) {
        if (err instanceof LookupError)
          return c.json({ error: err.code }, err.code === "not_a_token" ? 404 : 503);
        throw err;
      }
    });
}
