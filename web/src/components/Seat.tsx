import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { cents, dollars, micro } from "../lib/money";
import { usePolling } from "../lib/polling";
import { api, ApiError, say, useAccount } from "../lib/session";
import { connectOrSignIn, refreshAccount } from "../scripts/account";
import { OPEN_RENTAL, type Job } from "../lib/rentals";
import { Machine } from "./Rent";

interface Seats {
  open: boolean;
  total: number;
  taken: number;
  priceUsd: string;
  days: number;
  freeHours: number;
  machine: { name: string; memoryGb: number; diskGb: number } | null;
}

const ERRORS: Record<string, string> = {
  seats_closed: "These machines are not on offer any more.",
  seats_full: "The last one was just taken.",
  seat_used: "You already had yours. There is one for each wallet.",
  open_job_exists: "You already have one.",
  no_capacity: "None is free right now. Come back in a while.",
  compute_unavailable: "None can be started right now. Come back in a while.",
  compute_restricted: "Rentals are in closed testing, and your wallet is not on the list yet.",
};
const problemOf = (err: unknown): string => {
  if (err instanceof ApiError && err.code === "insufficient_credit")
    return `This needs ${dollars(cents(micro(String(err.data["neededUsd"]))))} in your balance, and you have ${dollars(cents(micro(String(err.data["availableUsd"])), true))}.`;
  if (err instanceof ApiError && err.code === "invalid_ssh_key")
    return `That isn’t a key we can use: ${String(err.data["detail"])}. Paste the whole line from the .pub file.`;
  return say(err, ERRORS);
};

/** A machine for a week at one price. Shows nothing while none are on offer, unless someone still has one. */
export default function Seat() {
  const account = useAccount();
  const who = account.signedIn ? account.address : null;
  const [seats, setSeats] = useState<Seats | null>(null);
  const [mine, setMine] = useState<Job | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const asked = useRef<string | null>(null);

  const read = useCallback(async () => {
    asked.current = who;
    const [s, j] = await Promise.all([
      api<Seats>("compute/seats", { anonymous: true }).catch(() => null),
      who ? api<{ jobs: Job[] }>("compute/jobs").catch(() => null) : { jobs: [] },
    ]);
    if (asked.current !== who) return; // someone else signed in meanwhile
    if (s) setSeats(s);
    if (j) setMine(j.jobs.find((x) => x.seat && OPEN_RENTAL.includes(x.status)) ?? null);
  }, [who]);
  useEffect(() => void read(), [read]);
  const status = mine?.status;
  usePolling(read, !status ? null : status === "running" && !mine?.stopRequested ? 30_000 : 5_000);

  if (!seats || (seats.total === 0 && !mine)) return null;
  const price = dollars(cents(micro(seats.priceUsd)));
  const start = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy || !seats.open) return;
    if (!who) return connectOrSignIn();
    if (/PRIVATE KEY/.test(key))
      return setSays(
        "That’s the private half. It was not sent. Paste the .pub file instead, and keep this one to yourself.",
      );
    if (!key.trim()) return setSays("Paste your public SSH key first.");
    setBusy(true);
    setSays(null);
    try {
      await api("compute/seats", { body: { sshPublicKey: key.trim() } });
      setKey("");
      refreshAccount();
    } catch (err) {
      setSays(problemOf(err));
    } finally {
      await read();
      setBusy(false);
    }
  };
  return (
    <section className="stack" id="week">
      <h2>
        A machine for {seats.days} days, for {price}
      </h2>
      {mine ? (
        <Machine
          key={mine.id}
          job={mine}
          name={seats.machine ? `${seats.machine.name}, ${seats.machine.memoryGb} GB RAM` : "Agent machine"}
          image={{
            label: "Claude Code and Codex with the wallet tool",
            about: "",
            innerPort: null,
            web: false,
            kind: "cpu",
          }}
          read={read}
        />
      ) : (
        <form className="bench" onSubmit={start} noValidate>
          <div className="bench-in">
            <p>
              Claude Code and Codex are installed, and both already know how to use your agent wallet. It runs
              day and night for {seats.days} days and keeps your files until it ends.
            </p>
            <label htmlFor="seat-key">Your public SSH key</label>
            <textarea
              id="seat-key"
              className="is-code"
              rows={3}
              value={key}
              spellCheck={false}
              autoComplete="off"
              placeholder="ssh-ed25519 AAAA…"
              onChange={(e) => {
                setKey(e.target.value);
                setSays(null);
              }}
            />
            <p className="aside">
              No key yet? <a href="/docs/machines">It takes one command.</a>
            </p>
          </div>
          <div className="bench-out">
            <p className="cost-paid">{price}</p>
            <p>
              from your balance for the whole time. Stop it within {seats.freeHours} hours and it costs
              nothing.
            </p>
            <button type="submit" className="button" aria-disabled={busy || !seats.open}>
              {busy ? "Starting it…" : who ? "Start my machine" : "Sign in to start"}
            </button>
            <p className="aside">
              {seats.taken >= seats.total
                ? `All ${seats.total} are taken.`
                : seats.open
                  ? `${seats.taken} of ${seats.total} are taken. One for each wallet. We pay part of the cost to find out who needs this.`
                  : "None can be started right now. Come back in a while."}
            </p>
            <p className="says" role="status" data-bad="true">
              {says} {says?.startsWith("This needs") && <a href="/account">Add money</a>}
            </p>
          </div>
        </form>
      )}
    </section>
  );
}
