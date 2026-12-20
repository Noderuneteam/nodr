import { randomBytes } from "node:crypto";
import {
  ProviderError,
  type CatalogGpu,
  type ComputeProvider,
  type Instance,
  type LaunchRequest,
  type Volume,
} from "./provider.js";

/**
 * In-process fake GPU cloud: machines boot after `bootMs`, never run anything, and vanish
 * when the process restarts (which exercises the "provider lost the machine" path).
 * Prices are a hundredth of a cent per hour so a staging drill costs nothing real.
 */
export interface MockOptions {
  now?: () => Date;
  bootMs?: number;
  balanceMicro?: bigint;
}

export interface MockProvider extends ComputeProvider {
  readonly machines: Map<string, MockMachine>;
  readonly volumes: Map<string, Volume & { sizeGb: number }>;
  /** Test hooks: make the next calls fail. */
  failNext: {
    launch?: ProviderError;
    get?: ProviderError;
    terminate?: ProviderError;
    volume?: ProviderError;
  };
  /** Simulate a crash after the provider created the machine but before Noderune saw the reply. */
  loseNextLaunchReply: boolean;
}

export interface MockMachine extends Instance {
  createdAt: Date;
  req: LaunchRequest;
}

export function createMockProvider(opts: MockOptions = {}): MockProvider {
  const now = opts.now ?? (() => new Date());
  const bootMs = opts.bootMs ?? 20_000;
  const machines = new Map<string, MockMachine>();
  const byRef = new Map<string, string>();
  const volumes: MockProvider["volumes"] = new Map();

  const refresh = (m: MockMachine) => {
    if (m.state === "pending" && now().getTime() - m.createdAt.getTime() >= bootMs) {
      m.state = "running";
      m.startedAt = now();
      m.ssh = { host: "203.0.113.10", port: 40_000 + (machines.size % 1000), username: "root" };
    }
    if ((m.state === "pending" || m.state === "running") && now() >= m.req.stopAt) {
      m.state = "exited";
      m.ssh = null;
    }
    return m;
  };
  const copy = (m: MockMachine): Instance => ({
    id: m.id,
    clientRef: m.clientRef,
    state: m.state,
    startedAt: m.startedAt,
    ssh: m.ssh,
    locked: m.locked,
    diskGb: m.diskGb,
    image: m.image,
    gpuUse: m.gpuUse,
  });

  const p: MockProvider = {
    name: "mock",
    machines,
    volumes,
    failNext: {},
    loseNextLaunchReply: false,

    async catalog(): Promise<CatalogGpu[]> {
      return [
        {
          gpuTypeId: "NVIDIA RTX A5000",
          name: "Mock RTX A5000",
          memoryGb: 24,
          costPerHourMicro: 100n,
          availability: "high",
          diskAvailability: "high",
        },
        {
          gpuTypeId: "NVIDIA A100-SXM4-80GB",
          name: "Mock A100 80GB",
          memoryGb: 80,
          costPerHourMicro: 800n,
          availability: "low",
          diskAvailability: "none",
        },
        {
          gpuTypeId: "NVIDIA H100 80GB HBM3",
          name: "Mock H100 80GB",
          memoryGb: 80,
          costPerHourMicro: 1_600n,
          availability: "none",
          diskAvailability: "none",
        },
        {
          gpuTypeId: "cpu:cpu3c:2",
          name: "Mock 2 vCPU",
          memoryGb: 4,
          costPerHourMicro: 30n,
          availability: "unknown",
          diskAvailability: "unknown",
        },
        {
          gpuTypeId: "cpu:cpu3c:4",
          name: "Mock 4 vCPU",
          memoryGb: 8,
          costPerHourMicro: 60n,
          availability: "unknown",
          diskAvailability: "unknown",
        },
      ];
    },

    async launch(req) {
      const f = p.failNext.launch;
      if (f) {
        p.failNext.launch = undefined;
        throw f;
      }
      const existing = byRef.get(req.clientRef);
      if (existing) return { id: existing };
      const id = randomBytes(7).toString("hex");
      machines.set(id, {
        id,
        clientRef: req.clientRef,
        state: "pending",
        startedAt: null,
        ssh: null,
        locked: false,
        diskGb: req.diskGb,
        image: req.image,
        gpuUse: req.gpuTypeId.startsWith("cpu:") ? null : 50,
        createdAt: now(),
        req,
      });
      byRef.set(req.clientRef, id);
      if (p.loseNextLaunchReply) {
        p.loseNextLaunchReply = false;
        throw new ProviderError("timeout");
      }
      return { id };
    },

    async get(id) {
      const f = p.failNext.get;
      if (f) {
        p.failNext.get = undefined;
        throw f;
      }
      const m = machines.get(id);
      return m ? copy(refresh(m)) : null;
    },

    async list() {
      return [...machines.values()].filter((m) => m.state !== "terminated").map((m) => copy(refresh(m)));
    },

    async terminate(id) {
      const f = p.failNext.terminate;
      if (f) {
        p.failNext.terminate = undefined;
        throw f;
      }
      const m = machines.get(id);
      if (m) {
        m.state = "terminated";
        m.ssh = null;
      }
    },

    async setStopAt(id, at) {
      const m = machines.get(id);
      if (!m || m.state === "terminated") throw new ProviderError("rejected", 404);
      m.req = { ...m.req, stopAt: at };
    },

    async createVolume(req) {
      const f = p.failNext.volume;
      p.failNext.volume = undefined;
      if (f && f.code !== "timeout") throw f;
      const id = randomBytes(7).toString("hex");
      volumes.set(id, { id, clientRef: req.clientRef, sizeGb: req.sizeGb });
      // A lost reply: the disk exists, the caller does not know.
      if (f) throw f;
      return { id };
    },

    async listVolumes() {
      return [...volumes.values()].map(({ id, clientRef }) => ({ id, clientRef }));
    },

    async deleteVolume(id) {
      const f = p.failNext.volume;
      p.failNext.volume = undefined;
      if (f) throw f;
      volumes.delete(id);
    },

    async balanceMicro() {
      return opts.balanceMicro ?? 1_000_000_000n;
    },
  };
  return p;
}
