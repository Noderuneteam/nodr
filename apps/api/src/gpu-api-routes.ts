import { z } from "zod";
import type { Db } from "@noderune/db";
import type { Refusal, RentalDesk, Renter } from "./compute-routes.js";
import { readJson, type App, type AppContext, type RouteKit } from "./http.js";
import { keyOf } from "./keys.js";
import { answer, ApiRefusal, mcpServer, schema, text, whole, type Tool } from "./mcp.js";
import { RateLimiter } from "./rate-limit.js";

/** For programs: every call carries an API key that may rent, and no cookie is ever read. */
export const GPU_API_PATH = "/api/gpu/v1";
/** The same for agents, over the Model Context Protocol. */
export const GPU_MCP_PATH = "/api/gpu/mcp";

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
  key_may_not_use_disks:
    "This key may not use kept disks. Its owner can make one that may, at noderune.com/app.",
  unknown_disk: "There is no such disk. Ask for the list of disks first.",
  disk_in_use: "Another machine has this disk. Stop that one first.",
  disk_not_ready: "This disk is still being made. Try again in a minute.",
  disk_unpaid: "This disk is not paid for any more. Its owner has to top up first.",
  no_capacity_near_disk:
    "This machine is sold out where the disk is. Take another one, or go without the disk.",
  not_running: "Only a machine that runs can get more time.",
  too_late: "Less than a minute is left, which is too late to add time.",
  max_length: "That is longer than a rental may last in all.",
};
/** Names of the site's own API that read differently here. */
const RENAMED: Record<string, string> = {
  unknown_offer: "unknown_machine",
  unknown_image: "unknown_program",
  image_does_not_fit_machine: "program_does_not_fit_machine",
  gpu_too_small: "machine_too_small",
  offerId: "machine",
  imageId: "program",
  diskId: "disk",
  idleStopMinutes: "stopWhenIdleMinutes",
};
const here = (name: string) => RENAMED[name] ?? name;

function refusal(
  status: Refusal["status"] | 401 | 429,
  { error, fields, ...more }: Refusal["body"],
): ApiRefusal {
  const name = here(error);
  const message = WHY[name] ?? "That did not work.";
  return new ApiRefusal(status, {
    error: name,
    message,
    ...(fields ? { fields: fields.map(here) } : {}),
    ...more,
  });
}

const order = z.object({
  machine: z.string(),
  program: z.string(),
  minutes: z.number(),
  sshPublicKey: z.string().optional(),
  stopWhenIdleMinutes: z.number().optional(),
  disk: z.string().optional(),
});
const more = z.object({ minutes: z.number() });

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
  disk: j.diskId,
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

const TOOLS: Tool[] = [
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
      "Rent a machine with a program on it. This spends your user's money: only do it when they asked for work that needs it, and take the shortest time that is enough. The price of the whole time is held, and only the minutes used are charged. Stop the machine with gpu_stop as soon as the work is done and its results are saved, because everything on it that is not on a kept disk is deleted.",
    inputSchema: schema(
      {
        machine: text("The id of a machine from gpu_list"),
        program: text("The id of a program from gpu_list. run-script runs your own Python file."),
        minutes: whole("How long, at least 10"),
        sshPublicKey: text("To log in over SSH. Needed unless the program opens in the browser."),
        stopWhenIdleMinutes: whole("Stop by itself after the GPU did nothing for this long, 10 to 1440"),
        disk: text(
          "The id of a kept disk from gpu_disks. Its files are in /workspace and stay when the machine stops. They belong to your user: change or delete only what the work needs.",
        ),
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
    name: "gpu_extend",
    description:
      "Give a running rental more time. This spends your user's money: the price of the added time is held too. Do it before the time runs out, because everything on the machine is deleted then.",
    inputSchema: schema(
      { id: text("The id of a rental"), minutes: whole("How many minutes to add, at least 10") },
      ["id", "minutes"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "gpu_disks",
    description:
      "The kept disks your user lets this key use. Files on them outlive a rental. One machine at a time can use a disk.",
    inputSchema: schema({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: "gpu_stop",
    description:
      "Stop a rental for good. What is on the machine is deleted, except for a kept disk, and what was held for the unused minutes goes back to the balance.",
    inputSchema: schema({ id: text("The id of a rental") }, ["id"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
];

/** Machines for programs and agents, paid from the balance of the key's owner within the key's daily limit. */
export function registerGpuApiRoutes(app: App, kit: RouteKit, db: Db, desk: RentalDesk): void {
  const perKey = new RateLimiter(60, 60_000);
  const ordersPerKey = new RateLimiter(10, 60_000);

  async function renterOf(c: AppContext): Promise<Required<Renter>> {
    const found = await keyOf(c, db);
    if (!found) throw refusal(401, { error: "missing_key" });
    if (!found.canRent) throw refusal(403, { error: "key_may_not_rent" });
    if (!perKey.take(found.keyId)) throw refusal(429, { error: "rate_limited" });
    const { accountId, address, keyId, canUseDisks } = found;
    return { accountId, address, keyId, canUseDisks };
  }

  async function rent(who: Required<Renter>, request: unknown) {
    if (!ordersPerKey.take(who.keyId)) throw refusal(429, { error: "rate_limited" });
    const o = order.safeParse(request);
    if (!o.success)
      throw refusal(400, {
        error: "invalid_request",
        fields: o.error.issues.map((i) => i.path.join(".")),
      });
    const { machine, program, minutes, sshPublicKey, stopWhenIdleMinutes, disk } = o.data;
    const made = await desk.order(who, {
      offerId: machine,
      imageId: program,
      minutes,
      sshPublicKey,
      idleStopMinutes: stopWhenIdleMinutes,
      diskId: disk,
    });
    if ("refusal" in made) throw refusal(made.refusal.status, made.refusal.body);
    return view(made.job);
  }

  async function extend(who: Required<Renter>, id: string, request: unknown) {
    if (!ordersPerKey.take(who.keyId)) throw refusal(429, { error: "rate_limited" });
    const b = more.safeParse(request);
    if (!b.success) throw refusal(400, { error: "invalid_request", fields: ["minutes"] });
    const done = await desk.extend(who, id, b.data.minutes);
    if (!done) throw refusal(404, { error: "not_found" });
    if ("refusal" in done) throw refusal(done.refusal.status, done.refusal.body);
    return view(done.job);
  }

  const disks = async (who: Required<Renter>) => ({
    allowed: who.canUseDisks,
    disks: (await desk.disks(who)).map((d) => ({
      id: d.id,
      name: d.name,
      sizeGb: d.sizeGb,
      status: d.status,
      paidUntil: d.paidUntil,
      inUse: d.jobId !== null,
    })),
  });

  async function one(who: Required<Renter>, id: string) {
    const job = await desk.oneOfKey(who.accountId, who.keyId, id);
    if (!job) throw refusal(404, { error: "not_found" });
    return view(job);
  }

  async function stop(who: Required<Renter>, id: string) {
    const job = await one(who, id);
    const stopping = await desk.stop(who.accountId, id);
    return { id, status: stopping ? "stopping" : job.status };
  }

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
    `${GPU_API_PATH}/rentals/:id/extend`,
    limit,
    answer(200, async (c) => extend(await renterOf(c), c.req.param("id")!, await readJson(c))),
  );
  app.get(
    `${GPU_API_PATH}/disks`,
    limit,
    answer(200, async (c) => disks(await renterOf(c))),
  );
  app.post(
    `${GPU_API_PATH}/rentals/:id/stop`,
    limit,
    answer(202, async (c) => stop(await renterOf(c), c.req.param("id")!)),
  );

  // ---- The same for agents ----

  async function call(who: Required<Renter>, name: string, args: Record<string, unknown>): Promise<object> {
    const id = typeof args.id === "string" ? args.id : undefined;
    switch (name) {
      case "gpu_list":
        return desk.offers();
      case "gpu_rent":
        return rent(who, args);
      case "gpu_status":
        return id ? one(who, id) : { rentals: (await desk.ofKey(who.accountId, who.keyId)).map(view) };
      case "gpu_disks":
        return disks(who);
      case "gpu_extend":
        if (!id) throw refusal(400, { error: "invalid_request", fields: ["id"] });
        return extend(who, id, args);
      default:
        if (!id) throw refusal(400, { error: "invalid_request", fields: ["id"] });
        return stop(who, id);
    }
  }

  app.post(GPU_MCP_PATH, limit, mcpServer({ name: "noderune-gpu", tools: TOOLS, who: renterOf, call }));
  app.on(["GET", "DELETE"], GPU_MCP_PATH, (c) =>
    c.json({ error: "method_not_allowed" }, 405, { Allow: "POST" }),
  );
}
