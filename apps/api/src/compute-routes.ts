import { randomBytes } from "node:crypto";
import { applyDiscountBps } from "@noderune/core";
import { z } from "zod";
import {
  ComputeLimitError,
  createComputeJob,
  createDisk,
  deleteDisk,
  DiskError,
  extendComputeJob,
  getComputeJob,
  InsufficientCreditError,
  KeyRefusedError,
  listComputeJobs,
  listDisks,
  listOffers,
  requestComputeStop,
  seatsTaken,
  setIdleStop,
  type ComputeDisk,
  type ComputeJob,
  type Db,
} from "@noderune/db";
import {
  DISK,
  DISK_PATH,
  diskPricePerDayMicro,
  IMAGES,
  imageById,
  offerById,
  parseSshPublicKey,
  reservationFor,
  SEAT,
  seatPricePerHourMicro,
  SshKeyError,
  STORAGE_DATA_CENTER,
  webLink,
  type ComputeConfig,
} from "@noderune/compute";
import { readJson, isUuid, type App, type AppContext, type RouteKit } from "./http.js";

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
    j.status === "running" && j.ssh && j.sshLogin
      ? { ...j.ssh, command: `ssh -p ${j.ssh.port} ${j.ssh.username}@${j.ssh.host}` }
      : null;
  return {
    id: j.id,
    status: j.status,
    offerId: j.offerId,
    imageId: j.imageId,
    minutes: j.maxSeconds / 60,
    pricePerHourUsd: usd6(j.pricePerHourMicro),
    /** A week at one price, not by the hour. */
    seat: j.seatPriceMicro !== null,
    reservedUsd: usd6(j.seatPriceMicro ?? reservationFor(j.maxSeconds, j.pricePerHourMicro)),
    createdAt: j.createdAt.toISOString(),
    startedAt: j.startedAt?.toISOString() ?? null,
    endsAt: endsAt?.toISOString() ?? null,
    stopRequested: j.stopRequestedAt !== null,
    stopReason: j.stopReason,
    ssh,
    /** Opens the program in the browser. Whoever has it can use the machine. */
    webUrl:
      j.status === "running" && j.webToken && j.providerJobId ? webLink(j.providerJobId, j.webToken) : null,
    diskId: j.diskId,
    idleStopMinutes: j.idleStopMinutes,
    idleSince: j.status === "running" ? (j.idleSince?.toISOString() ?? null) : null,
    billedSeconds: j.billedSeconds,
    chargedUsd: j.chargedMicro === null ? null : usd6(j.chargedMicro),
  };
}

const DISK_MS = DISK.graceDays * 86_400_000;

function diskView(d: ComputeDisk) {
  return {
    id: d.id,
    name: d.name,
    sizeGb: d.sizeGb,
    status: d.status,
    endReason: d.endReason,
    pricePerDayUsd: usd6(d.pricePerDayMicro),
    paidUntil: d.paidUntil?.toISOString() ?? null,
    /** When an unpaid disk is removed. */
    removedAfter: d.paidUntil ? new Date(d.paidUntil.getTime() + DISK_MS).toISOString() : null,
    createdAt: d.createdAt.toISOString(),
    /** The open rental that uses it. */
    jobId: d.jobId,
  };
}

/** Minutes without GPU work before a rental stops by itself. */
const idleMinutes = z.number().int().min(10).max(1440);

function sshKeyOf(text: string): { key: string } | { detail: string } {
  try {
    return { key: parseSshPublicKey(text) };
  } catch (err) {
    return { detail: err instanceof SshKeyError ? err.message : "invalid key" };
  }
}

export interface Refusal {
  status: 400 | 402 | 403 | 404 | 409 | 503;
  body: { error: string; detail?: string; fields?: string[]; neededUsd?: string; availableUsd?: string };
}
const no = (
  status: Refusal["status"],
  error: string,
  more: Omit<Refusal["body"], "error"> = {},
): Refusal => ({
  status,
  body: { error, ...more },
});

/** Why a rental was not made or not lengthened. Anything unexpected is thrown on. */
function whyNot(err: unknown): Refusal {
  if (err instanceof InsufficientCreditError)
    return no(402, "insufficient_credit", {
      neededUsd: usd6(err.requested),
      availableUsd: usd6(err.available),
    });
  if (err instanceof DiskError)
    return err.reason === "not_found" ? no(404, "unknown_disk") : no(409, `disk_${err.reason}`);
  if (err instanceof ComputeLimitError)
    return err.reason === "capital" ? no(503, "capacity_limit") : no(409, err.reason);
  if (err instanceof KeyRefusedError)
    return err.reason === "key_limit"
      ? no(402, "key_limit", { availableUsd: usd6(err.leftMicro) })
      : no(403, "key_may_not_rent");
  throw err;
}
const refused = (c: AppContext, err: unknown) => {
  const r = whyNot(err);
  return c.json(r.body, r.status);
};

export type RentalView = ReturnType<typeof jobView>;

/** Who orders: the signed-in account, or one of its API keys. */
export interface Renter {
  accountId: string;
  address: string;
  keyId?: string;
  /** Asked of keys only: the owner decides whether a key may open their files. */
  canUseDisks?: boolean;
}

/** What other groups of routes need to rent machines by the same rules. */
export interface RentalDesk {
  offers(): Promise<{
    open: boolean;
    maxMinutes: number;
    machines: {
      id: string;
      kind: string;
      name: string;
      memoryGb: number;
      pricePerHourUsd: string;
      availability: string;
      availabilityWithDisk: string;
    }[];
    programs: {
      id: string;
      kind: string;
      label: string;
      about: string | null;
      opensInBrowser: boolean;
      minMemoryGb: number | null;
    }[];
  }>;
  order(renter: Renter, request: unknown): Promise<{ job: RentalView } | { refusal: Refusal }>;
  ofKey(accountId: string, keyId: string): Promise<RentalView[]>;
  oneOfKey(accountId: string, keyId: string, id: string): Promise<RentalView | null>;
  stop(accountId: string, id: string): Promise<boolean>;
  /** With a key, only its own rental, and within its day. Null: there is no such rental. */
  extend(
    renter: Renter,
    id: string,
    minutes: number,
  ): Promise<{ job: RentalView } | { refusal: Refusal } | null>;
  /** Empty for a key that may not use them. */
  disks(renter: Renter): Promise<ReturnType<typeof diskView>[]>;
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
): RentalDesk {
  const provider = cfg.COMPUTE_PROVIDER === "off" ? null : cfg.COMPUTE_PROVIDER;
  const body = z.object({
    offerId: z.string().regex(/^[a-z0-9-]{1,32}$/),
    imageId: z.string().regex(/^[a-z0-9.-]{1,32}$/),
    minutes: z.number().int().min(10).max(cfg.COMPUTE_MAX_MINUTES),
    /** Optional for programs that open in the browser. */
    sshPublicKey: z.string().min(1).max(4096).optional(),
    diskId: z.uuid().optional(),
    idleStopMinutes: idleMinutes.optional(),
  });

  app.get("/api/v1/compute/offers", kit.limitIp("compute-offers", 60), async (c) => {
    const offers = provider ? await listOffers(db, provider, OFFER_MAX_AGE_SECONDS) : [];
    return c.json({
      enabled: provider !== null,
      access: cfg.COMPUTE_ACCESS,
      maxMinutes: cfg.COMPUTE_MAX_MINUTES,
      maxTotalMinutes: cfg.COMPUTE_MAX_TOTAL_MINUTES,
      diskGb: cfg.COMPUTE_DISK_GB,
      disks: {
        open: provider !== null && cfg.COMPUTE_STORAGE_GB > 0,
        pricePerGbDayUsd: usd6(DISK.pricePerGbDayMicro),
        minGb: DISK.minGb,
        maxGb: DISK.maxGb,
        perAccount: DISK.perAccount,
        graceDays: DISK.graceDays,
        path: DISK_PATH,
      },
      test: provider === "mock",
      offers: offers.map((o) => ({
        id: o.offerId,
        kind: offerById(o.offerId)?.kind ?? "gpu",
        diskGb: o.diskGb,
        name: o.name,
        memoryGb: o.memoryGb,
        pricePerHourUsd: usd6(o.pricePerHourMicro),
        availability: o.availability,
        diskAvailability: o.diskAvailability,
      })),
      images: IMAGES.map((i) => ({
        id: i.id,
        kind: i.kind,
        label: i.label,
        about: i.about ?? null,
        innerPort: i.innerPort ?? null,
        web: i.web === true,
        minMemoryGb: i.minMemoryGb ?? null,
      })),
    });
  });

  async function order(s: Renter, request: unknown): Promise<{ job: RentalView } | { refusal: Refusal }> {
    const stop = (...r: Parameters<typeof no>) => ({ refusal: no(...r) });
    if (!provider) return stop(503, "compute_unavailable");
    if (cfg.COMPUTE_ACCESS === "admins" && !kit.isAdmin(s.address)) return stop(403, "compute_restricted");
    const parsed = body.safeParse(request);
    if (!parsed.success)
      return stop(400, "invalid_request", { fields: parsed.error.issues.map((i) => i.path.join(".")) });
    const req = parsed.data;
    const image = imageById(req.imageId);
    const def = offerById(req.offerId);
    if (!image) return stop(400, "unknown_image");
    if (def && def.kind !== image.kind) return stop(400, "image_does_not_fit_machine");
    if (!req.sshPublicKey && !image.web) return stop(400, "invalid_request", { fields: ["sshPublicKey"] });
    const key = req.sshPublicKey ? sshKeyOf(req.sshPublicKey) : { key: null };
    if ("detail" in key) return stop(400, "invalid_ssh_key", { detail: key.detail });
    const offer = (await listOffers(db, provider, OFFER_MAX_AGE_SECONDS)).find(
      (o) => o.offerId === req.offerId,
    );
    if (!offer || !def) return stop(404, "unknown_offer");
    if (offer.availability === "none") return stop(409, "no_capacity");
    if (req.diskId && s.keyId && !s.canUseDisks) return stop(403, "key_may_not_use_disks");
    if (req.diskId && offer.diskAvailability === "none") return stop(409, "no_capacity_near_disk");
    if (req.idleStopMinutes && def.kind !== "gpu")
      return stop(400, "invalid_request", { fields: ["idleStopMinutes"] });
    if (image.minMemoryGb && offer.memoryGb < image.minMemoryGb) return stop(400, "gpu_too_small");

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
        sshPublicKey: key.key,
        webToken: image.web ? randomBytes(24).toString("hex") : undefined,
        costPerHourMicro: offer.costPerHourMicro,
        pricePerHourMicro,
        maxSeconds,
        reserveMicro,
        capitalMicro: cfg.capitalMicro,
        diskId: req.diskId,
        idleStopMinutes: req.idleStopMinutes,
        apiKeyId: s.keyId,
        now: now(),
      });
      return { job: jobView(job) };
    } catch (err) {
      return { refusal: whyNot(err) };
    }
  }

  app.post(
    "/api/v1/compute/jobs",
    kit.limitIp("compute-create", 10),
    kit.requireSession,
    kit.limitAccount("compute-create", 10),
    async (c) => {
      const { accountId, address } = c.get("session");
      const made = await order({ accountId, address }, provider ? await readJson(c) : null);
      return "job" in made ? c.json(made.job, 201) : c.json(made.refusal.body, made.refusal.status);
    },
  );

  // ---- Kept disks ----

  app.get("/api/v1/compute/disks", kit.limitIp("compute-read", 120), kit.requireSession, async (c) => {
    const disks = await listDisks(db, c.get("session").accountId);
    return c.json({ disks: disks.map(diskView) });
  });

  const diskBody = z.object({
    name: z
      .string()
      .trim()
      .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u),
    sizeGb: z.number().int().min(DISK.minGb).max(DISK.maxGb),
  });
  app.post(
    "/api/v1/compute/disks",
    kit.limitIp("compute-create", 10),
    kit.requireSession,
    kit.limitAccount("compute-create", 10),
    async (c) => {
      if (!provider) return c.json({ error: "compute_unavailable" }, 503);
      const s = c.get("session");
      if (cfg.COMPUTE_ACCESS === "admins" && !kit.isAdmin(s.address))
        return c.json({ error: "compute_restricted" }, 403);
      const parsed = diskBody.safeParse(await readJson(c));
      if (!parsed.success)
        return c.json(
          { error: "invalid_request", fields: parsed.error.issues.map((i) => i.path.join(".")) },
          400,
        );
      try {
        const disk = await createDisk(db, {
          accountId: s.accountId,
          provider,
          name: parsed.data.name,
          sizeGb: parsed.data.sizeGb,
          dataCenter: STORAGE_DATA_CENTER,
          pricePerDayMicro: diskPricePerDayMicro(parsed.data.sizeGb),
          maxPerAccount: DISK.perAccount,
          totalGb: cfg.COMPUTE_STORAGE_GB,
        });
        return c.json(diskView(disk), 201);
      } catch (err) {
        return refused(c, err);
      }
    },
  );

  app.post(
    "/api/v1/compute/disks/:id/delete",
    kit.limitIp("compute-stop", 30),
    kit.requireSession,
    async (c) => {
      const id = c.req.param("id");
      if (!isUuid(id)) return c.json({ error: "unknown_disk" }, 404);
      try {
        const disk = await deleteDisk(db, { id, accountId: c.get("session").accountId, reason: "user" });
        return c.json(diskView(disk), 202);
      } catch (err) {
        return refused(c, err);
      }
    },
  );

  // ---- Agent seats: one machine for a week at one price ----

  const seatOffer = async () => {
    if (!provider || cfg.COMPUTE_SEATS === 0) return null;
    const offer = (await listOffers(db, provider, OFFER_MAX_AGE_SECONDS)).find(
      (o) => o.offerId === SEAT.offerId,
    );
    return offer && offer.costPerHourMicro <= SEAT.maxCostPerHourMicro ? offer : null;
  };

  app.get("/api/v1/compute/seats", kit.limitIp("compute-offers", 60), async (c) => {
    const [offer, taken] = await Promise.all([seatOffer(), seatsTaken(db)]);
    return c.json({
      // Without an offer the provider could not be read, or asks too much.
      open: offer !== null && offer.availability !== "none" && taken < cfg.COMPUTE_SEATS,
      total: cfg.COMPUTE_SEATS,
      taken,
      priceUsd: usd6(SEAT.priceMicro),
      days: SEAT.seconds / 86_400,
      freeHours: SEAT.freeSeconds / 3600,
      machine: offer && { name: offer.name, memoryGb: offer.memoryGb, diskGb: offer.diskGb },
    });
  });

  const seatBody = z.object({ sshPublicKey: z.string().min(1).max(4096) });
  app.post(
    "/api/v1/compute/seats",
    kit.limitIp("compute-create", 10),
    kit.requireSession,
    kit.limitAccount("compute-create", 10),
    async (c) => {
      const s = c.get("session");
      if (cfg.COMPUTE_ACCESS === "admins" && !kit.isAdmin(s.address))
        return c.json({ error: "compute_restricted" }, 403);
      const parsed = seatBody.safeParse(await readJson(c));
      if (!parsed.success) return c.json({ error: "invalid_request", fields: ["sshPublicKey"] }, 400);
      const key = sshKeyOf(parsed.data.sshPublicKey);
      if ("detail" in key) return c.json({ error: "invalid_ssh_key", detail: key.detail }, 400);
      if (cfg.COMPUTE_SEATS === 0) return c.json({ error: "seats_closed" }, 409);
      const offer = await seatOffer();
      if (!provider || !offer) return c.json({ error: "compute_unavailable" }, 503);
      if (offer.availability === "none") return c.json({ error: "no_capacity" }, 409);
      try {
        const job = await createComputeJob(db, {
          accountId: s.accountId,
          provider,
          offerId: offer.offerId,
          gpuTypeId: offer.gpuTypeId,
          imageId: SEAT.imageId,
          diskGb: offer.diskGb,
          sshPublicKey: key.key,
          costPerHourMicro: offer.costPerHourMicro,
          pricePerHourMicro: seatPricePerHourMicro,
          maxSeconds: SEAT.seconds,
          reserveMicro: SEAT.priceMicro,
          capitalMicro: cfg.capitalMicro,
          seat: { total: cfg.COMPUTE_SEATS },
        });
        return c.json(jobView(job), 201);
      } catch (err) {
        return refused(c, err);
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

  async function extend(
    s: Renter,
    id: string,
    minutes: number,
  ): Promise<{ job: RentalView } | { refusal: Refusal } | null> {
    const extraSeconds = minutes * 60;
    try {
      const job = await extendComputeJob(db, {
        jobId: id,
        accountId: s.accountId,
        apiKeyId: s.keyId,
        extraSeconds,
        maxTotalSeconds: cfg.COMPUTE_MAX_TOTAL_MINUTES * 60,
        reserveFor: reservationFor,
        extraWorstCostMicro: (cost) => ceilDiv(cost * BigInt(extraSeconds), 3600n),
        capitalMicro: cfg.capitalMicro,
        now: now(),
      });
      return job && { job: jobView(job) };
    } catch (err) {
      return { refusal: whyNot(err) };
    }
  }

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
      const { accountId, address } = c.get("session");
      const done = await extend({ accountId, address }, id, parsed.data.minutes);
      if (!done) return c.json({ error: "not_found" }, 404);
      return "job" in done ? c.json(done.job) : c.json(done.refusal.body, done.refusal.status);
    },
  );

  const idleBody = z.object({ minutes: idleMinutes.nullable() });
  app.post(
    "/api/v1/compute/jobs/:id/idle-stop",
    kit.limitIp("compute-extend", 20),
    kit.requireSession,
    async (c) => {
      const id = c.req.param("id");
      const accountId = c.get("session").accountId;
      const job = isUuid(id) ? await getComputeJob(db, id) : null;
      if (!job || job.accountId !== accountId) return c.json({ error: "not_found" }, 404);
      const parsed = idleBody.safeParse(await readJson(c));
      if (!parsed.success || (parsed.data.minutes !== null && offerById(job.offerId)?.kind !== "gpu"))
        return c.json({ error: "invalid_request", fields: ["minutes"] }, 400);
      const changed = await setIdleStop(db, id, accountId, parsed.data.minutes);
      if (!changed) return c.json({ error: "not_running" }, 409);
      return c.json(jobView(changed));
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

  return {
    order,
    offers: async () => ({
      open: provider !== null && cfg.COMPUTE_ACCESS !== "admins",
      maxMinutes: cfg.COMPUTE_MAX_MINUTES,
      machines: (provider ? await listOffers(db, provider, OFFER_MAX_AGE_SECONDS) : []).map((o) => ({
        id: o.offerId,
        kind: offerById(o.offerId)?.kind ?? "gpu",
        name: o.name,
        memoryGb: o.memoryGb,
        pricePerHourUsd: usd6(o.pricePerHourMicro),
        availability: o.availability,
        availabilityWithDisk: o.diskAvailability,
      })),
      programs: IMAGES.map((i) => ({
        id: i.id,
        kind: i.kind,
        label: i.label,
        about: i.about ?? null,
        opensInBrowser: i.web === true,
        minMemoryGb: i.minMemoryGb ?? null,
      })),
    }),
    ofKey: async (accountId, keyId) => (await listComputeJobs(db, accountId, 20, keyId)).map(jobView),
    oneOfKey: async (accountId, keyId, id) => {
      const job = isUuid(id) ? await getComputeJob(db, id) : null;
      return job?.accountId === accountId && job.apiKeyId === keyId ? jobView(job) : null;
    },
    stop: (accountId, id) => requestComputeStop(db, id, accountId, now()),
    extend: async (renter, id, minutes) => {
      if (!isUuid(id)) return null;
      const parsed = extendBody.safeParse({ minutes });
      return parsed.success
        ? extend(renter, id, parsed.data.minutes)
        : { refusal: no(400, "invalid_request", { fields: ["minutes"] }) };
    },
    disks: async (s) => (s.keyId && !s.canUseDisks ? [] : (await listDisks(db, s.accountId)).map(diskView)),
  };
}
