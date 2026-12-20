/**
 * What renters can pick. Only listed machine types and images can be launched, so a renter
 * can never start an arbitrary (or arbitrarily expensive) machine on Noderune's account.
 */

import { COMFYUI, FINE_TUNE, JUPYTER, RUN_SCRIPT, TRANSCRIBE } from "./gpu-apps.js";
import { AGENT_WALLET, CODING_AGENTS, LOCAL_MODEL, OPENCLAW, TASK_BOARD } from "./setups.js";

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
  /** What it is for, in a sentence. Only for ready-made setups. */
  about?: string;
  /** Start command that installs the setup. Without one the image starts as it is. */
  setup?: string;
  /** Port of a page or API that listens inside the machine only. Renters reach it through SSH. */
  innerPort?: number;
  /** It opens in the browser through the rental's secret link. An SSH key is then optional. */
  web?: boolean;
  /** Smallest GPU memory it was tried with, in GB. */
  minMemoryGb?: number;
}

const UBUNTU = "runpod/base:3.1.0-ubuntu2404";
const PYTORCH = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";

/** Runpod's official images: they start sshd from PUBLIC_KEY and nothing else listens. */
export const IMAGES: readonly ImageDef[] = [
  {
    id: "coding-agents",
    kind: "cpu",
    label: "Claude Code, Codex and OpenCode",
    about: "Coding agents that keep working with your laptop closed. You sign in with your own account.",
    image: UBUNTU,
    minCudaVersion: null,
    setup: CODING_AGENTS,
  },
  {
    id: "agent-wallet",
    kind: "cpu",
    label: "Coding agent with its own wallet",
    about: "Claude Code and Codex that can pay from a wallet you own, inside limits you set.",
    image: UBUNTU,
    minCudaVersion: null,
    setup: AGENT_WALLET,
  },
  {
    id: "task-board",
    kind: "cpu",
    label: "Task board for a coding agent",
    about:
      "Write down tasks, close your laptop, and look through the changes later. The AI is paid from your balance.",
    image: UBUNTU,
    minCudaVersion: null,
    setup: TASK_BOARD,
    innerPort: 8720,
  },
  {
    id: "openclaw",
    kind: "cpu",
    label: "OpenClaw",
    about: "A personal assistant that answers in your chat apps. You bring the model account.",
    image: UBUNTU,
    minCudaVersion: null,
    setup: OPENCLAW,
    innerPort: 18789,
  },
  {
    id: "comfyui",
    kind: "gpu",
    label: "ComfyUI",
    about: "Make images in the browser. Z-Image Turbo is already on it.",
    image: PYTORCH,
    minCudaVersion: "12.8",
    setup: COMFYUI,
    web: true,
    minMemoryGb: 24,
  },
  {
    id: "transcribe",
    kind: "gpu",
    label: "Speech to text",
    about: "Upload audio or video, get the text and subtitles.",
    image: PYTORCH,
    minCudaVersion: "12.8",
    setup: TRANSCRIBE,
    web: true,
    minMemoryGb: 16,
  },
  {
    id: "fine-tune",
    kind: "gpu",
    label: "Train a model on your examples",
    about: "Upload questions with the answers you want. You get a LoRA for Qwen3 4B.",
    image: PYTORCH,
    minCudaVersion: "12.8",
    setup: FINE_TUNE,
    web: true,
    minMemoryGb: 24,
  },
  {
    id: "run-script",
    kind: "gpu",
    label: "Run a Python script",
    about: "Upload a script and its files, take the results. PyTorch is installed.",
    image: PYTORCH,
    minCudaVersion: "12.8",
    setup: RUN_SCRIPT,
    web: true,
  },
  {
    id: "jupyter",
    kind: "gpu",
    label: "Jupyter",
    about: "Notebooks in the browser, with PyTorch and CUDA.",
    image: PYTORCH,
    minCudaVersion: "12.8",
    setup: JUPYTER,
    web: true,
  },
  {
    id: "local-model",
    kind: "gpu",
    label: "Your own AI model (gpt-oss 20B)",
    about: "An open model that answers on this machine alone. The download is 14 GB.",
    image: PYTORCH,
    minCudaVersion: "12.8",
    setup: LOCAL_MODEL,
    innerPort: 11434,
  },
  {
    id: "pytorch-2.8",
    kind: "gpu",
    label: "PyTorch 2.8, CUDA 12.8, Ubuntu 24.04",
    image: PYTORCH,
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
    label: "Ubuntu 24.04",
    image: UBUNTU,
    minCudaVersion: null,
  },
];

export const offerById = (id: string) => OFFERS.find((o) => o.id === id);
export const imageById = (id: string) => IMAGES.find((i) => i.id === id);
