import { useCallback, useEffect, useRef, useState } from "react";
import { refreshAccount } from "../scripts/account";
import type { Offers } from "../scripts/live";
import { headsUpOn, useHeadsUp } from "./heads-up";
import { cents, dollars, micro } from "./money";
import { usePolling } from "./polling";
import { api, ApiError, say, useAccount } from "./session";

export interface Image {
  id: string;
  kind: string;
  label: string;
  /** Set for ready-made setups only. */
  about: string | null;
  /** A page or API inside the machine, reached through SSH. */
  innerPort: number | null;
  /** Opens in the browser through the rental's own link. */
  web: boolean;
  minMemoryGb: number | null;
}
export interface Market extends Offers {
  maxTotalMinutes: number;
  test: boolean;
  offers: (Offers["offers"][number] & { diskAvailability: string })[];
  disks: {
    open: boolean;
    pricePerGbDayUsd: string;
    minGb: number;
    maxGb: number;
    perAccount: number;
    graceDays: number;
    path: string;
  };
  images: Image[];
}
export interface Job {
  id: string;
  status: "queued" | "launching" | "running" | "stopping" | "stopped" | "failed";
  offerId: string;
  imageId: string;
  minutes: number;
  pricePerHourUsd: string;
  /** A week at one price, not by the minute. Shown on the agents page. */
  seat: boolean;
  reservedUsd: string;
  createdAt: string;
  startedAt: string | null;
  endsAt: string | null;
  stopRequested: boolean;
  stopReason: string | null;
  ssh: { command: string } | null;
  webUrl: string | null;
  diskId: string | null;
  idleStopMinutes: number | null;
  idleSince: string | null;
  billedSeconds: number | null;
  chargedUsd: string | null;
}
export interface Disk {
  id: string;
  name: string;
  sizeGb: number;
  status: "creating" | "ready" | "deleting" | "deleted" | "failed";
  endReason: "user" | "unpaid" | "create_failed" | null;
  pricePerDayUsd: string;
  paidUntil: string | null;
  removedAfter: string | null;
  createdAt: string;
  jobId: string | null;
}

export const OPEN_RENTAL = ["queued", "launching", "running", "stopping"];
export const diskPay = (d: Disk) => ({ paid: d.paidUntil !== null && Date.parse(d.paidUntil) > Date.now() });

const ERRORS: Record<string, string> = {
  compute_restricted: "Rentals are still in closed testing, and your wallet is not on the list yet.",
  compute_unavailable: "No machines can be rented right now. Try again later.",
  capacity_limit: "We’re at our limit for now. Try a smaller machine or a shorter time.",
  open_job_exists: "You already have a machine. Stop it first, then start another.",
  no_capacity: "None of these are free right now. Pick another one or come back in a while.",
  no_capacity_near_disk:
    "None of these are free where your disk is. Pick another one, or leave the disk out.",
  gpu_too_small: "This program needs a GPU with more memory.",
  unknown_offer: "This machine was just taken off the list. Pick another one.",
  not_running: "It isn’t running any more.",
  too_late: "It’s about to end, so it can’t be extended any more.",
  max_length: "That would make it longer than one rental may be.",
  unknown_disk: "This disk is gone.",
  disk_in_use: "A machine is using this disk. Stop the machine first.",
  disk_not_ready: "This disk isn’t ready yet. Give it a minute.",
  disk_unpaid: "This disk isn’t paid for. Add money first, and it works again within a minute.",
  disk_too_many: "You already have as many disks as one account can have.",
  disk_full: "We’re out of disk space for now. Try a smaller one.",
};
export const problemOf = (err: unknown): string => {
  if (err instanceof ApiError && err.code === "insufficient_credit")
    return `This needs ${dollars(cents(micro(String(err.data["neededUsd"]))))} set aside, and you have ${dollars(cents(micro(String(err.data["availableUsd"])), true))}. Add money or choose less.`;
  if (err instanceof ApiError && err.code === "invalid_ssh_key")
    return `That isn’t a key we can use: ${String(err.data["detail"])}. Paste the whole line from the .pub file.`;
  return say(err, ERRORS);
};

export interface Rentals {
  market: Market | null;
  jobs: Job[];
  disks: Disk[];
  /** The rental that is open now. */
  mine: Job | undefined;
  /** Everything that can be read has been read once. */
  ready: boolean;
  problem: string | null;
  read: () => Promise<void>;
}

/** Offers for everyone, and the rentals and disks of whoever is signed in. */
export function useRentals(): Rentals {
  const { signedIn, address } = useAccount();
  const [market, setMarket] = useState<Market | null>(null);
  const [own, setOwn] = useState<{ of: string; jobs: Job[]; disks: Disk[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const who = signedIn && address ? address : null;
  const now = useRef(who);
  now.current = who;
  const known = useRef(0);

  const read = useCallback(async () => {
    try {
      // The list of machines changes slowly. A rental under way is asked about again and again.
      const [m, jobs, disks] = await Promise.all([
        Date.now() - known.current < 5 * 60_000 ? null : api<Market>("compute/offers"),
        who ? api<{ jobs: Job[] }>("compute/jobs") : null,
        who ? api<{ disks: Disk[] }>("compute/disks") : null,
      ]);
      if (now.current !== who) return;
      if (m) {
        known.current = Date.now();
        setMarket(m);
      }
      setOwn(who && jobs && disks ? { of: who, jobs: jobs.jobs, disks: disks.disks } : null);
      setProblem(null);
    } catch (err) {
      if (now.current === who) setProblem(say(err));
    }
  }, [who]);
  useEffect(() => void read(), [read]);

  const mineNow = own?.of === who ? own : null;
  const jobs = (mineNow?.jobs ?? []).filter((j) => !j.seat);
  const disks = mineNow?.disks ?? [];
  const mine = jobs.find((j) => OPEN_RENTAL.includes(j.status));
  const status = mine?.status;
  const was = useRef(status);
  useEffect(() => {
    // Money moved when a rental started or ended.
    if (was.current !== status) refreshAccount();
    was.current = status;
  }, [status]);
  const moving =
    (status && (status !== "running" || mine?.stopRequested)) ||
    disks.some((d) => d.status === "creating" || d.status === "deleting");
  const starting = status === "queued" || status === "launching";
  // Whoever waits for a machine looks at another tab meanwhile.
  usePolling(read, moving ? 5_000 : status ? 15_000 : null, () => starting || headsUpOn());
  useHeadsUp(jobs, (j) => market?.images.find((i) => i.id === j.imageId)?.label ?? "It");

  return { market, jobs, disks, mine, ready: market !== null && (!who || mineNow !== null), problem, read };
}
