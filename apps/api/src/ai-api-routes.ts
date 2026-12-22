import { randomBytes } from "node:crypto";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  prepareRelay,
  ProviderError,
  readRelayAnswer,
  RELAY_MODELS,
  relayCharge,
  relayHold,
  relayModel,
  relayPrice,
  relayRequest,
  MAX_OUTPUT_TOKENS,
  type ChatProvider,
  type PreparedRelay,
  type RelayModel,
} from "@noderune/ai";
import { formatUsd, usd } from "@noderune/core";
import {
  AiCallRefusedError,
  closeAiCall,
  createApiKey,
  findApiKey,
  InsufficientCreditError,
  listApiKeys,
  MAX_API_KEYS,
  openAiCall,
  revokeApiKey,
  type Db,
} from "@noderune/db";
import { isUuid, readJson, sha256, type App, type RouteKit } from "./http.js";
import { RateLimiter } from "./rate-limit.js";

/** Where programs call. A key is the only way in: these routes never read the sign-in cookie. */
export const AI_API_PATH = "/api/ai/v1";
/** One answer, its check included. Calls still open long after this are given their money back. */
const ANSWER_TIMEOUT_MS = 5 * 60_000;
export const STALE_AI_CALL_SECONDS = 2 * (ANSWER_TIMEOUT_MS / 1000);
/** Answers on their way for everyone together. Each may hold a megabyte of question, and a few copies of it, in memory. */
const MAX_IN_FLIGHT = 20;

const KEY = /^Bearer (ndr_[A-Za-z0-9_-]{43})$/;
const newKey = z.object({
  name: z.string().trim().min(1).max(40),
  dailyLimitUsd: z
    .string()
    .regex(/^\d{1,4}(\.\d{1,2})?$/)
    .transform(usd)
    .refine((v) => v >= 10_000n && v <= 1_000_000_000n, "between 0.01 and 1000"),
  /** Such a key can also rent machines. */
  canRent: z.boolean().default(false),
  /** And its machines can open the kept disks of the account. */
  canUseDisks: z.boolean().default(false),
});

export interface AiApiOptions {
  open: boolean;
  markupBps: number;
  everyoneDailyMicro: bigint;
  log?: ((event: string, data?: Record<string, unknown>) => void) | undefined;
}

/** An error in the shape OpenAI clients understand. `final` tells them not to send the same request again. */
class ApiProblem extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly final = true,
  ) {
    super(message);
  }
  get body() {
    const type = this.status < 500 ? "invalid_request_error" : "api_error";
    return { error: { message: this.message, type, code: this.code, param: null } };
  }
}

const problems = {
  closed: () => new ApiProblem(503, "unavailable", "The AI API is closed right now. Nothing was charged."),
  key: () => new ApiProblem(401, "invalid_api_key", "This key is wrong or was switched off."),
  busy: () =>
    new ApiProblem(
      429,
      "too_many_at_once",
      "Too many answers are on their way. Wait for one to finish.",
      false,
    ),
};

/** Answers cost fractions of a cent, so two decimals would often say $0.00. */
const fine = (micro: bigint) => (Number(micro) / 1e6).toFixed(4);

function problemOf(err: unknown): ApiProblem {
  if (err instanceof ApiProblem) return err;
  if (err instanceof InsufficientCreditError)
    return new ApiProblem(
      402,
      "insufficient_balance",
      `This answer could cost up to $${fine(err.requested)}, and you have $${fine(err.available)}. Add money, or ask for fewer max_tokens.`,
    );
  if (err instanceof AiCallRefusedError) {
    if (err.reason === "revoked") return problems.key();
    if (err.reason === "busy") return problems.busy();
    if (err.reason === "closed") return problems.closed();
    return new ApiProblem(
      429,
      "daily_limit",
      "This key's daily limit does not leave room for this answer. It starts over at midnight UTC.",
    );
  }
  if (err instanceof ProviderError) {
    if (err.status === 400 || err.status === 422)
      return new ApiProblem(400, "refused_by_model", err.detail ?? "The model refused this request.");
    if (err.reason === "timeout")
      return new ApiProblem(504, "timeout", "The answer took longer than 5 minutes. Nothing was charged.");
    if (err.reason === "attestation")
      return new ApiProblem(
        502,
        "not_verified",
        "The enclave check failed, so there is no answer. Nothing was charged.",
      );
    return new ApiProblem(
      502,
      "no_answer",
      "The model gave no usable answer. Nothing was charged.",
      err.status !== 429,
    );
  }
  return new ApiProblem(500, "internal_error", "Something went wrong on our side. Nothing was charged.");
}

const EVENT_STREAM = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" };

/**
 * Keeps a streamed request open until its answer has been checked. The comment lines are part of the
 * format and ignored by clients; without them a proxy may take the silence for a dead connection.
 */
function waitingStream(answer: Promise<string>): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder();
  let timer: ReturnType<typeof setInterval>;
  let left = false;
  return new ReadableStream({
    async start(out) {
      const send = (text: string) => void (left || out.enqueue(bytes.encode(text)));
      send(": checking\n\n");
      timer = setInterval(() => send(": checking\n\n"), 10_000);
      const text = await answer.catch(
        (err) => `data: ${JSON.stringify(problemOf(err).body)}\n\ndata: [DONE]\n\n`,
      );
      clearInterval(timer);
      send(text);
      if (!left) out.close();
    },
    cancel() {
      left = true;
      clearInterval(timer);
    },
  });
}

/**
 * An OpenAI-compatible API for the models in verified enclaves, paid from the balance.
 *
 * The most an answer can cost is set aside first, and what it did cost is charged once its receipt has
 * been checked; no answer, no charge. Nobody gets an unchecked answer, so a streamed one arrives in one
 * go. Prompts and answers are only ever in memory: not in the database, not in a log.
 */
export function registerAiApiRoutes(
  app: App,
  kit: RouteKit,
  db: Db,
  provider: ChatProvider | undefined,
  { open, markupBps, everyoneDailyMicro, log }: AiApiOptions,
): void {
  const relay = open ? provider?.relay?.bind(provider) : undefined;
  const perKey = new RateLimiter(60, 60_000);
  let inFlight = 0;

  const fail = (c: Context, err: unknown) => {
    const p = problemOf(err);
    if (p.status >= 500 && p.code !== "unavailable")
      // A name and a reason. The message of a database or gateway error may quote the request.
      log?.("ai_api.failed", {
        code: p.code,
        error: (err as Error).name,
        ...(err instanceof ProviderError ? { status: err.status ?? null } : {}),
      });
    if (p.final) c.header("x-should-retry", "false");
    return c.json(p.body, p.status);
  };

  app.get("/api/v1/ai/keys", kit.limitIp("ai-keys", 60), kit.requireSession, async (c) => {
    const keys = await listApiKeys(db, c.get("session").accountId);
    return c.json({
      open: relay !== undefined,
      most: MAX_API_KEYS,
      keys: keys.map(({ dailyLimitMicro, usedTodayMicro, ...k }) => ({
        ...k,
        dailyLimitUsd: formatUsd(dailyLimitMicro),
        usedTodayMicro: usedTodayMicro.toString(),
      })),
    });
  });

  app.post(
    "/api/v1/ai/keys",
    kit.limitIp("ai-keys-new", 10),
    kit.requireSession,
    kit.limitAccount("ai-keys-new", 10),
    async (c) => {
      if (!relay) return c.json({ error: "ai_api_closed" }, 503);
      const b = newKey.parse(await readJson(c));
      const key = `ndr_${randomBytes(32).toString("base64url")}`;
      const id = await createApiKey(db, {
        accountId: c.get("session").accountId,
        name: b.name,
        keyHash: sha256(key),
        hint: key.slice(-4),
        dailyLimitMicro: b.dailyLimitUsd,
        canRent: b.canRent,
        canUseDisks: b.canRent && b.canUseDisks,
      });
      // The only time the key itself leaves the server. We keep a hash.
      return id ? c.json({ id, key }, 201) : c.json({ error: "too_many_keys" }, 409);
    },
  );

  app.post("/api/v1/ai/keys/:id/revoke", kit.limitIp("ai-keys", 60), kit.requireSession, async (c) => {
    const id = c.req.param("id");
    const gone = isUuid(id) && (await revokeApiKey(db, c.get("session").accountId, id));
    return gone ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });

  /** Models and prices, in the shape of OpenAI's list. Open to everyone. */
  app.get(`${AI_API_PATH}/models`, kit.limitIp("ai-api-models", 60), (c) => {
    const perToken = (microPerMillion: number) => (microPerMillion / 1e12).toFixed(12).replace(/0+$/, "");
    return c.json({
      object: "list",
      open: relay !== undefined,
      data: RELAY_MODELS.map((m) => {
        const p = relayPrice(m, markupBps);
        return {
          id: m.id,
          object: "model",
          created: 0,
          owned_by: m.id.split("/")[0],
          name: m.name,
          description: m.about,
          context_length: m.contextTokens,
          max_output_length: MAX_OUTPUT_TOKENS,
          pricing: {
            prompt: perToken(p.input),
            completion: perToken(p.output),
            input_cache_read: perToken(p.cached),
          },
        };
      }),
    });
  });

  /** Runs to the end even if the caller hangs up: the model works on, and somebody has to pay for it. */
  async function answer(callId: string, model: RelayModel, req: PreparedRelay): Promise<string> {
    try {
      const raw = await relay!(req.body, {
        model: model.id,
        servedAs: model.servedAs ?? model.id,
        timeoutMs: ANSWER_TIMEOUT_MS,
      });
      const { usage, finish } = readRelayAnswer(raw, req);
      const charged = await closeAiCall(db, callId, {
        chargeMicro: relayCharge(model, markupBps, usage),
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      });
      return finish(Number(charged) / 1e6);
    } catch (err) {
      // If this fails too, releaseStaleAiCalls gives the money back later.
      await closeAiCall(db, callId, null).catch(() => {});
      throw err;
    }
  }

  app.post(`${AI_API_PATH}/chat/completions`, kit.limitIp("ai-api", 300), async (c) => {
    try {
      if (!relay) throw problems.closed();
      const key = KEY.exec(c.req.header("authorization") ?? "")?.[1];
      const found = key ? await findApiKey(db, sha256(key)) : null;
      if (!found) throw problems.key();
      if (!perKey.take(found.keyId))
        throw new ApiProblem(
          429,
          "rate_limited",
          "More than 60 requests in a minute. Slow down a little.",
          false,
        );

      const parsed = relayRequest.safeParse(await readJson(c).catch(() => null));
      if (!parsed.success) {
        const at = parsed.error.issues[0]?.path.join(".");
        throw new ApiProblem(
          400,
          "invalid_request",
          at
            ? `${at} is missing, has the wrong form, or is something we do not support, such as an image.`
            : "The request has to be a JSON object.",
        );
      }
      const model = relayModel(parsed.data.model);
      if (!model)
        throw new ApiProblem(
          404,
          "model_not_found",
          `There is no such model here. GET ${AI_API_PATH}/models has the list.`,
        );
      const req = prepareRelay(parsed.data);

      if (inFlight >= MAX_IN_FLIGHT) throw problems.busy();
      inFlight++;
      let work: Promise<string>;
      try {
        const callId = await openAiCall(db, {
          ...found,
          model: model.id,
          holdMicro: relayHold(model, markupBps, req.inputBytes, req.maxOutputTokens),
          everyoneDailyMicro,
        });
        work = answer(callId, model, req).finally(() => inFlight--);
      } catch (err) {
        inFlight--;
        if (err instanceof AiCallRefusedError && err.reason === "closed") log?.("ai_api.daily_total_reached");
        throw err;
      }
      work.catch(() => {});

      if (!req.stream) return c.body(await work, 200, { "content-type": "application/json" });
      // Most failures come quickly. Waiting a little lets them keep their proper status.
      const early = await Promise.race([work, new Promise<null>((r) => setTimeout(r, 3_000, null))]);
      return c.body(early ?? waitingStream(work), 200, EVENT_STREAM);
    } catch (err) {
      return fail(c, err);
    }
  });
}
