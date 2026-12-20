import { z } from "zod";
import { findApiKey, type Db } from "@noderune/db";
import type { Refusal, RentalDesk, Renter } from "./compute-routes.js";
import { readJson, sha256, type App, type AppContext, type RouteKit } from "./http.js";
import { RateLimiter } from "./rate-limit.js";

/** For programs: every call carries an API key that may rent, and no cookie is ever read. */
export const GPU_API_PATH = "/api/gpu/v1";
/** The same for agents, over the Model Context Protocol. */
export const GPU_MCP_PATH = "/api/gpu/mcp";

const KEY = /^Bearer (ndr_[A-Za-z0-9_-]{43})$/;
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];

/** What to do about a refusal, in words an agent can act on. */
const WHY: Record<string, string> = {
  missing_key: "Send an API key of noderune.com as a Bearer token.",
  key_may_not_rent: "This key may not rent machines. Its owner can make one that may, at noderune.com/app.",
  key_limit: "This is more than the key may still spend today. Rent for less time, or a cheaper machine.",
  insufficient_credit:
    "The balance is too low for the whole length. Rent for less time, or ask the owner to top up.",
  compute_unavailable: "Renting is closed right now.",
  compute_restricted: "Renting is closed right now.",
  unknown_machine: "There is no such machine. Ask for the list first.",
  unknown_program: "There is no such program. Ask for the list first.",
  program_does_not_fit_machine: "This program needs the other kind of machine: gpu or cpu.",
  machine_too_small: "This program needs a GPU with more memory. The list says how much.",
  no_capacity: "This machine is sold out right now. Take another one.",
  capacity_limit: "All machines we can pay for at once are in use. Try a shorter time, or later.",
  open_job_exists: "This account already has a machine running. Only one at a time.",
  invalid_ssh_key: "That is not a public SSH key.",
  invalid_request: "Something is missing or has the wrong form.",
  rate_limited: "Too many requests. Wait a minute.",
  not_found: "This key has no such rental.",
};
/** Names of the site's own API that read differently here. */
const RENAMED: Record<string, string> = {
  unknown_offer: "unknown_machine",
  unknown_image: "unknown_program",
  image_does_not_fit_machine: "program_does_not_fit_machine",
  gpu_too_small: "machine_too_small",
  offerId: "machine",
  imageId: "program",
};
const here = (name: string) => RENAMED[name] ?? name;

class GpuApiError extends Error {
  readonly body: Refusal["body"] & { message: string };
  constructor(
    readonly status: Refusal["status"] | 401 | 429,
    { error, fields, ...more }: Refusal["body"],
  ) {
    const name = here(error);
    const message = WHY[name] ?? "That did not work.";
    super(message);
    this.body = { error: name, message, ...(fields ? { fields: fields.map(here) } : {}), ...more };
  }
}

const order = z.object({
  machine: z.string(),
  program: z.string(),
  minutes: z.number(),
  sshPublicKey: z.string().optional(),
  stopWhenIdleMinutes: z.number().optional(),
});

const RUN_A_SCRIPT = [
  'Open the machine once and keep its cookie: curl -sc jar -o /dev/null "$URL"   (URL is the link above, BASE is the part before /open/)',
  'Wait until this answers with JSON: curl -sb jar "$BASE/api/state"   (in the first minute any request can get an empty 404: send it again)',
  'Send each file, at most 32 MB a piece: curl -sb jar -T main.py "$BASE/api/files/main.py?at=0&last=1"',
  'Start it: curl -sb jar -d \'{"MAIN":"main.py"}\' "$BASE/api/start"',
  'Follow it: curl -sb jar "$BASE/api/jobs/0001/log"',
  'Take what it wrote to the folder results: curl -sb jar -o results.zip "$BASE/api/jobs/0001/all.zip"',
];

type Job = Awaited<ReturnType<RentalDesk["ofKey"]>>[number];
const view = (j: Job) => ({
  id: j.id,
  status: j.status,
  machine: j.offerId,
  program: j.imageId,
  minutes: j.minutes,
  pricePerHourUsd: j.pricePerHourUsd,
  heldUsd: j.reservedUsd,
  chargedUsd: j.chargedUsd,
  startedAt: j.startedAt,
  endsAt: j.endsAt,
  stopReason: j.stopReason,
  ssh: j.ssh?.command ?? null,
  /** Opens the program. Whoever has it can use the machine. */
  url: j.webUrl,
  ...(j.imageId === "run-script" && j.webUrl ? { howToRunAScript: RUN_A_SCRIPT } : {}),
});

const text = (description: string) => ({ type: "string", description });
const whole = (description: string) => ({ type: "integer", description });
const schema = (properties: object, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const TOOLS = [
  {
    name: "gpu_list",
    description:
      "Machines that can be rented now, with their price per hour, and the programs that can be installed on them. Look here first.",
    inputSchema: schema({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: "gpu_rent",
    description:
      "Rent a machine with a program on it. This spends your user's money: only do it when they asked for work that needs it, and take the shortest time that is enough. The price of the whole time is held, and only the minutes used are charged. Stop the machine with gpu_stop as soon as the work is done and its results are saved, because everything on it is deleted.",
    inputSchema: schema(
      {
        machine: text("The id of a machine from gpu_list"),
        program: text("The id of a program from gpu_list. run-script runs your own Python file."),
        minutes: whole("How long, at least 10"),
        sshPublicKey: text("To log in over SSH. Needed unless the program opens in the browser."),
        stopWhenIdleMinutes: whole("Stop by itself after the GPU did nothing for this long, 10 to 1440"),
      },
      ["machine", "program", "minutes"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "gpu_status",
    description:
      "How a rental is doing, and how to reach it once it runs. Starting takes a few minutes. Without an id: every rental of this key, the latest first.",
    inputSchema: schema({ id: text("The id of a rental") }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "gpu_stop",
    description:
      "Stop a rental for good. What is on the machine is deleted, and what was held for the unused minutes goes back to the balance.",
    inputSchema: schema({ id: text("The id of a rental") }, ["id"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
];

const rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({
      name: z.string().optional(),
      arguments: z.record(z.string(), z.unknown()).optional(),
      protocolVersion: z.string().optional(),
    })
    .optional(),
});

/** Machines for programs and agents, paid from the balance of the key's owner within the key's daily limit. */
export function registerGpuApiRoutes(app: App, kit: RouteKit, db: Db, desk: RentalDesk): void {
  const perKey = new RateLimiter(60, 60_000);
  const ordersPerKey = new RateLimiter(10, 60_000);

  async function renterOf(c: AppContext): Promise<Required<Renter>> {
    const key = KEY.exec(c.req.header("authorization") ?? "")?.[1];
    const found = key ? await findApiKey(db, sha256(key)) : null;
    if (!found) throw new GpuApiError(401, { error: "missing_key" });
    if (!found.canRent) throw new GpuApiError(403, { error: "key_may_not_rent" });
    if (!perKey.take(found.keyId)) throw new GpuApiError(429, { error: "rate_limited" });
    return { accountId: found.accountId, address: found.address, keyId: found.keyId };
  }

  async function rent(who: Required<Renter>, request: unknown) {
    if (!ordersPerKey.take(who.keyId)) throw new GpuApiError(429, { error: "rate_limited" });
    const o = order.safeParse(request);
    if (!o.success)
      throw new GpuApiError(400, {
        error: "invalid_request",
        fields: o.error.issues.map((i) => i.path.join(".")),
      });
    const { machine, program, minutes, sshPublicKey, stopWhenIdleMinutes } = o.data;
    const made = await desk.order(who, {
      offerId: machine,
      imageId: program,
      minutes,
      sshPublicKey,
      idleStopMinutes: stopWhenIdleMinutes,
    });
    if ("refusal" in made) throw new GpuApiError(made.refusal.status, made.refusal.body);
    return view(made.job);
  }

  async function one(who: Required<Renter>, id: string) {
    const job = await desk.oneOfKey(who.accountId, who.keyId, id);
    if (!job) throw new GpuApiError(404, { error: "not_found" });
    return view(job);
  }

  async function stop(who: Required<Renter>, id: string) {
    const job = await one(who, id);
    const stopping = await desk.stop(who.accountId, id);
    return { id, status: stopping ? "stopping" : job.status };
  }

  const answer =
    (status: 200 | 201 | 202, work: (c: AppContext) => Promise<object>) => async (c: AppContext) => {
      try {
        return c.json(await work(c), status);
      } catch (err) {
        if (err instanceof GpuApiError) return c.json(err.body, err.status);
        throw err;
      }
    };

  const limit = kit.limitIp("gpu-api", 300);
  /** Open to everyone, like the list on the site. */
  app.get(
    `${GPU_API_PATH}/machines`,
    limit,
    answer(200, () => desk.offers()),
  );
  app.get(
    `${GPU_API_PATH}/rentals`,
    limit,
    answer(200, async (c) => {
      const who = await renterOf(c);
      return { rentals: (await desk.ofKey(who.accountId, who.keyId)).map(view) };
    }),
  );
  app.post(
    `${GPU_API_PATH}/rentals`,
    limit,
    answer(201, async (c) => rent(await renterOf(c), await readJson(c))),
  );
  app.get(
    `${GPU_API_PATH}/rentals/:id`,
    limit,
    answer(200, async (c) => one(await renterOf(c), c.req.param("id")!)),
  );
  app.post(
    `${GPU_API_PATH}/rentals/:id/stop`,
    limit,
    answer(202, async (c) => stop(await renterOf(c), c.req.param("id")!)),
  );

  // ---- Model Context Protocol, one answer per request, nothing kept between them ----

  async function call(who: Required<Renter>, name: string, args: Record<string, unknown>): Promise<object> {
    const id = typeof args.id === "string" ? args.id : undefined;
    switch (name) {
      case "gpu_list":
        return desk.offers();
      case "gpu_rent":
        return rent(who, args);
      case "gpu_status":
        return id ? one(who, id) : { rentals: (await desk.ofKey(who.accountId, who.keyId)).map(view) };
      default:
        if (!id) throw new GpuApiError(400, { error: "invalid_request", fields: ["id"] });
        return stop(who, id);
    }
  }

  app.post(GPU_MCP_PATH, limit, async (c) => {
    let who: Required<Renter>;
    try {
      who = await renterOf(c);
    } catch (err) {
      if (!(err instanceof GpuApiError)) throw err;
      if (err.status === 401) c.header("WWW-Authenticate", "Bearer");
      return c.json(err.body, err.status);
    }
    const parsed = rpc.safeParse(await readJson(c).catch(() => null));
    if (!parsed.success)
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Not understood." } }, 400);
    const { id, method, params } = parsed.data;
    // A message without an id wants no answer.
    if (id === undefined) return c.body(null, 202);
    const result = (r: object) => c.json({ jsonrpc: "2.0", id, result: r });
    const problem = (code: number, message: string) =>
      c.json({ jsonrpc: "2.0", id, error: { code, message } });

    if (method === "initialize")
      return result({
        protocolVersion: PROTOCOLS.find((v) => v === params?.protocolVersion) ?? PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "noderune-gpu", version: "1.0.0" },
      });
    if (method === "ping") return result({});
    if (method === "tools/list") return result({ tools: TOOLS });
    if (method !== "tools/call") return problem(-32601, "There is no such method here.");
    const name = params?.name ?? "";
    if (!TOOLS.some((t) => t.name === name)) return problem(-32602, "There is no such tool here.");
    const said = (body: object, isError: boolean) =>
      result({ content: [{ type: "text", text: JSON.stringify(body, null, 2) }], isError });
    try {
      return said(await call(who, name, params?.arguments ?? {}), false);
    } catch (err) {
      if (err instanceof GpuApiError) return said(err.body, true);
      throw err;
    }
  });
  app.on(["GET", "DELETE"], GPU_MCP_PATH, (c) =>
    c.json({ error: "method_not_allowed" }, 405, { Allow: "POST" }),
  );
}
