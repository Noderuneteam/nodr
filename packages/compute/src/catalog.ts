/**
 * What renters can pick. Only listed machine types and images can be launched, so a renter
 * can never start an arbitrary (or arbitrarily expensive) machine on Noderune's account.
 */

export type MachineKind = "gpu" | "cpu";

export interface OfferDef {
  /** Noderune's offer id (stable, used in the API). */
  id: string;
  kind: MachineKind;
  /** Provider machine type id (see CatalogGpu.gpuTypeId). */
  gpuTypeId: string;
  /** Container disk for this offer; defaults to COMPUTE_DISK_GB. CPU disks are capped per vCPU. */
  diskGb?: number;
}

/** Machine type id for a CPU-only machine. */
export const cpuMachineId = (flavor: string, vcpus: number) => `cpu:${flavor}:${vcpus}`;
export const CPU_MACHINE_RE = /^cpu:([a-z0-9]{2,16}):(2|4|8|16|32)$/;

/** Runpod Secure Cloud GPU types, cheapest first. Prices come live from the provider catalog. */
export const OFFERS: readonly OfferDef[] = [
  { id: "rtx-a5000", kind: "gpu", gpuTypeId: "NVIDIA RTX A5000" },
  { id: "rtx-pro-4000", kind: "gpu", gpuTypeId: "NVIDIA RTX PRO 4000 Blackwell" },
  { id: "a40", kind: "gpu", gpuTypeId: "NVIDIA A40" },
  { id: "rtx-4090", kind: "gpu", gpuTypeId: "NVIDIA GeForce RTX 4090" },
  { id: "l40s", kind: "gpu", gpuTypeId: "NVIDIA L40S" },
  { id: "rtx-5090", kind: "gpu", gpuTypeId: "NVIDIA GeForce RTX 5090" },
  { id: "a100-80gb", kind: "gpu", gpuTypeId: "NVIDIA A100-SXM4-80GB" },
  { id: "rtx-pro-6000", kind: "gpu", gpuTypeId: "NVIDIA RTX PRO 6000 Blackwell Server Edition" },
  { id: "h100-80gb", kind: "gpu", gpuTypeId: "NVIDIA H100 80GB HBM3" },
  // Agent Box: CPU machines that keep a coding agent running while the renter's laptop is closed.
  // Runpod caps container disk at 10 GB per vCPU on CPU machines.
  { id: "box-2", kind: "cpu", gpuTypeId: cpuMachineId("cpu3c", 2), diskGb: 20 },
  { id: "box-4", kind: "cpu", gpuTypeId: cpuMachineId("cpu3c", 4), diskGb: 40 },
  { id: "box-8", kind: "cpu", gpuTypeId: cpuMachineId("cpu3c", 8), diskGb: 50 },
];

export interface ImageDef {
  id: string;
  kind: MachineKind;
  label: string;
  image: string;
  /** Lowest host CUDA version the image needs (GPU images only). */
  minCudaVersion: string | null;
}

/** Runpod's official images: they start sshd from PUBLIC_KEY and nothing else listens. */
export const IMAGES: readonly ImageDef[] = [
  {
    id: "pytorch-2.8",
    kind: "gpu",
    label: "PyTorch 2.8, CUDA 12.8, Ubuntu 24.04",
    image: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
    minCudaVersion: "12.8",
  },
  {
    id: "cuda-13.2",
    kind: "gpu",
    label: "CUDA 13.2, Ubuntu 24.04",
    image: "runpod/base:3.1.0-cuda1320-ubuntu2404",
    minCudaVersion: "13.2",
  },
  {
    id: "ubuntu-24.04",
    kind: "cpu",
    label: "Ubuntu 24.04 (Agent Box)",
    image: "runpod/base:3.1.0-ubuntu2404",
    minCudaVersion: null,
  },
];

export const offerById = (id: string) => OFFERS.find((o) => o.id === id);
export const imageById = (id: string) => IMAGES.find((i) => i.id === id);
