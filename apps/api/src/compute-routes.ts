import { applyDiscountBps } from "@noderune/core";
import { z } from "zod";
import {
  ComputeLimitError,
  createComputeJob,
  extendComputeJob,
  getComputeJob,
  InsufficientCreditError,
  listComputeJobs,
  listOffers,
  requestComputeStop,
  type ComputeJob,
  type Db,
} from "@noderune/db";
import {
  IMAGES,
  imageById,
  offerById,
  parseSshPublicKey,
  reservationFor,
  SshKeyError,
  type ComputeConfig,
} from "@noderune/compute";
import { readJson, isUuid, type App, type RouteKit } from "./http.js";

/** Offers older than this are not sold: the provider price may have moved. */
const OFFER_MAX_AGE_SECONDS = 30 * 60;

/** Micro-USD as a plain decimal string with 6 places (prices per hour need sub-cent precision). */
export const usd6 = (micro: bigint): string => {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  return `${neg ? "-" : ""}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, "0")}`;
};

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

function jobView(j: ComputeJob) {
  const endsAt = j.startedAt ? new Date(j.startedAt.getTime() + j.maxSeconds * 1000) : null;
  const ssh =
    j.status === "running" && j.ssh
      ? { ...j.ssh, command: `ssh -p ${j.ssh.port} ${j.ssh.username}@${j.ssh.host}` }
      : null;
  return {
    id: j.id,
    status: j.status,
    offerId: j.offerId,
    imageId: j.imageId,
    minutes: j.maxSeconds / 60,
    pricePerHourUsd: usd6(j.pricePerHourMicro),
    reservedUsd: usd6(reservationFor(j.maxSeconds, j.pricePerHourMicro)),
    createdAt: j.createdAt.toISOString(),
    startedAt: j.startedAt?.toISOString() ?? null,
    endsAt: endsAt?.toISOString() ?? null,
    stopRequested: j.stopRequestedAt !== null,
    stopReason: j.stopReason,
    ssh,
    billedSeconds: j.billedSeconds,
    chargedUsd: j.chargedMicro === null ? null : usd6(j.chargedMicro),
  };
}

/**
 * GPU and Agent Box (CPU) rental. Renters pick a listed machine and image, give an SSH public key and a length; the
 * full price of that length is held from their credit, and only the minutes the machine ran
 * are charged. Machines are started by the compute worker, never by the API.
 */
export function registerComputeRoutes(
  app: App,
  kit: RouteKit,
  db: Db,
  cfg: ComputeConfig & { discountBps?(accountId: string): Promise<number> },
  now: () => Date = () => new Date(),
): void {
  const provider = cfg.COMPUTE_PROVIDER === "off" ? null : cfg.COMPUTE_PROVIDER;
  const body = z.object({
    offerId: z.string().regex(/^[a-z0-9-]{1,32}$/),
    imageId: z.string().regex(/^[a-z0-9.-]{1,32}$/),
    minutes: z.number().int().min(10).max(cfg.COMPUTE_MAX_MINUTES),
    sshPublicKey: z.string().min(1).max(4096),
  });

  app.get("/api/v1/compute/offers", kit.limitIp("compute-offers", 60), async (c) => {
    const offers = provider ? await listOffers(db, provider, OFFER_MAX_AGE_SECONDS) : [];
    return c.json({
      enabled: provider !== null,
      access: cfg.COMPUTE_ACCESS,
      maxMinutes: cfg.COMPUTE_MAX_MINUTES,
      maxTotalMinutes: cfg.COMPUTE_MAX_TOTAL_MINUTES,
      diskGb: cfg.COMPUTE_DISK_GB,
      test: provider === "mock",
      offers: offers.map((o) => ({
        id: o.offerId,
        kind: offerById(o.offerId)?.kind ?? "gpu",
        diskGb: o.diskGb,
        name: o.name,
        memoryGb: o.memoryGb,
        pricePerHourUsd: usd6(o.pricePerHourMicro),
        availability: o.availability,
      })),
      images: IMAGES.map((i) => ({
        id: i.id,
        kind: i.kind,
        label: i.label,
        about: i.about ?? null,
        innerPort: i.innerPort ?? null,
      })),
    });
  });

  app.post(
    "/api/v1/compute/jobs",
    kit.limitIp("compute-create", 10),
    kit.requireSession,
    kit.limitAccount("compute-create", 10),
    async (c) => {
      if (!provider) return c.json({ error: "compute_unavailable" }, 503);
      const s = c.get("session");
      if (cfg.COMPUTE_ACCESS === "admins" && !kit.isAdmin(s.address))
        return c.json({ error: "compute_restricted" }, 403);
      const parsed = body.safeParse(await readJson(c));
      if (!parsed.success)
        return c.json(
          { error: "invalid_request", fields: parsed.error.issues.map((i) => i.path.join(".")) },
          400,
        );
      const req = parsed.data;
      const image = imageById(req.imageId);
      const def = offerById(req.offerId);
      if (!image) return c.json({ error: "unknown_image" }, 400);
      if (def && def.kind !== image.kind) return c.json({ error: "image_does_not_fit_machine" }, 400);
      let sshPublicKey: string;
      try {
        sshPublicKey = parseSshPublicKey(req.sshPublicKey);
      } catch (err) {
        return c.json(
          { error: "invalid_ssh_key", detail: err instanceof SshKeyError ? err.message : "invalid key" },
          400,
        );
      }
      const offer = (await listOffers(db, provider, OFFER_MAX_AGE_SECONDS)).find(
        (o) => o.offerId === req.offerId,
      );
      if (!offer || !def) return c.json({ error: "unknown_offer" }, 404);
      if (offer.availability === "none") return c.json({ error: "no_capacity" }, 409);

      const maxSeconds = req.minutes * 60;
      // The holder discount is fixed with the order, and never goes below what the machine costs us.
      const list = offer.pricePerHourMicro;
      const floor = offer.costPerHourMicro < list ? offer.costPerHourMicro : list;
      const discounted = applyDiscountBps(list, (await cfg.discountBps?.(s.accountId)) ?? 0);
      const pricePerHourMicro = discounted > floor ? discounted : floor;
      const reserveMicro = reservationFor(maxSeconds, pricePerHourMicro);
      try {
        const job = await createComputeJob(db, {
          accountId: s.accountId,
          provider,
          offerId: offer.offerId,
          gpuTypeId: offer.gpuTypeId,
          imageId: req.imageId,
          diskGb: offer.diskGb,
          sshPublicKey,
          costPerHourMicro: offer.costPerHourMicro,
          pricePerHourMicro,
          maxSeconds,
          reserveMicro,
          capitalMicro: cfg.capitalMicro,
        });
        return c.json(jobView(job), 201);
      } catch (err) {
        if (err instanceof InsufficientCreditError)
          return c.json(
            {
              error: "insufficient_credit",
              neededUsd: usd6(err.requested),
              availableUsd: usd6(err.available),
            },
            402,
          );
        if (err instanceof ComputeLimitError) {
          return err.reason === "open_job_exists"
            ? c.json({ error: "open_job_exists" }, 409)
            : c.json({ error: "capacity_limit" }, 503);
        }
        throw err;
      }
    },
  );

  app.get("/api/v1/compute/jobs", kit.limitIp("compute-read", 120), kit.requireSession, async (c) => {
    const jobs = await listComputeJobs(db, c.get("session").accountId, 20);
    return c.json({ jobs: jobs.map(jobView) });
  });

  app.get("/api/v1/compute/jobs/:id", kit.limitIp("compute-read", 120), kit.requireSession, async (c) => {
    const id = c.req.param("id");
    const job = isUuid(id) ? await getComputeJob(db, id) : null;
    // Same answer for "missing" and "someone else's".
    if (!job || job.accountId !== c.get("session").accountId) return c.json({ error: "not_found" }, 404);
    return c.json(jobView(job));
  });

  const extendBody = z.object({ minutes: z.number().int().min(10).max(cfg.COMPUTE_MAX_MINUTES) });
  app.post(
    "/api/v1/compute/jobs/:id/extend",
    kit.limitIp("compute-extend", 20),
    kit.requireSession,
    kit.limitAccount("compute-extend", 10),
    async (c) => {
      const id = c.req.param("id");
      if (!isUuid(id)) return c.json({ error: "not_found" }, 404);
      const parsed = extendBody.safeParse(await readJson(c));
      if (!parsed.success)
        return c.json(
          { error: "invalid_request", fields: parsed.error.issues.map((i) => i.path.join(".")) },
          400,
        );
      const extraSeconds = parsed.data.minutes * 60;
      try {
        const job = await extendComputeJob(db, {
          jobId: id,
          accountId: c.get("session").accountId,
          extraSeconds,
          maxTotalSeconds: cfg.COMPUTE_MAX_TOTAL_MINUTES * 60,
          reserveFor: reservationFor,
          extraWorstCostMicro: (cost) => ceilDiv(cost * BigInt(extraSeconds), 3600n),
          capitalMicro: cfg.capitalMicro,
          now: now(),
        });
        if (!job) return c.json({ error: "not_found" }, 404);
        return c.json(jobView(job));
      } catch (err) {
        if (err instanceof InsufficientCreditError)
          return c.json(
            {
              error: "insufficient_credit",
              neededUsd: usd6(err.requested),
              availableUsd: usd6(err.available),
            },
            402,
          );
        if (err instanceof ComputeLimitError) {
          const status = err.reason === "capital" ? 503 : 409;
          return c.json({ error: err.reason === "capital" ? "capacity_limit" : err.reason }, status);
        }
        throw err;
      }
    },
  );

  app.post(
    "/api/v1/compute/jobs/:id/stop",
    kit.limitIp("compute-stop", 30),
    kit.requireSession,
    async (c) => {
      const id = c.req.param("id");
      const ok = isUuid(id) && (await requestComputeStop(db, id, c.get("session").accountId, now()));
      if (!ok) return c.json({ error: "not_found" }, 404);
      return c.json({ ok: true, note: "The machine stops within about 15 seconds. Billing ends now." }, 202);
    },
  );
}
