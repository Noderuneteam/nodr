/**
 * A compute cloud Noderune rents machines (GPU, or CPU for Agent Box) from. Noderune is the provider's customer: every
 * machine runs on Noderune's account, and users pay Noderune from prepaid credit.
 *
 * Implementations must be safe to call again after a lost response:
 * - launch() with the same clientRef must not start a second machine,
 * - terminate() of a machine that is already gone succeeds.
 */
export interface ComputeProvider {
  readonly name: string;
  /** Machine types the provider rents out now, at its list price. */
  catalog(): Promise<CatalogGpu[]>;
  launch(req: LaunchRequest): Promise<{ id: string }>;
  /** null when the provider no longer knows the machine. */
  get(id: string): Promise<Instance | null>;
  /** Every machine this deployment launched (matched by name prefix), for the orphan sweep. */
  list(): Promise<Instance[]>;
  terminate(id: string): Promise<void>;
  /** Move the provider-side automatic stop of a running machine (rental extended). */
  setStopAt(id: string, at: Date): Promise<void>;
  /** Make a disk that outlives machines. Not safe to repeat blindly: look in listVolumes() first. */
  createVolume(req: VolumeRequest): Promise<{ id: string }>;
  /** Every disk this deployment made. */
  listVolumes(): Promise<Volume[]>;
  /** Remove a disk and everything on it. One that is already gone succeeds. */
  deleteVolume(id: string): Promise<void>;
  /** Prepaid balance left on Noderune's provider account, in micro-USD. */
  balanceMicro(): Promise<bigint>;
}

export interface CatalogGpu {
  /**
   * Machine type id passed back to launch(): the provider's GPU type id, or
   * "cpu:<flavor>:<vcpus>" for a CPU-only machine (Agent Box).
   */
  gpuTypeId: string;
  name: string;
  /** GPU memory, or system RAM for CPU machines. */
  memoryGb: number;
  /** Provider list price for the whole machine, micro-USD per hour. */
  costPerHourMicro: bigint;
  /** "none" means the provider has no free machine of this type right now. */
  availability: Availability;
  /** Free machines of this type in STORAGE_DATA_CENTER, the only place where kept disks can be used. */
  diskAvailability: Availability;
}

export type Availability = "high" | "medium" | "low" | "none" | "unknown";

/** Where kept disks are. It has the widest choice of GPUs and CPU machines together with network storage. */
export const STORAGE_DATA_CENTER = "EU-RO-1";
/** Folder of a kept disk on the machine. */
export const DISK_PATH = "/workspace";

export interface VolumeRequest {
  /** Noderune's disk id. Names the volume. */
  clientRef: string;
  sizeGb: number;
  dataCenter: string;
}

export interface Volume {
  id: string;
  clientRef: string;
}

export interface LaunchRequest {
  /** Noderune's job id. Names the machine and makes the launch idempotent. */
  clientRef: string;
  gpuTypeId: string;
  image: string;
  /** Lowest host CUDA version the image runs on, e.g. "12.8". */
  minCudaVersion: string | null;
  diskGb: number;
  /** Shell script that replaces the image's start command. Comes from the catalog, never from a renter. */
  setup?: string;
  /** The renter's SSH public key, the only key that can log in. Null: nobody can. */
  sshPublicKey: string | null;
  /** Publish the machine's web address, behind this secret. */
  webToken?: string;
  /** Kept disk to attach at DISK_PATH. The machine then starts where the disk is. */
  volume?: { id: string; dataCenter: string };
  /** Provider-side stop time: a backstop if Noderune's worker is down. */
  stopAt: Date;
}

export type InstanceState = "pending" | "running" | "exited" | "failed" | "terminated";

export interface Instance {
  id: string;
  /** clientRef recovered from the machine name; null for machines this deployment did not launch. */
  clientRef: string | null;
  state: InstanceState;
  startedAt: Date | null;
  ssh: { host: string; port: number; username: string } | null;
  /**
   * What the machine runs now. The renter has root and the provider's pod-scoped key, so they can
   * lock the machine or change its disk or image: the worker compares these with the rental.
   */
  locked: boolean;
  diskGb: number | null;
  image: string | null;
  /** Use of the busiest GPU in percent. Null when the machine has none or the provider did not say. */
  gpuUse: number | null;
}

/** Provider failure. The message never contains credentials or response bodies. */
export class ProviderError extends Error {
  constructor(
    readonly code:
      | "unauthorized"
      | "no_capacity"
      | "rejected"
      | "rate_limited"
      | "unavailable"
      | "bad_response"
      | "timeout",
    readonly status?: number,
  ) {
    super(status ? `${code} (${status})` : code);
  }
}
