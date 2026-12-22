import { z } from "zod";
import { noteKeyUse, type Db } from "@noderune/db";
import { readJson, type App, type AppContext, type RouteKit } from "./http.js";
import { keyOf } from "./keys.js";
import { answer, ApiRefusal, mcpServer, schema, text, whole, type Tool } from "./mcp.js";
import { RateLimiter } from "./rate-limit.js";
import { checksOf, InvalidCheckError, jsonSafe, type SecurityDeps } from "./security-routes.js";

export const CHECK_API_PATH = "/api/check/v1";
export const CHECK_MCP_PATH = "/api/check/mcp";
/** Requests a minute for one account, whichever of its keys asks. */
export const CHECKS_PER_MINUTE = 60;

const ANSWER =
  "The verdict is ALLOW, WARN or BLOCK, with the reasons in findings. Never go on after BLOCK. " +
  "After WARN, ask your owner first. ALLOW means no rule found a problem, not a promise that it is safe.";
const readOnly = { readOnlyHint: true, idempotentHint: true };
const known = {
  type: "array",
  items: { type: "string" },
  description: "Addresses you already deal with, to spot look-alikes. At most 100.",
};

const TOOLS: Tool[] = [
  {
    name: "check_transaction",
    description: `Check a transaction on Robinhood Chain before it is signed. It is simulated, never sent. ${ANSWER}`,
    inputSchema: schema(
      {
        from: text("The wallet that would sign."),
        to: text("The address it goes to."),
        value: text("ETH to send, in wei, as a decimal string."),
        data: text("The calldata, as 0x hex."),
        authorizationList: {
          type: "array",
          maxItems: 8,
          items: schema(
            {
              chainId: whole("The chain it is for."),
              address: text("The code the wallet would run."),
              nonce: whole("The wallet's number for it."),
            },
            ["chainId", "address", "nonce"],
          ),
          description: "EIP-7702 authorizations, if the transaction has any. Never leave them out.",
        },
        counterparties: known,
      },
      ["from"],
    ),
    annotations: readOnly,
  },
  {
    name: "check_typed_data",
    description: `Check an EIP-712 signature request before it is signed. ${ANSWER}`,
    inputSchema: schema(
      {
        signer: text("The wallet that would sign."),
        typedData: {
          type: "object",
          description: "The whole request: domain, types, primaryType and message.",
        },
        counterparties: known,
      },
      ["signer", "typedData"],
    ),
    annotations: readOnly,
  },
  {
    name: "check_address",
    description: `Check an address on Robinhood Chain before you pay it or deal with it. ${ANSWER}`,
    inputSchema: schema({ address: text("The address."), counterparties: known }, ["address"]),
    annotations: readOnly,
  },
  {
    name: "check_link",
    description: `Check a website against lists of phishing sites before you open it or connect a wallet. ${ANSWER}`,
    inputSchema: schema({ url: text("The link or the name of the site.") }, ["url"]),
    annotations: readOnly,
  },
];

/**
 * The checks of the site, for programs and agents. Free, but only with a key, so that one account can't
 * use up what everyone shares. Nothing about a check is stored, and none reaches the public token list.
 */
export function registerCheckApiRoutes(
  app: App,
  kit: RouteKit,
  db: Db,
  deps: SecurityDeps | undefined,
): void {
  const checks = deps && checksOf(deps, { strict: true });
  const perAccount = new RateLimiter(CHECKS_PER_MINUTE, 60_000);

  const refuse = (status: 400 | 401 | 429 | 503, error: string, message: string, more: object = {}) =>
    new ApiRefusal(status, { error, message, ...more });

  async function caller(c: AppContext): Promise<void> {
    const key = await keyOf(c, db);
    if (!key) throw refuse(401, "missing_key", "Send an API key of noderune.com as a Bearer token.");
    if (!perAccount.take(key.accountId))
      throw refuse(429, "rate_limited", "Too many requests. Wait a minute.");
    await noteKeyUse(db, key.keyId);
  }

  async function run(kind: keyof ReturnType<typeof checksOf>, request: unknown): Promise<object> {
    // No answer is never a yes.
    if (!checks) throw refuse(503, "security_unavailable", "Checks are closed right now. Don't sign yet.");
    try {
      return jsonSafe(await checks[kind](request)) as object;
    } catch (err) {
      if (err instanceof z.ZodError)
        throw refuse(400, "invalid_request", "Something is missing or has the wrong form.", {
          fields: [
            ...new Set(
              err.issues.flatMap((i) =>
                i.code === "unrecognized_keys"
                  ? i.keys.map((k) => [...i.path, k].join("."))
                  : [i.path.join(".")],
              ),
            ),
          ].filter(Boolean),
        });
      if (err instanceof InvalidCheckError)
        throw refuse(
          400,
          err.code,
          err.code === "invalid_domain"
            ? "That is not a link or a site name."
            : "This request can't be read.",
          err.reason ? { reason: err.reason } : {},
        );
      throw err;
    }
  }

  const limit = kit.limitIp("check-api", 120);
  for (const [path, kind] of [
    ["tx", "tx"],
    ["typed-data", "typedData"],
    ["address", "address"],
    ["domain", "domain"],
  ] as const)
    app.post(
      `${CHECK_API_PATH}/${path}`,
      limit,
      answer(200, async (c) => {
        await caller(c);
        return run(kind, await readJson(c));
      }),
    );

  // ---- The same for agents ----

  const KIND = {
    check_transaction: "tx",
    check_typed_data: "typedData",
    check_address: "address",
    check_link: "domain",
  } as const;
  app.post(
    CHECK_MCP_PATH,
    limit,
    mcpServer({
      name: "noderune-check",
      tools: TOOLS,
      who: caller,
      call: (_who, tool, args) => run(KIND[tool as keyof typeof KIND], args),
    }),
  );
  app.on(["GET", "DELETE"], CHECK_MCP_PATH, (c) =>
    c.json({ error: "method_not_allowed" }, 405, { Allow: "POST" }),
  );
}
