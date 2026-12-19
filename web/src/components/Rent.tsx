import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { reservationFor } from "../../../packages/compute/src/pricing";
import { cents, dollars, micro, span, when } from "../lib/money";
import { usePolling } from "../lib/polling";
import { api, ApiError, say, useAccount } from "../lib/session";
import { refreshAccount } from "../scripts/account";
import { offerName, type Offers } from "../scripts/live";
import Gate from "./Gate";

interface Market extends Offers {
  maxTotalMinutes: number;
  test: boolean;
  images: {
    id: string;
    kind: string;
    label: string;
    /** Set for ready-made setups only. */
    about: string | null;
    /** A page or API inside the machine, reached through SSH. */
    innerPort: number | null;
  }[];
}
interface Job {
  id: string;
  status: "queued" | "launching" | "running" | "stopping" | "stopped" | "failed";
  offerId: string;
  imageId: string;
  minutes: number;
  pricePerHourUsd: string;
  reservedUsd: string;
  createdAt: string;
  startedAt: string | null;
  endsAt: string | null;
  stopRequested: boolean;
  stopReason: string | null;
  ssh: { command: string } | null;
  billedSeconds: number | null;
  chargedUsd: string | null;
}
const OPEN = ["queued", "launching", "running", "stopping"];
const WHY: Record<string, string> = {
  user: "You stopped it",
  deadline: "Its time was up",
  provider_exited: "It shut itself down",
  provider_lost: "The machine was lost",
  launch_failed: "It did not start, so it cost nothing",
  no_capacity: "None was free, so it cost nothing",
  boot_timeout: "It took too long to start, so it cost nothing",
  disabled: "Rentals were paused",
  capital: "We had no room for it, so it cost nothing",
  tampered: "It was changed from outside and shut down",
};
const ERRORS: Record<string, string> = {
  compute_restricted: "Rentals are still in closed testing, and your wallet is not on the list yet.",
  compute_unavailable: "No machines can be rented right now. Try again later.",
  capacity_limit: "We’re at our limit for now. Try a smaller machine or a shorter time.",
  open_job_exists: "You already have a machine. Stop it first, then start another.",
  no_capacity: "None of these are free right now. Pick another one or come back in a while.",
  unknown_offer: "This machine was just taken off the list. Pick another one.",
  not_running: "It isn’t running any more.",
  too_late: "It’s about to end, so it can’t be extended any more.",
  max_length: "That would make it longer than one rental may be.",
};
const problemOf = (err: unknown): string => {
  if (err instanceof ApiError && err.code === "insufficient_credit")
    return `This needs ${dollars(cents(micro(String(err.data["neededUsd"]))))} set aside, and you have ${dollars(cents(micro(String(err.data["availableUsd"])), true))}. Add money or pick a shorter time.`;
  if (err instanceof ApiError && err.code === "invalid_ssh_key")
    return `That isn’t a key we can use: ${String(err.data["detail"])}. Paste the whole line from the .pub file.`;
  return say(err, ERRORS);
};

/** The same login, used to open a port of the machine on the renter's own computer. */
const tunnel = (ssh: string, port: number) => ssh.replace(/^ssh /, `ssh -N -L ${port}:127.0.0.1:${port} `);

const EXAMPLE = (
  <>
    <p className="finding-word">2 vCPU, 4 GB RAM</p>
    <code className="codebox">ssh -p 40022 root@203.0.113.7</code>
    <dl className="expect">
      <dt>Length</dt>
      <dd>4 hours</dd>
      <dt>The most it can cost</dt>
      <dd>$0.33</dd>
      <dt>Afterwards</dt>
      <dd>Switches itself off</dd>
    </dl>
  </>
);

export default function Rent() {
  const { address } = useAccount();
  return (
    <Gate
      why="Choose what it should run and for how long, paste your SSH key, and log in a few minutes later."
      example={EXAMPLE}
    >
      <Desk key={address} />
    </Gate>
  );
}

function Desk() {
  const [desk, setDesk] = useState<{ market: Market; jobs: Job[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const known = useRef<Market | null>(null);
  const read = useCallback(async () => {
    try {
      // The list of machines is asked for once. A rental under way is asked about again and again.
      const [r, market] = await Promise.all([
        api<{ jobs: Job[] }>("compute/jobs"),
        known.current ?? api<Market>("compute/offers"),
      ]);
      if (!alive.current) return;
      known.current = market;
      setDesk({ market, jobs: r.jobs });
      setProblem(null);
    } catch (err) {
      if (alive.current) setProblem(say(err));
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => void (alive.current = false);
  }, [read]);
  const mine = desk?.jobs.find((j) => OPEN.includes(j.status));
  const status = mine?.status;
  const was = useRef(status);
  useEffect(() => {
    // Money moved when a rental started or ended.
    if (was.current !== status) refreshAccount();
    was.current = status;
  }, [status]);
  usePolling(read, !status ? null : status === "running" ? 15_000 : 5_000);

  if (!desk)
    return problem ? (
      <div className="gate" role="status">
        <p className="gate-why">{problem}</p>
        <button type="button" className="button" onClick={() => void read()}>
          Try again
        </button>
      </div>
    ) : (
      <p className="bench-idle" role="status">
        Looking for machines…
      </p>
    );
  const { market, jobs } = desk;
  const past = jobs.filter((j) => !OPEN.includes(j.status));
  const label = (j: Job) => {
    const o = market.offers.find((x) => x.id === j.offerId);
    return o ? offerName(o) : j.offerId;
  };
  return (
    <>
      {problem && (
        <p className="says" data-bad="true" role="status">
          This may be out of date. {problem}
        </p>
      )}
      {mine ? (
        <Mine key={mine.id} job={mine} name={label(mine)} market={market} read={read} />
      ) : market.enabled && market.offers.length > 0 ? (
        <Order market={market} read={read} />
      ) : (
        <p className="bench-idle">No machines can be rented right now. Try again later.</p>
      )}
      {past.length > 0 && (
        <details className="past">
          <summary>Earlier rentals</summary>
          <ul>
            {past.map((j) => (
              <li key={j.id}>
                <span>{when(j.createdAt)}</span>
                <p>
                  {label(j)}. {WHY[j.stopReason ?? ""] ?? "It ended"}.
                </p>
                <strong>{dollars(cents(micro(j.chargedUsd ?? "0")))}</strong>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function Order({ market, read }: { market: Market; read: () => Promise<void> }) {
  const images = market.images.filter((i) => market.offers.some((o) => o.kind === i.kind));
  const [image, setImage] = useState("");
  const [id, setId] = useState("");
  const [wanted, setWanted] = useState(60);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const img = images.find((i) => i.id === image) ?? images[0]!;
  const fitting = market.offers.filter((o) => o.kind === img.kind);
  const offer =
    fitting.find((o) => o.id === id) ?? fitting.find((o) => o.availability !== "none") ?? fitting[0]!;
  const [off, setOff] = useState(0);
  useEffect(() => {
    let here = true;
    api<{ token: { discountGpuPercent: number } | null }>("perks").then(
      (p) => here && setOff(p.token?.discountGpuPercent ?? 0),
      () => undefined,
    );
    return () => {
      here = false;
    };
  }, []);
  const minutes = Math.min(wanted, market.maxMinutes);
  const held = reservationFor(minutes * 60, micro(offer.pricePerHourUsd));
  const start = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    if (/PRIVATE KEY/.test(key))
      return setSays(
        "That’s the private half. It was not sent. Paste the .pub file instead, and keep this one to yourself.",
      );
    if (!key.trim()) return setSays("Paste your public SSH key first.");
    setBusy(true);
    setSays(null);
    try {
      await api("compute/jobs", {
        body: { offerId: offer.id, imageId: img.id, minutes, sshPublicKey: key.trim() },
      });
      await read();
    } catch (err) {
      setSays(problemOf(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="bench" onSubmit={start} noValidate>
      <div className="bench-in">
        {market.access === "admins" && (
          <p className="status-note">
            Rentals are in closed testing. Only invited wallets can start one; the prices are real.
          </p>
        )}
        <label htmlFor="r-i">What should it run?</label>
        <select
          id="r-i"
          value={img.id}
          aria-describedby="r-about"
          onChange={(e) => {
            setImage(e.target.value);
            setSays(null);
          }}
        >
          {[true, false].map((made) => (
            <optgroup key={String(made)} label={made ? "Installed for you" : "Just the system"}>
              {images
                .filter((i) => (i.about !== null) === made)
                .map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.label}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        <p className="aside" id="r-about">
          {img.about ?? "A clean system with the root login. You install the rest."}
        </p>
        <label htmlFor="r-m">Machine</label>
        <select
          id="r-m"
          value={offer.id}
          onChange={(e) => {
            setId(e.target.value);
            setSays(null);
          }}
        >
          {fitting.map((o) => (
            <option key={o.id} value={o.id} disabled={o.availability === "none"}>
              {offerName(o)}
              {o.availability === "none" ? " (none free now)" : ""}
            </option>
          ))}
        </select>
        <label htmlFor="r-t">
          For how long? <b>{span(minutes)}</b>
        </label>
        <input
          id="r-t"
          type="range"
          min={10}
          max={market.maxMinutes}
          step={10}
          value={minutes}
          aria-valuetext={span(minutes)}
          onChange={(e) => setWanted(Number(e.target.value))}
        />
        <label htmlFor="r-k">Your public SSH key</label>
        <textarea
          id="r-k"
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
        <p className="cost-paid">{dollars(cents(held))}</p>
        <p>
          is the most it can cost. It’s set aside when you start, and you get back every minute you don’t use.
        </p>
        {off > 0 && (
          <p>You hold $NODR, so up to {off}% comes off when you start. It never goes below our own cost.</p>
        )}
        <button type="submit" className="button" aria-disabled={busy}>
          {busy ? "Starting it…" : "Start the machine"}
        </button>
        <p className="aside">The disk has {offer.diskGb} GB. It’s wiped when the machine stops.</p>
        <p className="says" role="status" data-bad="true">
          {says} {says?.startsWith("This needs") && <a href="/account">Add money</a>}
        </p>
      </div>
    </form>
  );
}

function Mine({
  job,
  name,
  market,
  read,
}: {
  job: Job;
  name: string;
  market: Market;
  read: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<"stop" | "extend" | null>(null);
  const [sure, setSure] = useState(false);
  const [extra, setExtra] = useState(60);
  const [copied, setCopied] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);
  const image = market.images.find((i) => i.id === job.imageId);
  const left = job.endsAt
    ? Math.min(job.minutes, Math.max(0, Math.ceil((Date.parse(job.endsAt) - now) / 60_000)))
    : null;
  const room = market.maxTotalMinutes - job.minutes;
  const most = Math.floor(Math.min(room, market.maxMinutes));
  const lengths = most < 30 ? [most] : [30, 60, 180, 360, 720].filter((m) => m <= most);
  // What the list shows is what is sent: an earlier choice may not fit any more.
  const longer = lengths.includes(extra) ? extra : lengths[0]!;
  const ending = job.stopRequested || job.status === "stopping";
  const act = async (what: "stop" | "extend") => {
    if (busy) return;
    setBusy(what);
    setSays(null);
    try {
      await api(`compute/jobs/${job.id}/${what}`, { body: what === "extend" ? { minutes: longer } : {} });
      if (what === "extend") {
        setSays({ text: `Added ${span(longer)}.` });
        refreshAccount();
      }
      setSure(false);
      await read();
    } catch (err) {
      setSays({ text: problemOf(err), bad: true });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="bench is-live" data-status={job.status}>
      <div className="bench-in">
        <p className="desk-lead" role="status">
          {ending
            ? "Shutting it down…"
            : job.status === "running"
              ? "It’s running. Log in:"
              : "Starting it up. This takes one to five minutes, and you don’t pay for them."}
        </p>
        {job.ssh && !ending && (
          <>
            <code className="codebox" translate="no">
              {job.ssh.command}
            </code>
            <button
              type="button"
              className="button"
              onClick={() =>
                void navigator.clipboard.writeText(job.ssh!.command).then(
                  () => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  },
                  () => {},
                )
              }
            >
              {copied ? "Copied" : "Copy the command"}
            </button>
          </>
        )}
        {job.ssh && !ending && image?.about && (
          <p className="aside">
            {image.label} installs itself while the clock runs. Type <code>noderune</code> after you log in:
            it says when that’s done and what to start.
          </p>
        )}
        {job.ssh && !ending && image?.innerPort && (
          <details className="byhand">
            <summary>Use it from your own computer</summary>
            <p>
              Run this there and keep it open. Port {image.innerPort} of the machine then answers at{" "}
              <code>http://127.0.0.1:{image.innerPort}</code>, for you alone.
            </p>
            <code className="codebox" translate="no">
              {tunnel(job.ssh.command, image.innerPort)}
            </code>
          </details>
        )}
        <dl className="expect">
          <dt>Machine</dt>
          <dd>{name}</dd>
          {image && (
            <>
              <dt>Runs</dt>
              <dd>{image.label}</dd>
            </>
          )}
          <dt>Set aside</dt>
          <dd>
            {dollars(cents(micro(job.reservedUsd)))} for {span(job.minutes)}
          </dd>
        </dl>
      </div>
      <div className="bench-out">
        {left !== null && !ending ? (
          <>
            <p className="cost-paid">
              {left < 60 ? left : `${Math.floor(left / 60)}:${(left % 60).toString().padStart(2, "0")}`}
            </p>
            <p>
              {left < 60 ? (left === 1 ? "minute left." : "minutes left.") : "hours left."} It switches itself
              off then, and the disk is wiped.
            </p>
            {room >= 10 && job.status === "running" && (
              <div className="extend">
                <label htmlFor="r-x" className="sr">
                  How much longer
                </label>
                <select id="r-x" value={longer} onChange={(e) => setExtra(Number(e.target.value))}>
                  {lengths.map((m) => (
                    <option key={m} value={m}>
                      {span(m)} more
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="button is-second"
                  aria-disabled={busy !== null}
                  onClick={() => act("extend")}
                >
                  {busy === "extend" ? "Adding…" : "Extend it"}
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="bench-idle">
            {ending
              ? "You pay for the minutes it ran. The rest is on its way back to your balance."
              : "You can leave this page. The machine keeps starting."}
          </p>
        )}
        {!ending &&
          (sure ? (
            <div className="sure">
              <p>
                <strong>Everything on its disk is deleted.</strong> Have you copied what you need?
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="button is-danger"
                  aria-disabled={busy !== null}
                  onClick={() => act("stop")}
                >
                  {busy === "stop" ? "Stopping…" : "Yes, stop and delete it"}
                </button>
                <button type="button" className="quiet" onClick={() => setSure(false)}>
                  Keep it running
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="quiet" onClick={() => setSure(true)}>
              Stop it now
            </button>
          ))}
        <p className="says" role="status" data-bad={says?.bad}>
          {says?.text}
        </p>
      </div>
    </div>
  );
}
