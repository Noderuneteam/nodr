import { WEB_PORT } from "./gate.js";
import { CPU_MACHINE_RE, cpuMachineId } from "./catalog.js";
import {
  DISK_PATH,
  ProviderError,
  STORAGE_DATA_CENTER,
  type Availability,
  type CatalogGpu,
  type ComputeProvider,
  type Instance,
  type InstanceState,
  type LaunchRequest,
  type Volume,
} from "./provider.js";

/**
 * Runpod REST API v2 (https://api.runpod.io/v2). Secure Cloud only, one GPU per machine (or a
 * CPU-only machine for Agent Box),
 * SSH on a published 22/tcp port with the renter's key as the only authorized key.
 *
 * Checked on a live account (2026-12-18): the RUNPOD_API_KEY Runpod puts inside every pod is
 * pod-scoped. Listing pods, creating pods, billing and account reads all answer 403, but it can
 * PATCH its own pod (including `locked: true`, after which DELETE answers 400) and run its actions.
 * So: launch overrides that env var (no key inside the pod), terminate unlocks before deleting,
 * and the worker ends a rental whose machine is locked or has a changed disk or image.
 */
export interface RunpodOptions {
  apiKey: string;
  /** Machine name prefix for this deployment, e.g. "noderune-stg-". */
  prefix: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const ID_RE = /^[a-z0-9]{6,40}$/i;
const MICRO = 1_000_000;

interface RunpodPod {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  startedAt?: unknown;
  locked?: unknown;
  disk?: unknown;
  image?: unknown;
  runtime?: { gpus?: unknown } | null;
  ssh?: { direct?: { host?: unknown; port?: unknown; username?: unknown } | null } | null;
}

const STATES: Record<string, InstanceState> = {
  PROVISIONING: "pending",
  STARTING: "pending",
  RUNNING: "running",
  EXITED: "exited",
  ERROR: "failed",
  TERMINATED: "terminated",
};

/** A number, also when it is sent as text. Number() alone would read null, "" and false as zero. */
const numberOf = (v: unknown): number =>
  typeof v === "number" || (typeof v === "string" && v.trim() !== "") ? Number(v) : NaN;

/** The parts of the provider's catalog we read. Nothing in it is trusted to have the right type. */
interface ProviderGpu {
  id?: unknown;
  name?: unknown;
  secure?: unknown;
  memory?: unknown;
  availability?: unknown;
  price?: { secure?: unknown };
}
interface ProviderCpu {
  id?: unknown;
  ramGbPerVcpu?: unknown;
  price?: { securePerVcpu?: unknown };
  vcpu?: { min?: unknown; max?: unknown };
}

const LEVELS: readonly string[] = ["high", "medium", "low", "none"];
const levelOf = (v: unknown): Availability => {
  const level = String(v ?? "").toLowerCase();
  return LEVELS.includes(level) ? (level as Availability) : "unknown";
};

/** The busiest GPU, in percent. */
function gpuUseOf(gpus: unknown): number | null {
  if (!Array.isArray(gpus) || gpus.length === 0) return null;
  const use = (gpus as ({ util?: unknown } | null)[]).map((g) => numberOf(g?.util));
  return use.every((u) => u >= 0 && u <= 100) ? Math.max(...use) : null;
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export function createRunpodProvider(opts: RunpodOptions): ComputeProvider {
  const base = (opts.baseUrl ?? "https://api.runpod.io/v2").replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const doFetch = opts.fetch ?? fetch;
  if (!opts.apiKey) throw new Error("Runpod API key missing");
  // The prefix goes into a regular expression below: letters, digits and dashes only.
  if (!/^[a-z0-9-]{1,32}$/.test(opts.prefix)) throw new Error("Runpod machine prefix invalid");

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${opts.apiKey}`,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ProviderError((err as Error)?.name === "TimeoutError" ? "timeout" : "unavailable");
    }
    const text = await res.text().catch(() => "");
    return { status: res.status, json: parseJson(text) };
  }

  function fail(status: number, json: unknown): never {
    if (status === 401 || status === 403) throw new ProviderError("unauthorized", status);
    if (status === 429) throw new ProviderError("rate_limited", status);
    if (status >= 500) throw new ProviderError("unavailable", status);
    // 409: usage-tier limit on concurrent GPUs. Capacity errors may also come back as 400/422.
    const detail =
      typeof (json as { detail?: unknown })?.detail === "string" ? (json as { detail: string }).detail : "";
    if (
      status === 409 ||
      /no (longer )?(any )?(instances|machines)|capacity|not enough|unavailable/i.test(detail)
    ) {
      throw new ProviderError("no_capacity", status);
    }
    throw new ProviderError("rejected", status);
  }

  /** GPU machines take one GPU of the type; "cpu:<flavor>:<n>" takes a CPU flavor with n vCPUs. */
  function machine(req: LaunchRequest): Record<string, unknown> {
    const cpu = CPU_MACHINE_RE.exec(req.gpuTypeId);
    if (cpu) return { cpu: { id: cpu[1], vcpuCount: Number(cpu[2]) } };
    if (req.gpuTypeId.startsWith("cpu:")) throw new ProviderError("rejected");
    return {
      gpu: {
        id: req.gpuTypeId,
        count: 1,
        ...(req.minCudaVersion ? { minCudaVersion: req.minCudaVersion } : {}),
      },
    };
  }

  // Only names this deployment made: prefix + job UUID. A shared prefix start ("noderune-st-" vs
  // "noderune-stg-") must never make one deployment adopt or sweep another one's machines.
  const ownName = new RegExp(
    `^${opts.prefix}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`,
  );

  /** Every page of a list. A partial list must never drive adoption or a sweep, so that is an error. */
  async function pages<T>(path: string, key: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const r = await call(
        "GET",
        `${path}?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      if (r.status !== 200) fail(r.status, r.json);
      const j = r.json as {
        [k: string]: unknown;
        pagination?: { hasNextPage?: unknown; nextCursor?: unknown };
      } | null;
      const items = j?.[key];
      if (!Array.isArray(items)) throw new ProviderError("bad_response");
      out.push(...(items as T[]));
      if (j?.pagination?.hasNextPage !== true || typeof j.pagination.nextCursor !== "string") return out;
      cursor = j.pagination.nextCursor;
    }
    throw new ProviderError("bad_response");
  }

  /** Free machines where kept disks are. If that cannot be read, a launch finds out. */
  async function storageStock(): Promise<(id: string) => Availability> {
    const r = await call(
      "GET",
      `/catalog/datacenters/${STORAGE_DATA_CENTER}?include=GPU_AVAILABILITY,CPU_AVAILABILITY`,
    ).catch(() => null);
    const j = r?.status === 200 ? (r.json as { gpuAvailability?: unknown; cpuAvailability?: unknown }) : null;
    if (!j) return () => "unknown";
    const levels = new Map<unknown, Availability>();
    for (const list of [j.gpuAvailability, j.cpuAvailability])
      for (const x of Array.isArray(list)
        ? (list as ({ id?: unknown; availability?: unknown } | null)[])
        : [])
        levels.set(x?.id, levelOf(x?.availability));
    return (id) => levels.get(id) ?? "none";
  }

  function toInstance(p: RunpodPod): Instance {
    if (typeof p.id !== "string" || !ID_RE.test(p.id)) throw new ProviderError("bad_response");
    const name = typeof p.name === "string" ? p.name : "";
    const direct = p.ssh?.direct;
    const ssh =
      direct &&
      typeof direct.host === "string" &&
      Number.isInteger(direct.port) &&
      (direct.port as number) >= 1 &&
      (direct.port as number) <= 65535 &&
      typeof direct.username === "string"
        ? { host: direct.host, port: direct.port as number, username: direct.username }
        : null;
    const started = typeof p.startedAt === "string" ? new Date(p.startedAt) : null;
    return {
      id: p.id,
      clientRef: ownName.exec(name)?.[1] ?? null,
      state: STATES[String(p.status)] ?? "failed",
      startedAt: started && !Number.isNaN(started.getTime()) ? started : null,
      ssh,
      locked: p.locked === true,
      diskGb: Number.isInteger(p.disk) ? (p.disk as number) : null,
      image: typeof p.image === "string" ? p.image : null,
      gpuUse: gpuUseOf(p.runtime?.gpus),
    };
  }

  return {
    name: "runpod",

    async catalog(): Promise<CatalogGpu[]> {
      const [r, c, nearDisks] = await Promise.all([
        call("GET", "/catalog/gpus?product=POD&include=AVAILABILITY&cloud=SECURE"),
        call("GET", "/catalog/cpus"),
        storageStock(),
      ]);
      if (r.status !== 200) fail(r.status, r.json);
      if (c.status !== 200) fail(c.status, c.json);
      const gpus = (r.json as { gpus?: unknown })?.gpus;
      if (!Array.isArray(gpus)) throw new ProviderError("bad_response");
      const out: CatalogGpu[] = [];
      for (const g of gpus as (ProviderGpu | null)[]) {
        const price = numberOf(g?.price?.secure);
        if (typeof g?.id !== "string" || g.secure !== true || !Number.isFinite(price) || price <= 0) continue;
        out.push({
          gpuTypeId: g.id,
          name: typeof g.name === "string" ? g.name.slice(0, 80) : g.id,
          memoryGb: Number.isInteger(g.memory) ? Number(g.memory) : 0,
          costPerHourMicro: BigInt(Math.round(price * MICRO)),
          availability: levelOf(g.availability),
          diskAvailability: nearDisks(g.id),
        });
      }
      // CPU machines (Agent Box): priced per vCPU; offered in the sizes Noderune lists.
      const cpus = (c.json as { cpus?: unknown })?.cpus;
      if (!Array.isArray(cpus)) throw new ProviderError("bad_response");
      for (const f of cpus as (ProviderCpu | null)[]) {
        const perVcpu = numberOf(f?.price?.securePerVcpu);
        if (
          typeof f?.id !== "string" ||
          !/^[a-z0-9]{2,16}$/.test(f.id) ||
          !Number.isFinite(perVcpu) ||
          perVcpu <= 0
        )
          continue;
        const min = Number(f?.vcpu?.min ?? 2);
        const max = Number(f?.vcpu?.max ?? 32);
        const ramPerVcpu = Number.isFinite(Number(f.ramGbPerVcpu)) ? Number(f.ramGbPerVcpu) : 0;
        for (const n of [2, 4, 8, 16, 32]) {
          if (n < min || n > max) continue;
          out.push({
            gpuTypeId: cpuMachineId(f.id, n),
            name: `${n} vCPU, ${n * ramPerVcpu} GB RAM`,
            memoryGb: n * ramPerVcpu,
            costPerHourMicro: BigInt(Math.round(perVcpu * n * MICRO)),
            availability: "unknown",
            diskAvailability: nearDisks(f.id),
          });
        }
      }
      return out;
    },

    async launch(req: LaunchRequest) {
      const name = `${opts.prefix}${req.clientRef}`;
      const body = {
        name,
        image: req.image,
        ...(req.setup ? { cmd: ["bash", "-c", req.setup] } : {}),
        ...machine(req),
        cloud: "SECURE",
        disk: req.diskGb,
        ...(req.volume
          ? {
              mounts: { network: [{ volumeId: req.volume.id, path: DISK_PATH }] },
              dataCenterIds: [req.volume.dataCenter],
            }
          : {}),
        ports: ["22/tcp", ...(req.webToken ? [`${WEB_PORT}/http`] : [])],
        // Runpod puts a key in every pod that may PATCH and stop that pod. Overriding it leaves the
        // renter (root inside the pod) with no provider key at all (checked live, 2026-12-18).
        env: {
          ...(req.sshPublicKey ? { PUBLIC_KEY: req.sshPublicKey } : {}),
          ...(req.webToken ? { NODERUNE_TOKEN: req.webToken } : {}),
          RUNPOD_API_KEY: "disabled",
        },
        stopAt: req.stopAt.toISOString(),
      };
      // Same key + same body after a lost response returns the pod created the first time.
      const r = await call("POST", "/pods", body, { "idempotency-key": name });
      if (r.status !== 201 && r.status !== 200) {
        // 202 means "queued": no capacity now, but the queue may deploy it later. Cancel it (and
        // terminate a pod it already made) so it never runs unbilled. If that fails, the error is
        // not final: the next pass looks for the machine and tries again.
        if (r.status === 202) {
          const q = r.json as { id?: unknown; podId?: unknown } | null;
          if (typeof q?.id !== "string" || !ID_RE.test(q.id)) throw new ProviderError("unavailable", 202);
          const c = await call("DELETE", `/queued-pods/${q.id}`);
          if (c.status !== 204 && c.status !== 200 && c.status !== 404)
            throw new ProviderError("unavailable", 202);
          if (typeof q.podId === "string" && ID_RE.test(q.podId)) {
            const t = await call("DELETE", `/pods/${q.podId}`);
            if (t.status !== 204 && t.status !== 200 && t.status !== 404)
              throw new ProviderError("unavailable", 202);
          }
          throw new ProviderError("no_capacity", 202);
        }
        fail(r.status, r.json);
      }
      const id = (r.json as { id?: unknown })?.id;
      if (typeof id !== "string" || !ID_RE.test(id)) throw new ProviderError("bad_response");
      return { id };
    },

    async get(id: string) {
      if (!ID_RE.test(id)) return null;
      const r = await call("GET", `/pods/${id}`);
      if (r.status === 404) return null;
      if (r.status !== 200) fail(r.status, r.json);
      return toInstance(r.json as RunpodPod);
    },

    async list() {
      const pods = await pages<RunpodPod>("/pods", "pods");
      return pods.filter((p) => typeof p?.name === "string" && ownName.test(p.name)).map(toInstance);
    },

    async terminate(id: string) {
      if (!ID_RE.test(id)) return;
      let r = await call("DELETE", `/pods/${id}`);
      if (r.status === 400 || r.status === 409) {
        // The renter can lock the pod from inside it (Runpod's pod-scoped key may PATCH its own pod),
        // and a locked pod refuses DELETE. The account key can always unlock it: do that, then delete.
        const u = await call("PATCH", `/pods/${id}`, { locked: false });
        if (u.status === 404) return;
        if (u.status !== 200) fail(u.status, u.json);
        r = await call("DELETE", `/pods/${id}`);
      }
      if (r.status === 204 || r.status === 200 || r.status === 404) return;
      fail(r.status, r.json);
    },

    async setStopAt(id: string, at: Date) {
      if (!ID_RE.test(id)) throw new ProviderError("rejected");
      const r = await call("PATCH", `/pods/${id}`, { stopAt: at.toISOString() });
      if (r.status !== 200) fail(r.status, r.json);
    },

    async createVolume(req) {
      const r = await call("POST", "/network-volumes", {
        name: `${opts.prefix}${req.clientRef}`,
        size: req.sizeGb,
        dataCenter: req.dataCenter,
        type: "STANDARD",
      });
      if (r.status !== 201 && r.status !== 200) fail(r.status, r.json);
      const id = (r.json as { id?: unknown })?.id;
      if (typeof id !== "string" || !ID_RE.test(id)) throw new ProviderError("bad_response");
      return { id };
    },

    async listVolumes() {
      const out: Volume[] = [];
      for (const v of await pages<{ id?: unknown; name?: unknown }>("/network-volumes", "networkVolumes")) {
        const ref = typeof v?.name === "string" ? ownName.exec(v.name)?.[1] : undefined;
        if (!ref) continue;
        if (typeof v.id !== "string" || !ID_RE.test(v.id)) throw new ProviderError("bad_response");
        out.push({ id: v.id, clientRef: ref });
      }
      return out;
    },

    async deleteVolume(id: string) {
      if (!ID_RE.test(id)) return;
      const r = await call("DELETE", `/network-volumes/${id}`);
      if (r.status === 204 || r.status === 200 || r.status === 404) return;
      fail(r.status, r.json);
    },

    async balanceMicro() {
      const r = await call("GET", "/billing/balance");
      if (r.status !== 200) fail(r.status, r.json);
      const amount = numberOf((r.json as { balanceAmount?: unknown })?.balanceAmount);
      if (!Number.isFinite(amount)) throw new ProviderError("bad_response");
      return BigInt(Math.floor(amount * MICRO));
    },
  };
}
