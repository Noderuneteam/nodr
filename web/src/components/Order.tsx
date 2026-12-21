import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { reservationFor } from "../../../packages/compute/src/pricing";
import { cents, dollars, micro, span } from "../lib/money";
import { api, useAccount } from "../lib/session";
import { connectOrSignIn, refreshAccount } from "../scripts/account";
import { usePolling } from "../lib/polling";
import { diskPay, problemOf, type Disk, type Job, type Market } from "../lib/rentals";
import "../styles/order.css";

const LENGTHS = [30, 60, 180, 360, 720, 1440, 4320, 10_080];
const KEY = "ssh-key";
const savedKey = () => {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
};
/** The last choice, for whoever leaves to add money and comes back. Gone with the tab. */
interface Choice {
  image: string;
  id: string;
  minutes: number;
  idle: number;
}
const choiceKey = (kind: string | undefined) => `order-${kind ?? "all"}`;
function lastChoice(kind: string | undefined): Partial<Choice> {
  try {
    const c = JSON.parse(sessionStorage.getItem(choiceKey(kind)) ?? "{}") as Partial<Choice> | null;
    return typeof c === "object" && c !== null ? c : {};
  } catch {
    return {};
  }
}
const FREE: Record<string, string> = {
  high: "Many free",
  medium: "Some free",
  low: "Few free",
  none: "None free",
  unknown: "",
};

/** Choose what to run and on which machine. The prices are open to everyone, renting needs a signed-in wallet. */
export default function Order({
  market,
  disks,
  kind,
  program,
  places = { balance: "/account", nodr: "/app#nodr" },
  started,
}: {
  market: Market;
  disks: Disk[];
  /** Show one kind of machine only. */
  kind?: string;
  /** The program chosen beforehand. */
  program?: string;
  /** Where to add money, and where $NODR is explained. */
  places?: { balance: string; nodr: string };
  started: (job: Job) => void;
}) {
  const account = useAccount();
  const images = market.images.filter(
    (i) => (!kind || i.kind === kind) && market.offers.some((o) => o.kind === i.kind),
  );
  const [last] = useState(() => lastChoice(kind));
  const [image, setImage] = useState(program ?? last.image ?? "");
  const [id, setId] = useState(last.id ?? "");
  const [wanted, setWanted] = useState(last.minutes ?? 60);
  const [diskId, setDiskId] = useState("");
  const [idle, setIdle] = useState(last.idle ?? 0);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const [off, setOff] = useState(0);
  useEffect(() => setKey(savedKey()), []);
  useEffect(() => {
    try {
      sessionStorage.setItem(choiceKey(kind), JSON.stringify({ image, id, minutes: wanted, idle }));
    } catch {
      // It is chosen again next time.
    }
  }, [kind, image, id, wanted, idle]);
  // On a phone the price is far below the choices, so it follows along until it is on screen itself.
  const out = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    if (!out.current) return;
    const watch = new IntersectionObserver(([e]) => setSeen(e!.isIntersecting), { threshold: 0.25 });
    watch.observe(out.current);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    if (!account.signedIn) return setOff(0);
    let here = true;
    api<{ token: { discountGpuPercent: number } | null }>("perks").then(
      (p) => here && setOff(p.token?.discountGpuPercent ?? 0),
      () => undefined,
    );
    return () => {
      here = false;
    };
  }, [account.signedIn]);

  // Money may arrive in another tab. An old balance must not keep the start button away.
  const { signedIn } = account;
  const look = useCallback(async () => refreshAccount(), []);
  useEffect(() => {
    if (!signedIn) return;
    refreshAccount();
    addEventListener("focus", refreshAccount);
    return () => removeEventListener("focus", refreshAccount);
  }, [signedIn]);
  usePolling(look, signedIn ? 15_000 : null);

  const img = images.find((i) => i.id === image) ?? images[0];
  const disk = disks.find((d) => d.id === diskId && d.status === "ready");
  if (!img) return <p className="bench-idle">No machines can be rented right now. Try again later.</p>;

  const fitting = market.offers.filter((o) => o.kind === img.kind);
  const reason = (o: Market["offers"][number]): string | null =>
    o.availability === "none"
      ? "None free"
      : img.minMemoryGb && o.memoryGb < img.minMemoryGb
        ? "Too small for this"
        : disk && o.diskAvailability === "none"
          ? "None near your disk"
          : null;
  const offer =
    fitting.find((o) => o.id === id && !reason(o)) ?? fitting.find((o) => !reason(o)) ?? fitting[0]!;
  const lengths = LENGTHS.filter((m) => m <= market.maxMinutes);
  const minutes = lengths.includes(wanted) ? wanted : lengths.at(-1)!;
  const held = reservationFor(minutes * 60, micro(offer.pricePerHourUsd));
  // A holder may pay less than this, so nobody is sent away over the difference.
  const least = (held * BigInt(100 - off)) / 100n;
  const has = account.balanceUsd === null ? null : micro(account.balanceUsd);
  const short = has !== null && has + 10_000n < least ? least - has : 0n;
  const go = short ? (
    <a className="button" href={places.balance}>
      Add {dollars(cents(short))} or more
    </a>
  ) : (
    <button type="submit" className="button" aria-disabled={busy || account.busy !== null}>
      {account.signedIn
        ? busy
          ? "Starting it…"
          : "Start the machine"
        : account.address
          ? "Sign in to start"
          : "Connect wallet to start"}
    </button>
  );
  const idleStop = img.kind === "gpu" && idle > 0 && idle < minutes ? idle : 0;
  const most = Math.max(...fitting.map((o) => o.memoryGb));

  const start = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!account.signedIn) return connectOrSignIn();
    if (reason(offer))
      return setSays("None of these machines fits right now. Change the program or the disk.");
    if (/PRIVATE KEY/.test(key))
      return setSays(
        "That’s the private half. It was not sent. Paste the .pub file instead, and keep this one to yourself.",
      );
    if (!key.trim() && !img.web) return setSays("Paste your public SSH key first.");
    setBusy(true);
    setSays(null);
    try {
      const job = await api<Job>("compute/jobs", {
        body: {
          offerId: offer.id,
          imageId: img.id,
          minutes,
          ...(key.trim() ? { sshPublicKey: key.trim() } : {}),
          ...(disk ? { diskId: disk.id } : {}),
          ...(idleStop ? { idleStopMinutes: idleStop } : {}),
        },
      });
      try {
        if (key.trim()) localStorage.setItem(KEY, key.trim());
      } catch {
        // The key is typed again next time.
      }
      started(job);
    } catch (err) {
      setSays(problemOf(err));
      setBusy(false);
    }
  };

  return (
    <form className="order" onSubmit={start} onChange={() => setSays(null)} noValidate>
      <div className="order-in">
        {market.access === "admins" && (
          <p className="status-note">
            Rentals are in closed testing. Only invited wallets can start one. The prices are real.
          </p>
        )}
        <fieldset className="programs">
          <legend>What should it run?</legend>
          {images.map((i) => (
            <label key={i.id}>
              <input
                type="radio"
                name="program"
                value={i.id}
                checked={i.id === img.id}
                onChange={() => setImage(i.id)}
              />
              <span>
                <strong>{i.label}</strong>
                <span>{i.about ?? "A clean system with the root login. You install the rest."}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <fieldset className="hardware">
          <legend>{img.kind === "gpu" ? "Which GPU?" : "Which machine?"}</legend>
          {fitting.map((o) => {
            const no = reason(o);
            return (
              <label key={o.id} data-off={no !== null}>
                <input
                  type="radio"
                  name="machine"
                  value={o.id}
                  disabled={no !== null}
                  checked={o.id === offer.id && !no}
                  onChange={() => setId(o.id)}
                />
                <span className="hw-name">{o.name}</span>
                {o.kind === "gpu" && (
                  <span className="hw-memory">
                    <i style={{ width: `${(100 * o.memoryGb) / most}%` }} aria-hidden="true" />
                    {o.memoryGb} GB
                  </span>
                )}
                <span className="hw-free">{no ?? FREE[disk ? o.diskAvailability : o.availability]}</span>
                <span className="hw-price">{dollars(cents(micro(o.pricePerHourUsd)))}/h</span>
              </label>
            );
          })}
        </fieldset>

        <fieldset className="chips">
          <legend>For how long?</legend>
          {lengths.map((m) => (
            <label key={m}>
              <input
                type="radio"
                name="length"
                value={m}
                checked={m === minutes}
                onChange={() => setWanted(m)}
              />
              <span>{span(m)}</span>
            </label>
          ))}
        </fieldset>

        {disks.some((d) => d.status === "ready") && (
          <div className="line">
            <label htmlFor="o-disk">Your kept disk</label>
            <select id="o-disk" value={disk?.id ?? ""} onChange={(e) => setDiskId(e.target.value)}>
              <option value="">Don’t use one</option>
              {disks
                .filter((d) => d.status === "ready")
                .map((d) => (
                  <option key={d.id} value={d.id} disabled={d.jobId !== null || !diskPay(d).paid}>
                    {d.name}, {d.sizeGb} GB
                    {d.jobId ? " (in use)" : diskPay(d).paid ? "" : " (not paid)"}
                  </option>
                ))}
            </select>
          </div>
        )}

        {img.kind === "gpu" && (
          <div className="line">
            <label htmlFor="o-idle">Stop early when the GPU does nothing</label>
            <select id="o-idle" value={idle} onChange={(e) => setIdle(Number(e.target.value))}>
              <option value={0}>No, run until the end</option>
              {[15, 30, 60, 180].map((m) => (
                <option key={m} value={m} disabled={m >= minutes}>
                  After {span(m)} without work
                </option>
              ))}
            </select>
          </div>
        )}

        {img.web ? (
          <details className="byhand" open={key !== "" ? undefined : false}>
            <summary>Add an SSH key to log in as well</summary>
            <KeyField value={key} set={setKey} />
          </details>
        ) : (
          <KeyField value={key} set={setKey} />
        )}
      </div>

      <div className="order-out" ref={out}>
        <p className="order-what">
          {img.label}
          <span>
            {offer.name}, {span(minutes)}
          </span>
        </p>
        <p className="cost-paid">{dollars(cents(held))}</p>
        <p>
          is the most it can cost. It’s set aside when you start, and you get back every minute you don’t use.
        </p>
        {off > 0 ? (
          <p>You hold $NODR, so up to {off}% comes off when you start. It never goes below our own cost.</p>
        ) : (
          <p className="aside">
            <a href={places.nodr}>Pay less with $NODR</a>
          </p>
        )}
        {has !== null && (
          <p className="order-has" data-short={short > 0n}>
            {short
              ? `You have ${dollars(cents(has, true))}. Your choices here stay while you add the rest.`
              : `You have ${dollars(cents(has, true))}.`}
          </p>
        )}
        {go}
        <p className="aside">
          {disk
            ? `Files in ${market.disks.path} stay on ${disk.name}. The rest of the machine is wiped when it stops.`
            : `It has ${offer.diskGb} GB of space, wiped when it stops. Download your results first${market.disks.open ? ", or use a kept disk" : ""}.`}
        </p>
        <p className="says" role="status" data-bad="true">
          {says ?? account.says} {says?.startsWith("This needs") && <a href={places.balance}>Add money</a>}
        </p>
      </div>
      {!seen && (
        <div className="order-bar">
          <p>
            <strong>{dollars(cents(held))}</strong>
            <span>at most, {span(minutes)}</span>
          </p>
          {go}
        </div>
      )}
    </form>
  );
}

function KeyField({ value, set }: { value: string; set: (v: string) => void }) {
  return (
    <div className="line is-tall">
      <label htmlFor="o-key">Your public SSH key</label>
      <textarea
        id="o-key"
        className="is-code"
        rows={3}
        value={value}
        spellCheck={false}
        autoComplete="off"
        placeholder="ssh-ed25519 AAAA…"
        onChange={(e) => set(e.target.value)}
      />
      <p className="aside">
        No key yet? <a href="/docs/machines">It takes one command.</a>
      </p>
    </div>
  );
}
