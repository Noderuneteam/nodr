import {
  COMPUTE_SLACK_SECONDS,
  computeJobsByIds,
  finishComputeJob,
  markLaunching,
  markRunning,
  markStopping,
  openComputeJobs,
  replaceOffers,
  setProviderJobId,
  setProviderStopAt,
  updateSsh,
  type ComputeJob,
  type ComputeStopReason,
  type Db,
} from "@noderune/db";
import {
  billableSeconds,
  ceilDiv,
  chargeFor,
  costPerHourMicro,
  imageById,
  OFFERS,
  pricePerHourMicro,
  ProviderError,
  type ComputeConfig,
  type ComputeProvider,
  type Instance,
} from "@noderune/compute";

/** Time a machine may take from launch to running before it is given up (not billed). */
export const BOOT_TIMEOUT_MS = 15 * 60_000;
/** The provider-side stop backstop allows for boot time on top of the rental length. */
export const PROVIDER_STOP_SLACK_MS = COMPUTE_SLACK_SECONDS * 1000;
export const MAX_LAUNCH_ATTEMPTS = 3;
/** How long a failing terminate is retried before the rental is closed anyway. */
export const TERMINATE_GRACE_MS = 5 * 60_000;

export interface ComputeWorkerDeps {
  db: Db;
  provider: ComputeProvider;
  config: Pick<
    ComputeConfig,
    "COMPUTE_PROVIDER" | "COMPUTE_MARKUP_BPS" | "COMPUTE_DISK_GB" | "balanceBufferMicro"
  >;
  now?: () => Date;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

/** Worst-case provider spend of one rental: full length plus the boot allowance. */
const worstCost = (j: ComputeJob) =>
  ceilDiv(j.costPerHourMicro * BigInt(j.maxSeconds * 1000 + PROVIDER_STOP_SLACK_MS), 3_600_000n);

/** Refresh the offer list from the provider catalog. Only listed machine types are sold. */
export async function refreshOffers(deps: ComputeWorkerDeps): Promise<number> {
  const catalog = await deps.provider.catalog();
  const offers = [];
  for (const def of OFFERS) {
    const gpu = catalog.find((g) => g.gpuTypeId === def.gpuTypeId);
    if (!gpu) continue;
    const diskGb = def.diskGb ?? deps.config.COMPUTE_DISK_GB;
    const cost = costPerHourMicro(gpu.costPerHourMicro, diskGb);
    offers.push({
      offerId: def.id,
      gpuTypeId: gpu.gpuTypeId,
      name: gpu.name,
      memoryGb: gpu.memoryGb,
      diskGb,
      costPerHourMicro: cost,
      pricePerHourMicro: pricePerHourMicro(cost, deps.config.COMPUTE_MARKUP_BPS),
      availability: gpu.availability,
    });
  }
  await replaceOffers(deps.db, deps.provider.name as "mock" | "runpod", offers);
  return offers.length;
}

/** One pass over every open rental. Each job is handled on its own: one failure never blocks the rest. */
export async function tickCompute(deps: ComputeWorkerDeps): Promise<void> {
  const log = deps.log ?? (() => {});
  const jobs = await openComputeJobs(deps.db);
  // What the machines already ordered may still cost us. Each launch in this pass adds to it.
  const spend = {
    committed: jobs
      .filter((j) => j.status !== "queued" && j.provider === deps.provider.name)
      .reduce((sum, j) => sum + worstCost(j), 0n),
  };
  for (const job of jobs) {
    try {
      await step(deps, job, spend);
    } catch (err) {
      log("compute.job_error", {
        job: job.id,
        status: job.status,
        error: err instanceof ProviderError ? err.message : "internal",
      });
    }
  }
}

async function step(deps: ComputeWorkerDeps, job: ComputeJob, spend: { committed: bigint }): Promise<void> {
  const now = deps.now?.() ?? new Date();
  const log = deps.log ?? (() => {});
  const fail = (reason: ComputeStopReason) =>
    finishComputeJob(deps.db, job.id, { status: "failed", reason, billedSeconds: 0, chargeMicro: 0n });
  const enabled = deps.config.COMPUTE_PROVIDER !== "off" && deps.provider.name === job.provider;

  // Only the provider that runs a machine can end it. Closing the rental here would leave the machine on,
  // paid by us, so it stays open until the provider's own stop time has passed.
  if (job.status !== "queued" && job.provider !== deps.provider.name) {
    log("compute.other_provider", { job: job.id, provider: job.provider });
    if (job.providerStopAt && now < job.providerStopAt) return;
  }

  if (job.status === "queued") {
    if (job.stopRequestedAt) return void (await fail("user"));
    if (!enabled) return void (await fail("disabled"));
    const image = imageById(job.imageId);
    if (!image || !job.sshPublicKey) return void (await fail("launch_failed"));
    // Spend already committed on the provider account, plus this rental, must fit in its balance.
    const balance = await deps.provider.balanceMicro();
    if (balance - deps.config.balanceBufferMicro < spend.committed + worstCost(job)) {
      log("compute.capital_refused", { job: job.id });
      return void (await fail("capital"));
    }
    const launching = await markLaunching(
      deps.db,
      job.id,
      new Date(now.getTime() + job.maxSeconds * 1000 + PROVIDER_STOP_SLACK_MS),
      {
        status: "queued",
      },
      now,
    );
    if (!launching) return;
    spend.committed += worstCost(job);
    await launch(deps, launching);
    return;
  }

  if (job.status === "launching") {
    const bootedTooLong =
      job.launchStartedAt !== null && now.getTime() - job.launchStartedAt.getTime() > BOOT_TIMEOUT_MS;
    if (!job.providerJobId) {
      // The launch reply was lost: adopt the machine if the provider made it (the next pass then
      // runs or ends it), else try again while the boot allowance lasts.
      const found = (await deps.provider.list()).find(
        (i) => i.clientRef === job.id && i.state !== "terminated",
      );
      if (found) {
        await setProviderJobId(deps.db, job.id, found.id);
        return;
      }
      if (job.stopRequestedAt) return void (await fail("user"));
      if (!enabled) return void (await fail("disabled"));
      if (bootedTooLong) return void (await fail("boot_timeout"));
      if (job.launchAttempts >= MAX_LAUNCH_ATTEMPTS) return void (await fail("launch_failed"));
      const again = await markLaunching(
        deps.db,
        job.id,
        job.providerStopAt ?? now,
        { status: "launching", attempts: job.launchAttempts },
        now,
      );
      if (again) await launch(deps, again);
      return;
    }
    const inst = await deps.provider.get(job.providerJobId);
    if (!inst) return void (await fail("provider_lost"));
    // Running counts only once the renter can log in. Billing starts at this observation, so time
    // the renter could not see the machine (worker or provider API down) is never billed.
    const usable = inst.state === "running" && inst.ssh !== null;
    if (usable && !job.stopRequestedAt && enabled && !bootedTooLong) {
      if (await markRunning(deps.db, job.id, now, inst.ssh!)) log("compute.running", { job: job.id });
      return;
    }
    const stillBooting = inst.state === "pending" || inst.state === "running";
    const reason: ComputeStopReason | null = job.stopRequestedAt
      ? "user"
      : !enabled
        ? "disabled"
        : bootedTooLong
          ? "boot_timeout"
          : stillBooting
            ? null
            : "launch_failed";
    if (!reason) return;
    await terminateOrGiveUp(
      deps,
      job.providerJobId,
      job.launchStartedAt ?? now,
      BOOT_TIMEOUT_MS + TERMINATE_GRACE_MS,
      now,
    );
    await fail(reason);
    return;
  }

  if (job.status === "running") {
    const deadline = new Date(job.startedAt!.getTime() + job.maxSeconds * 1000);
    let reason: ComputeStopReason | null = null;
    let end = now;
    if (job.stopRequestedAt) {
      // Billing ends when the renter pressed stop, not when this tick noticed it.
      reason = "user";
      const pressed = job.stopRequestedAt > job.startedAt! ? job.stopRequestedAt : job.startedAt!;
      end = pressed < now ? pressed : now;
    } else if (!enabled) reason = "disabled";
    else if (now >= deadline) {
      reason = "deadline";
      end = deadline;
    }
    let inst: Instance | null | undefined;
    if (!reason) {
      try {
        inst = await deps.provider.get(job.providerJobId!);
      } catch (err) {
        // Unknown this tick; the deadline still applies next tick.
        log("compute.read_error", {
          job: job.id,
          error: err instanceof ProviderError ? err.message : "internal",
        });
      }
      if (inst === null) reason = "provider_lost";
      // Restarting, stopped or failed: the renter cannot use it, so billing stops now.
      else if (inst && inst.state !== "running") reason = "provider_exited";
      // Locked, or disk or image changed from inside the machine: the rental is not what was sold
      // (a locked machine also refuses to stop). Billing ends now and the machine is removed.
      else if (inst && tampered(job, inst)) {
        reason = "tampered";
        log("compute.tampered", { job: job.id, locked: inst.locked });
      } else if (inst && inst.ssh && JSON.stringify(inst.ssh) !== JSON.stringify(job.ssh))
        await updateSsh(deps.db, job.id, inst.ssh);
    }
    if (!reason) {
      // An extended rental moves the provider-side backstop along with the deadline.
      const backstop = new Date(deadline.getTime() + PROVIDER_STOP_SLACK_MS);
      if (inst && (!job.providerStopAt || job.providerStopAt.getTime() < backstop.getTime() - 60_000)) {
        await deps.provider.setStopAt(job.providerJobId!, backstop);
        await setProviderStopAt(deps.db, job.id, backstop);
        log("compute.backstop_moved", { job: job.id });
      }
      return;
    }
    const billingEnd = end > deadline ? deadline : end;
    // A deadline stop applies only to the length this pass read: an extension may have landed since.
    const stopped = await markStopping(
      deps.db,
      job.id,
      reason,
      billingEnd,
      reason === "deadline" ? job.maxSeconds : undefined,
    );
    if (!stopped) return;
    log("compute.stopping", { job: job.id, reason });
    job = { ...job, status: "stopping", stopReason: reason, billingEndAt: billingEnd };
  }

  if (job.status === "stopping") {
    if (job.providerJobId && job.stopReason !== "provider_lost") {
      // Billing already ended at billing_end_at. If the provider keeps refusing to terminate,
      // close the rental anyway after a grace period: the orphan sweep and the provider-side
      // stop backstop take care of the machine, and the renter's hold is not kept forever.
      await terminateOrGiveUp(deps, job.providerJobId, job.billingEndAt ?? now, TERMINATE_GRACE_MS, now);
    }
    const billed = job.startedAt
      ? billableSeconds(job.startedAt, job.billingEndAt ?? now, job.maxSeconds)
      : 0;
    const charge = chargeFor(billed, job.pricePerHourMicro);
    const done = await finishComputeJob(deps.db, job.id, {
      status: job.startedAt ? "stopped" : "failed",
      reason: job.stopReason ?? "user",
      billedSeconds: billed,
      chargeMicro: charge,
    });
    log("compute.closed", {
      job: job.id,
      reason: done.stopReason,
      billedSeconds: done.billedSeconds,
      chargedMicro: String(done.chargedMicro),
    });
  }
}

function tampered(job: ComputeJob, inst: Instance): boolean {
  if (inst.locked) return true;
  if (inst.diskGb !== null && inst.diskGb !== job.diskGb) return true;
  const image = imageById(job.imageId)?.image;
  return inst.image !== null && image !== undefined && inst.image !== image;
}

async function terminateOrGiveUp(
  deps: ComputeWorkerDeps,
  machineId: string,
  since: Date,
  graceMs: number,
  now: Date,
): Promise<void> {
  try {
    await deps.provider.terminate(machineId);
  } catch (err) {
    if (now.getTime() - since.getTime() < graceMs) throw err; // retried next pass
    (deps.log ?? (() => {}))("compute.terminate_gave_up", {
      machine: machineId,
      error: err instanceof ProviderError ? err.message : "internal",
    });
  }
}

async function launch(deps: ComputeWorkerDeps, job: ComputeJob): Promise<void> {
  const log = deps.log ?? (() => {});
  const image = imageById(job.imageId)!;
  try {
    const { id } = await deps.provider.launch({
      clientRef: job.id,
      gpuTypeId: job.gpuTypeId,
      image: image.image,
      setup: image.setup,
      minCudaVersion: image.minCudaVersion,
      diskGb: job.diskGb,
      sshPublicKey: job.sshPublicKey!,
      stopAt: job.providerStopAt!,
    });
    await setProviderJobId(deps.db, job.id, id);
    log("compute.launched", { job: job.id, attempt: job.launchAttempts });
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    log("compute.launch_error", { job: job.id, attempt: job.launchAttempts, error: err.message });
    // Definite refusals end the rental. Anything else may have created a machine:
    // the next tick looks for it by name before trying again.
    if (err.code === "no_capacity" || err.code === "rejected" || err.code === "unauthorized") {
      await finishComputeJob(deps.db, job.id, {
        status: "failed",
        reason: err.code === "no_capacity" ? "no_capacity" : "launch_failed",
        billedSeconds: 0,
        chargeMicro: 0n,
      });
    }
  }
}

/**
 * Terminate machines with this deployment's prefix that no open rental owns: leftovers of
 * crashed launches, duplicates from retries, or machines of closed rentals.
 */
export async function sweepOrphans(deps: ComputeWorkerDeps): Promise<number> {
  const log = deps.log ?? (() => {});
  const machines = (await deps.provider.list()).filter((m) => m.state !== "terminated");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const refs = [
    ...new Set(machines.map((m) => m.clientRef).filter((r): r is string => r !== null && uuid.test(r))),
  ];
  const jobs = await computeJobsByIds(deps.db, refs);
  let killed = 0;
  for (const m of machines) {
    const job = m.clientRef ? jobs.get(m.clientRef) : undefined;
    const open =
      job &&
      (job.status === "queued" ||
        job.status === "launching" ||
        job.status === "running" ||
        job.status === "stopping");
    // A launching job without a machine id adopts its machine on the next tick: leave it.
    const owned =
      open && (job.providerJobId === m.id || (job.status === "launching" && job.providerJobId === null));
    if (owned) continue;
    try {
      await deps.provider.terminate(m.id);
      killed++;
      log("compute.orphan_terminated", { machine: m.id, job: job?.id ?? null });
    } catch (err) {
      // One stubborn machine must not keep the others running.
      log("compute.orphan_terminate_failed", {
        machine: m.id,
        error: err instanceof ProviderError ? err.message : "internal",
      });
    }
  }
  return killed;
}
