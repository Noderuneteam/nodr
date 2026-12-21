import { useEffect, useState } from "react";
import { canNotify, HEADS_UP_MINUTES, headsUpOn, turnOffHeadsUp, turnOnHeadsUp } from "../lib/heads-up";
import { cents, dollars, micro, span, when } from "../lib/money";
import {
  OPEN_RENTAL,
  problemOf,
  useRentals,
  type Image,
  type Job,
  type Market,
  type Rentals,
} from "../lib/rentals";
import { api } from "../lib/session";
import { refreshAccount } from "../scripts/account";
import { offerName } from "../scripts/live";
import Order from "./Order";

const WHY: Record<string, string> = {
  user: "You stopped it",
  deadline: "Its time was up",
  idle: "Its GPU had nothing to do",
  provider_exited: "It shut itself down",
  provider_lost: "The machine was lost",
  launch_failed: "It did not start, so it cost nothing",
  no_capacity: "None was free, so it cost nothing",
  boot_timeout: "It took too long to start, so it cost nothing",
  disabled: "Rentals were paused",
  capital: "We had no room for it, so it cost nothing",
  tampered: "It was changed from outside and shut down",
};

/** The same login, used to open a port of the machine on the renter's own computer. */
const tunnel = (ssh: string, port: number) => ssh.replace(/^ssh /, `ssh -N -L ${port}:127.0.0.1:${port} `);

const nameOf = (market: Market | null, j: Job) => {
  const o = market?.offers.find((x) => x.id === j.offerId);
  return o ? offerName(o) : j.offerId;
};

/** The whole of renting on one page: the form, or the machine that runs, and what came before. */
export default function Rent() {
  const rentals = useRentals();
  const { market, disks, mine, ready, problem, read } = rentals;
  if (!ready)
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
  return (
    <>
      {problem && (
        <p className="says" data-bad="true" role="status">
          This may be out of date. {problem}
        </p>
      )}
      {mine ? (
        <RunningMachine key={mine.id} job={mine} rentals={rentals} />
      ) : market?.enabled && market.offers.length > 0 ? (
        <Order market={market} disks={disks} started={() => void read()} />
      ) : (
        <p className="bench-idle">No machines can be rented right now. Try again later.</p>
      )}
      <PastRentals rentals={rentals} />
    </>
  );
}

export function PastRentals({ rentals: { jobs, market } }: { rentals: Rentals }) {
  const past = jobs.filter((j) => !OPEN_RENTAL.includes(j.status));
  if (past.length === 0) return null;
  return (
    <details className="past">
      <summary>Earlier rentals</summary>
      <ul>
        {past.map((j) => (
          <li key={j.id}>
            <span>{when(j.createdAt)}</span>
            <p>
              {nameOf(market, j)}. {WHY[j.stopReason ?? ""] ?? "It ended"}.
            </p>
            <strong>{dollars(cents(micro(j.chargedUsd ?? "0")))}</strong>
            {market?.images.some((i) => i.id === j.imageId) && (
              <a
                className="again"
                href={`/app#${market.images.find((i) => i.id === j.imageId)!.kind === "gpu" ? "gpus" : "boxes"}/${j.imageId}`}
              >
                Rent {market.images.find((i) => i.id === j.imageId)!.label} again
              </a>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function RunningMachine({ job, rentals }: { job: Job; rentals: Rentals }) {
  const { market } = rentals;
  return (
    <Machine
      job={job}
      name={nameOf(market, job)}
      image={market?.images.find((i) => i.id === job.imageId)}
      longer={market ?? undefined}
      disk={rentals.disks.find((d) => d.id === job.diskId)?.name}
      read={rentals.read}
    />
  );
}

/** Notifications about the rental, for people who look at another tab meanwhile. */
function HeadsUp() {
  const [on, setOn] = useState(headsUpOn);
  const [says, setSays] = useState<string | null>(null);
  if (!canNotify()) return null;
  const turnOn = async () => {
    const r = await turnOnHeadsUp();
    setOn(r === "on");
    setSays(
      r === "blocked"
        ? "Your browser blocks notifications from this site. You can allow them in its settings."
        : r === "unsupported"
          ? "This browser can’t show them. The title of this tab changes instead."
          : null,
    );
  };
  return (
    <div className="heads-up" role="status">
      {on ? (
        <p className="aside">
          You get a notification when it runs, {HEADS_UP_MINUTES} minutes before it ends and when it stops by
          itself. Keep this tab open.{" "}
          <button
            type="button"
            className="as-link"
            onClick={() => {
              turnOffHeadsUp();
              setOn(false);
            }}
          >
            Turn it off
          </button>
        </p>
      ) : (
        <button type="button" className="button is-second" onClick={() => void turnOn()}>
          Notify me
        </button>
      )}
      {says && <p className="aside">{says}</p>}
    </div>
  );
}

export function Machine({
  job,
  name,
  image,
  longer: allowed,
  disk,
  read,
}: {
  job: Job;
  name: string;
  image: Pick<Image, "label" | "about" | "innerPort" | "web" | "kind"> | undefined;
  /** Without it the machine cannot be extended. */
  longer?: { maxMinutes: number; maxTotalMinutes: number };
  /** Name of the kept disk it uses. */
  disk?: string;
  read: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<"stop" | "extend" | "idle-stop" | null>(null);
  const [sure, setSure] = useState(false);
  const [extra, setExtra] = useState(60);
  const [copied, setCopied] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);
  const left = job.endsAt
    ? Math.min(job.minutes, Math.max(0, Math.ceil((Date.parse(job.endsAt) - now) / 60_000)))
    : null;
  const room = allowed ? allowed.maxTotalMinutes - job.minutes : 0;
  const most = Math.floor(Math.min(room, allowed?.maxMinutes ?? 0));
  const lengths = most < 30 ? [most] : [30, 60, 180, 360, 720, 1440, 4320].filter((m) => m <= most);
  // What the list shows is what is sent: an earlier choice may not fit any more.
  const longer = lengths.includes(extra) ? extra : lengths[0]!;
  const ending = job.stopRequested || job.status === "stopping";
  const act = async (what: "stop" | "extend" | "idle-stop", idle?: number) => {
    if (busy) return;
    setBusy(what);
    setSays(null);
    try {
      await api(`compute/jobs/${job.id}/${what}`, {
        body: what === "extend" ? { minutes: longer } : what === "idle-stop" ? { minutes: idle || null } : {},
      });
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
              ? job.webUrl
                ? "Your machine is running."
                : "It’s running. Log in:"
              : "Starting it up. This takes one to five minutes, and you don’t pay for them."}
        </p>
        {job.webUrl && !ending && (
          <>
            <a className="button" href={job.webUrl} target="_blank" rel="noreferrer">
              Open {image?.label ?? "it"}
            </a>
            <p className="aside">
              It shows what is still being installed, then opens by itself. If you see an empty page in the
              first minute, reload it. Keep the link to yourself: whoever has it can use your machine. The
              page comes from the machine, at our provider’s address.
            </p>
          </>
        )}
        {job.ssh && !ending && (
          <>
            {job.webUrl && <p>Or log in with your SSH key:</p>}
            <code className="codebox" translate="no">
              {job.ssh.command}
            </code>
            <button
              type="button"
              className={job.webUrl ? "button is-second" : "button"}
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
        {job.ssh && !ending && !job.webUrl && image && image.about !== null && (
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
          {disk && (
            <>
              <dt>Kept disk</dt>
              <dd>{disk}</dd>
            </>
          )}
          <dt>Set aside</dt>
          <dd>
            {dollars(cents(micro(job.reservedUsd)))} for{" "}
            {job.seat ? `${job.minutes / 1440} days` : span(job.minutes)}
          </dd>
        </dl>
      </div>
      <div className="bench-out">
        {left !== null && !ending ? (
          <>
            <p className="cost-paid">
              {left < 60
                ? left
                : left >= 2880
                  ? Math.floor(left / 1440)
                  : `${Math.floor(left / 60)}:${(left % 60).toString().padStart(2, "0")}`}
            </p>
            <p>
              {left < 60
                ? left === 1
                  ? "minute left."
                  : "minutes left."
                : left >= 2880
                  ? "days left."
                  : "hours left."}{" "}
              It switches itself off then{disk ? `. What is on ${disk} stays.` : ", and its disk is wiped."}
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
              ? job.seat
                ? "If it ran for 24 hours or less, the whole price is on its way back to your balance."
                : "You pay for the minutes it ran. The rest is on its way back to your balance."
              : image?.web
                ? `You can leave this page. When it runs, the button to open ${image.label} appears here.`
                : "You can leave this page. The machine keeps starting."}
          </p>
        )}
        {!ending && !job.seat && <HeadsUp />}
        {!ending && image?.kind === "gpu" && (
          <div className="extend">
            <label htmlFor="r-idle">Stop early when the GPU does nothing</label>
            <select
              id="r-idle"
              value={job.idleStopMinutes ?? 0}
              disabled={busy !== null}
              onChange={(e) => void act("idle-stop", Number(e.target.value))}
            >
              <option value={0}>No, run until the end</option>
              {[...new Set([15, 30, 60, 180, ...(job.idleStopMinutes ? [job.idleStopMinutes] : [])])]
                .sort((a, b) => a - b)
                .map((m) => (
                  <option key={m} value={m}>
                    After {span(m)} without work
                  </option>
                ))}
            </select>
            {job.idleSince && job.idleStopMinutes && (
              <p className="aside" role="status">
                Nothing to do for {span(Math.max(1, Math.round((now - Date.parse(job.idleSince)) / 60_000)))}.
              </p>
            )}
          </div>
        )}
        {!ending &&
          (sure ? (
            <div className="sure">
              <p>
                <strong>
                  {disk ? `Everything outside ${disk} is deleted.` : "Everything on its disk is deleted."}
                </strong>{" "}
                Have you copied what you need?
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
