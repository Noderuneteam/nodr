import { randomBytes } from "node:crypto";
import { deleteCookie, setCookie } from "hono/cookie";
import { getAddress, verifyMessage, type Address, type Hex } from "viem";
import { generateSiweNonce, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { z } from "zod";
import { formatUsd } from "@noderune/core";
import {
  consumeNonce,
  createNonce,
  createSession,
  ensureAccount,
  getBalance,
  isNonceUsable,
  pruneAiCalls,
  pruneAuth,
  pruneCheckedTokens,
  revokeSession,
  type Db,
} from "@noderune/db";
import type { ApiConfig } from "./config.js";
import { readJson, sha256, type App, type RouteKit } from "./http.js";

const NONCE_TTL_SECONDS = 10 * 60;
const MESSAGE_MAX_AGE_MS = 10 * 60_000;
const MESSAGE_MAX_SKEW_MS = 60_000;

const verifyBody = z.object({
  message: z.string().min(1).max(2_000),
  // Whole bytes only; 65 bytes for a plain key, more for ERC-1271 / ERC-6492 wallets.
  signature: z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,2048}$/) as unknown as z.ZodType<Hex>,
});

export interface AuthDeps {
  config: ApiConfig;
  chainId: number;
  verifySiwe(address: Address, message: string, signature: Hex): Promise<boolean>;
  now(): Date;
}

type Expected = { host: string; origin: string; chainId: number; now: Date };

/** The address and nonce a sign-in message claims, or why it is refused. Nothing is proven yet. */
function readMessage(message: string, want: Expected): { signer: Address; nonce: string } | string {
  let fields: ReturnType<typeof parseSiweMessage>;
  let origin: string;
  try {
    fields = parseSiweMessage(message);
  } catch {
    return "malformed_message";
  }
  const { address, nonce, uri, issuedAt } = fields;
  if (!address || !nonce || !uri || !issuedAt) return "missing_fields";
  if (fields.domain !== want.host) return "wrong_domain";
  try {
    origin = new URL(uri).origin;
  } catch {
    return "wrong_uri";
  }
  if (origin !== want.origin) return "wrong_uri";
  if (fields.chainId !== want.chainId) return "wrong_chain";
  if (fields.version !== "1") return "wrong_version";

  const age = want.now.getTime() - issuedAt.getTime();
  if (age > MESSAGE_MAX_AGE_MS || age < -MESSAGE_MAX_SKEW_MS) return "stale_message";
  if (!validateSiweMessage({ message: fields, domain: want.host, nonce, time: want.now }))
    return "expired_message";
  return { signer: getAddress(address), nonce };
}

/** Sign-In with Ethereum, and who is signed in. */
export function registerAuthRoutes(app: App, kit: RouteKit, db: Db, deps: AuthDeps): void {
  const { config } = deps;
  const { host, protocol } = new URL(config.APP_ORIGIN);
  const ttlSeconds = config.SESSION_TTL_HOURS * 3600;
  const cookie = { httpOnly: true, secure: protocol === "https:", sameSite: "Strict", path: "/" } as const;

  /**
   * An owner is let in by their own key only, worked out here. A smart-wallet check asks the RPC, and
   * whoever answers for the RPC could then sign in as an owner.
   */
  const isSignedBy = async (signer: Address, message: string, signature: Hex): Promise<boolean> => {
    if (!kit.isAdmin(signer)) return deps.verifySiwe(signer, message, signature);
    if (signature.length !== 132) return false;
    return verifyMessage({ address: signer, message, signature }).catch(() => false);
  };

  app.get("/api/v1/auth/nonce", kit.limitIp("nonce", 30), async (c) => {
    const nonce = generateSiweNonce();
    await createNonce(db, nonce, NONCE_TTL_SECONDS);
    if (Math.random() < 0.01) {
      await pruneAuth(db);
      await pruneAiCalls(db);
      await pruneCheckedTokens(db);
    }
    return c.json({ nonce, domain: host, uri: config.APP_ORIGIN, chainId: deps.chainId });
  });

  app.post("/api/v1/auth/verify", kit.limitIp("verify", 10), async (c) => {
    const body = verifyBody.parse(await readJson(c));
    const reject = (reason: string) => c.json({ error: "invalid_signin", reason }, 401);

    const claim = readMessage(body.message, {
      host,
      origin: config.APP_ORIGIN,
      chainId: deps.chainId,
      now: deps.now(),
    });
    if (typeof claim === "string") return reject(claim);
    const { signer, nonce } = claim;
    if (!(await isNonceUsable(db, nonce))) return reject("unknown_nonce");

    let valid: boolean;
    try {
      valid = await isSignedBy(signer, body.message, body.signature);
    } catch {
      return c.json({ error: "chain_unavailable" }, 503);
    }
    // Used up either way: one nonce buys one signature check. Atomic, so a replay loses here.
    const fresh = await consumeNonce(db, nonce);
    if (!valid) return reject("bad_signature");
    if (!fresh) return reject("unknown_nonce");

    const token = randomBytes(32).toString("base64url");
    await createSession(db, {
      accountId: await ensureAccount(db, signer),
      tokenHash: sha256(token),
      ttlSeconds,
      userAgent: c.req.header("user-agent") ?? null,
    });
    setCookie(c, kit.cookieName, token, { ...cookie, maxAge: ttlSeconds });
    return c.json({ address: signer });
  });

  app.post("/api/v1/auth/logout", kit.limitIp("logout", 20), kit.requireSession, async (c) => {
    await revokeSession(db, c.get("session").sessionId);
    deleteCookie(c, kit.cookieName, cookie);
    return c.json({ ok: true });
  });

  app.get(
    "/api/v1/me",
    kit.limitIp("read-ip", 300),
    kit.requireSession,
    kit.limitAccount("read", 120),
    async (c) => {
      const { accountId, address } = c.get("session");
      const balance = await getBalance(db, accountId);
      return c.json({
        address: getAddress(address),
        balanceMicro: balance.toString(),
        balanceUsd: formatUsd(balance),
        ...(kit.isAdmin(address) ? { admin: true } : {}),
      });
    },
  );
}
