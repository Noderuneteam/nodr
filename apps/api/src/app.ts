import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import type { Address, Hex } from "viem";
import { z } from "zod";
import type { ChatProvider } from "@noderune/ai";
import type { SeenPayment, UsdgAuthorization } from "@noderune/chain";
import { loadComputeConfig, type ComputeConfig } from "@noderune/compute";
import { loadPerksConfig, type PerksConfig } from "@noderune/core";
import { takeDaily, type Db } from "@noderune/db";
import { registerAdminRoutes, type OwnWallets } from "./admin-routes.js";
import { AI_API_PATH, registerAiApiRoutes } from "./ai-api-routes.js";
import { registerAiRoutes } from "./ai-routes.js";
import { registerAuthRoutes } from "./auth-routes.js";
import { AGENT_PAYMENT_PATH, registerAgentWalletRoutes, type GuardDeps } from "./agent-wallet-routes.js";
import { registerComputeRoutes } from "./compute-routes.js";
import { registerGpuApiRoutes } from "./gpu-api-routes.js";
import type { ApiConfig } from "./config.js";
import { BadJsonError, createRouteKit, type App, type AppEnv, type RouteKit } from "./http.js";
import { registerImmunityRoutes } from "./immunity-routes.js";
import { registerPaymentRoutes } from "./payment-routes.js";
import { lookupsOf, registerLookupRoutes } from "./lookups.js";
import type { PermissionReads } from "./permissions.js";
import type { TokenReads } from "./token-check.js";
import { registerPrivacyRoutes, type PrivacyDeps } from "./privacy-routes.js";
import { RateLimiter } from "./rate-limit.js";
import { registerCheckApiRoutes } from "./check-api-routes.js";
import { registerSecurityRoutes, type SecurityDeps } from "./security-routes.js";
import { perksFor, registerTokenRoutes } from "./token-routes.js";
import { registerWithdrawalRoutes } from "./withdrawal-routes.js";

export interface ApiDeps {
  db: Db;
  config: ApiConfig;
  chainId: number;
  /** Verify a SIWE signature. Production uses the RPC so smart-contract wallets work. */
  verifySiwe(address: Address, message: string, signature: Hex): Promise<boolean>;
  /** Dry-run a USDG authorization. Revert reason, or null if it would succeed. */
  simulateAuthorization(a: UsdgAuthorization): Promise<string | null>;
  /** Payments by `payer` that are on-chain but not yet final, for "payment seen, confirming". */
  findUnconfirmedPayments?(
    payer: Address,
  ): Promise<{ payments: SeenPayment[]; safeBlock: bigint; headBlock: bigint }>;
  /** Balances of our own contract and wallets, for the owner's page. */
  ownWallets?(): Promise<OwnWallets>;
  /** What was paid into the contract after a block, by anyone. */
  incoming?(after: bigint): Promise<{ wei: bigint; usdgMicro: bigint }>;
  /** Client address of the TCP peer, if the runtime knows it. */
  peerAddress?(c: Context): string | undefined;
  /** "Check before you sign" engine. Without it the check routes answer 503. */
  security?: SecurityDeps;
  /** Signs the payments of agent wallets. Without it those requests answer 503. */
  guard?: GuardDeps;
  /** Security AI model. Without it AI routes return the rule-engine result with `ai: null`. */
  ai?: ChatProvider;
  /** Stealth lookups and footprint reads. Without it those routes answer 503 (the announcement feed still works). */
  privacy?: PrivacyDeps;
  /** Reads who may take a wallet's tokens. Without it that route answers 503. */
  permissions?: PermissionReads;
  tokenCheck?: TokenReads;
  /** GPU rental settings. Without it compute is off (offers list is empty, orders answer 503). */
  compute?: ComputeConfig;
  /** Token perks and daily limits. Without it: no token, default limits. */
  perks?: PerksConfig;
  now?(): Date;
  log?(event: string, data?: Record<string, unknown>): void;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** Set by the browser itself: a web page cannot send one of these. */
const EXTENSION_ORIGIN = /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/;

/** What applies to every answer, whichever route gives it. */
function guardAll(app: App, { config, log }: ApiDeps): void {
  app.use("*", secureHeaders({ crossOriginResourcePolicy: "same-origin" }));
  app.use(
    "/api/*",
    cors({
      origin: config.APP_ORIGIN,
      credentials: true,
      allowMethods: ["GET", "POST", "DELETE"],
      maxAge: 600,
    }),
  );

  const upTo = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => c.json({ error: "payload_too_large" }, 413) });
  const small = upTo(16 * 1024);
  // Typed data, calldata and pasted text to check can be large; everything else stays small.
  const large = upTo(128 * 1024);
  // An agent sends its whole conversation with every step.
  const conversation = upTo(1024 * 1024);
  app.use("/api/*", (c, next) => {
    if (c.req.path.startsWith(`${AI_API_PATH}/`)) return conversation(c, next);
    return (/^\/api\/(v1\/(check|ai)|check)\//.test(c.req.path) ? large : small)(c, next);
  });

  // Cookie sign-in needs CSRF protection: requests that change something must come from our own pages.
  // The AI, GPU and check APIs are for programs: they take a key, never the cookie, so there is nothing to protect.
  app.use("/api/*", async (c, next) => {
    if ([`${AI_API_PATH}/`, "/api/gpu/", "/api/check/"].some((p) => c.req.path.startsWith(p))) return next();
    // Also for programs. It reads no cookie, and its answer is of use to one agent only.
    if (c.req.path === AGENT_PAYMENT_PATH) return next();
    const from = c.req.header("origin") ?? "";
    // A check reads no cookie and changes nothing, so the browser extension may ask for one too.
    if (c.req.path.startsWith("/api/v1/check/") && EXTENSION_ORIGIN.test(from)) return next();
    if (!SAFE_METHODS.has(c.req.method) && from !== config.APP_ORIGIN)
      return c.json({ error: "forbidden_origin" }, 403);
    await next();
  });
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
  });

  app.onError((err, c) => {
    if (err instanceof z.ZodError || err instanceof BadJsonError)
      return c.json({ error: "invalid_request" }, 400);
    log?.("api.error", { path: c.req.path, error: err.name });
    return c.json({ error: "internal_error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
}

/**
 * The one gate in front of everything under /admin. It comes before every route, so a route that
 * forgets its own check is still closed. Anyone else gets the answer of a path that doesn't exist.
 */
function guardAdmin(app: App, kit: RouteKit, { config, log }: ApiDeps): void {
  const limiter = new RateLimiter(120, 60_000);
  app.use("/api/v1/admin/*", async (c, next) => {
    const { path, method } = c.req;
    // Not "too many requests": a path that doesn't exist never says that.
    if (!limiter.take(kit.clientIp(c))) return c.json({ error: "not_found" }, 404);
    const session = await kit.readSession(c);
    if (!session || !kit.isAdmin(session.address)) {
      if (session) log?.("admin.refused", { address: session.address, path });
      return c.json({ error: "not_found" }, 404);
    }
    // The page itself may load, so that it can ask for a new signature. Nothing else answers until then.
    if (path !== "/api/v1/admin/gate" && session.ageSeconds > config.ADMIN_SESSION_HOURS * 3600)
      return c.json({ error: "sign_in_again" }, 401);
    await next();
    if (method !== "GET")
      log?.("admin.action", { address: session.address, method, path, status: c.res.status });
  });
}

export function createApp(deps: ApiDeps): App {
  const { db, config, chainId } = deps;
  const now = () => deps.now?.() ?? new Date();
  const perks = deps.perks ?? loadPerksConfig({});
  const app: App = new Hono<AppEnv>();
  const kit = createRouteKit(db, config, deps.peerAddress);

  guardAll(app, deps);
  guardAdmin(app, kit, deps);

  // Liveness only: no database work, so it cannot be used to exhaust the pool.
  app.get("/api/health", (c) => c.json({ ok: true }));
  registerAuthRoutes(app, kit, db, { config, chainId, verifySiwe: deps.verifySiwe, now });
  registerPaymentRoutes(app, kit, db, {
    config,
    chainId,
    simulateAuthorization: deps.simulateAuthorization,
    ...(deps.findUnconfirmedPayments ? { findUnconfirmedPayments: deps.findUnconfirmedPayments } : {}),
    now,
  });
  registerWithdrawalRoutes(app, kit, db, {
    open: config.PAYMENTS === "on",
    chainId,
    minMicro: config.withdrawMinMicro,
    autoMicro: config.withdrawAutoMicro,
  });
  registerSecurityRoutes(app, kit, db, deps.security);
  const lookups = lookupsOf(
    db,
    { permissions: deps.permissions, token: deps.tokenCheck },
    {
      chainId,
      weth: config.WETH_ADDRESS,
      usdg: config.USDG_ADDRESS,
      known: [
        { address: config.USDG_ADDRESS, symbol: "USDG" },
        { address: config.WETH_ADDRESS, symbol: "WETH" },
        ...(perks.token ? [{ address: perks.token.address, symbol: "NODR" }] : []),
      ],
    },
  );
  registerLookupRoutes(app, kit, lookups);
  registerCheckApiRoutes(app, kit, db, deps.security, lookups);
  registerAgentWalletRoutes(app, kit, deps.security, deps.guard, { chainId, now });
  registerAiRoutes(app, kit, deps.security, deps.ai, async (accountId) =>
    takeDaily(db, accountId, "ai", (await perksFor(db, perks, accountId)).aiPerDay),
  );
  registerAiApiRoutes(app, kit, db, deps.ai, {
    open: config.AI_API === "on",
    markupBps: config.AI_API_MARKUP_BPS,
    everyoneDailyMicro: config.aiApiDailyMicro,
    log: deps.log,
  });
  registerImmunityRoutes(app, kit, db, { chainId });
  registerTokenRoutes(app, kit, db, perks);
  registerPrivacyRoutes(app, kit, db, deps.privacy, {
    chainId,
    tokens: [config.USDG_ADDRESS, config.WETH_ADDRESS],
  });
  const desk = registerComputeRoutes(
    app,
    kit,
    db,
    {
      ...(deps.compute ?? loadComputeConfig({})),
      discountBps: async (accountId) => (await perksFor(db, perks, accountId)).discountGpuBps,
    },
    now,
  );
  registerGpuApiRoutes(app, kit, db, desk);
  const { ai } = deps;
  registerAdminRoutes(app, db, {
    chainId,
    ...(ai?.attestation ? { aiVerified: async () => (await ai.attestation!()) !== null } : {}),
    ...(deps.ownWallets ? { ownWallets: deps.ownWallets } : {}),
    ...(deps.incoming ? { incoming: deps.incoming } : {}),
  });
  return app;
}
