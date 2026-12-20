import { z } from "zod";
import {
  createMockProvider,
  createRunpodProvider,
  loadComputeConfig,
  type ComputeProvider,
} from "@noderune/compute";
import { createPgDb, forgetIdle } from "@noderune/db";
import { createLogger, safeErrorText, sleep } from "../runtime.js";
import { sweepVolumes, tickDisks } from "./disks.js";
import { refreshOffers, sweepOrphans, tickCompute } from "./worker.js";

const TICK_MS = 15_000;
const OFFERS_EVERY_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 5 * 60_000;

async function main(): Promise<void> {
  const log = createLogger("compute");
  const config = loadComputeConfig();
  const env = z
    .object({
      DATABASE_URL: z.string().min(1),
      // Only this container gets the key (deploy/compute.env). Errors name the field only.
      RUNPOD_API_KEY: z
        .string()
        .regex(/^rpa_[A-Za-z0-9]{20,100}$/)
        .optional(),
    })
    .safeParse(process.env);
  if (!env.success)
    throw new Error(`Invalid configuration: ${env.error.issues.map((i) => i.path.join(".")).join(", ")}`);

  let provider: ComputeProvider | null = null;
  if (config.COMPUTE_PROVIDER === "runpod" && !env.data.RUNPOD_API_KEY)
    throw new Error("Invalid configuration: RUNPOD_API_KEY");
  if (env.data.RUNPOD_API_KEY && config.COMPUTE_PROVIDER !== "mock") {
    // With COMPUTE_PROVIDER=off and a key present the worker drains: it launches nothing,
    // but still terminates machines of rentals that were open when compute was switched off.
    provider = createRunpodProvider({ apiKey: env.data.RUNPOD_API_KEY, prefix: config.COMPUTE_POD_PREFIX });
  } else if (config.COMPUTE_PROVIDER === "mock") {
    provider = createMockProvider();
  }

  const db = createPgDb(env.data.DATABASE_URL);
  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));

  // When off, open rentals are still closed (queued ones released, running ones stopped and billed to now).
  log(config.COMPUTE_PROVIDER === "off" ? "disabled" : "ready", {
    provider: provider?.name ?? "none",
    access: config.COMPUTE_ACCESS,
    prefix: config.COMPUTE_POD_PREFIX,
  });
  const off: ComputeProvider = {
    name: "off",
    catalog: async () => [],
    launch: async () => {
      throw new Error("compute is off");
    },
    get: async () => null,
    list: async () => [],
    terminate: async () => {},
    setStopAt: async () => {},
    createVolume: async () => {
      throw new Error("compute is off");
    },
    listVolumes: async () => [],
    deleteVolume: async () => {},
    balanceMicro: async () => 0n,
  };
  const deps = { db, provider: provider ?? off, config, log };

  // Nobody watched the GPUs while this was down, so nothing is known about that time.
  await forgetIdle(db);

  let lastOffers = 0;
  let lastSweep = 0;
  while (!stopping) {
    const now = Date.now();
    if (provider && config.COMPUTE_PROVIDER !== "off" && now - lastOffers >= OFFERS_EVERY_MS) {
      try {
        log("offers.refreshed", { count: await refreshOffers(deps) });
        lastOffers = now;
      } catch (err) {
        log("offers.failed", { error: safeErrorText(err) });
        lastOffers = now - OFFERS_EVERY_MS + 60_000; // retry in a minute
      }
    }
    try {
      await tickCompute(deps);
    } catch (err) {
      log("tick.failed", { error: safeErrorText(err) });
    }
    try {
      await tickDisks(deps);
    } catch (err) {
      log("disks.failed", { error: safeErrorText(err) });
    }
    if (provider && now - lastSweep >= SWEEP_EVERY_MS) {
      try {
        await sweepOrphans(deps);
        await sweepVolumes(deps);
      } catch (err) {
        log("sweep.failed", { error: safeErrorText(err) });
      }
      lastSweep = now;
    }
    await sleep(TICK_MS, () => stopping);
  }
  await db.close();
  log("stopped");
}

main().catch((err) => {
  console.error(JSON.stringify({ service: "compute", event: "fatal", error: safeErrorText(err) }));
  process.exit(1);
});
