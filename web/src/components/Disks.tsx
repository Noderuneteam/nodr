import { useState, type SyntheticEvent } from "react";
import { diskPay, problemOf, type Disk, type Rentals } from "../lib/rentals";
import { cents, dollars, micro, when } from "../lib/money";
import { api } from "../lib/session";
import { refreshAccount } from "../scripts/account";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long" });

/** Disks that stay when a machine is gone. Inside a Gate: it needs a signed-in wallet. */
export default function Disks({ rentals: { market, disks, read } }: { rentals: Rentals }) {
  const open = disks.filter((d) => d.status !== "deleted" && d.status !== "failed");
  const gone = disks.filter((d) => !open.includes(d));
  if (!market) return null;
  const terms = market.disks;
  return (
    <>
      {open.length > 0 && (
        <ul className="disks">
          {open.map((d) => (
            <OneDisk key={d.id} disk={d} read={read} />
          ))}
        </ul>
      )}
      {terms.open && open.length < terms.perAccount ? (
        <NewDisk market={market} read={read} />
      ) : (
        <p className="aside">
          {terms.open
            ? `One account can have ${terms.perAccount} disks.`
            : "No new disks can be made right now. Try again later."}
        </p>
      )}
      {gone.length > 0 && (
        <details className="past">
          <summary>Earlier disks</summary>
          <ul>
            {gone.map((d) => (
              <li key={d.id}>
                <span>{when(d.createdAt)}</span>
                <p>
                  {d.name}, {d.sizeGb} GB.{" "}
                  {d.endReason === "create_failed"
                    ? "It could not be made, so it cost nothing."
                    : d.endReason === "unpaid"
                      ? "It was not paid for and has been deleted."
                      : "You deleted it."}
                </p>
                <strong />
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function OneDisk({ disk: d, read }: { disk: Disk; read: () => Promise<void> }) {
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const { paid } = diskPay(d);
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api(`compute/disks/${d.id}/delete`, { body: {} });
      await read();
    } catch (err) {
      setSays(problemOf(err));
    } finally {
      setBusy(false);
      setSure(false);
    }
  };
  return (
    <li>
      <div className="disk-what">
        <h3>{d.name}</h3>
        <p role="status">
          {d.status === "creating"
            ? "It’s being made. This takes under a minute."
            : d.status === "deleting"
              ? "It’s being deleted."
              : !paid
                ? "It isn’t paid for."
                : d.jobId
                  ? "Your machine is using it."
                  : "Ready for your next machine."}
        </p>
        {d.status === "ready" && !paid && d.removedAfter && (
          <p className="says" data-bad="true">
            Add money before {when(d.removedAfter)}, or it is deleted with everything on it.{" "}
            <a href="/account">Add money</a>
          </p>
        )}
      </div>
      <dl>
        <dt>Size</dt>
        <dd>{d.sizeGb} GB</dd>
        <dt>Price</dt>
        <dd>{dollars(cents(micro(d.pricePerDayUsd)))} a day</dd>
        {d.paidUntil && paid && (
          <>
            <dt>Paid until</dt>
            <dd>{when(d.paidUntil)}</dd>
          </>
        )}
      </dl>
      {d.status === "ready" &&
        !d.jobId &&
        (sure ? (
          <div className="sure">
            <p>
              <strong>Every file on {d.name} is deleted for good.</strong> Nobody can bring it back.
            </p>
            <div className="actions">
              <button
                type="button"
                className="button is-danger"
                aria-disabled={busy}
                onClick={() => void remove()}
              >
                {busy ? "Deleting…" : "Yes, delete it"}
              </button>
              <button type="button" className="quiet" onClick={() => setSure(false)}>
                Keep it
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="quiet" onClick={() => setSure(true)}>
            Delete this disk
          </button>
        ))}
      {says && (
        <p className="says" role="status" data-bad="true">
          {says}
        </p>
      )}
    </li>
  );
}

function NewDisk({ market, read }: { market: NonNullable<Rentals["market"]>; read: () => Promise<void> }) {
  const t = market.disks;
  const [name, setName] = useState("");
  const [size, setSize] = useState(50);
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const perDay = micro(t.pricePerGbDayUsd) * BigInt(size);
  const order = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) return setSays("Give it a name first.");
    setBusy(true);
    setSays(null);
    try {
      await api("compute/disks", { body: { name: name.trim(), sizeGb: size } });
      setName("");
      refreshAccount();
      await read();
    } catch (err) {
      setSays(problemOf(err));
    } finally {
      setBusy(false);
    }
  };
  const first = new Date(Date.now() + 86_400_000).toISOString();
  return (
    <form className="bench" onSubmit={order} noValidate>
      <div className="bench-in">
        <label htmlFor="d-n">Name</label>
        <input
          id="d-n"
          value={name}
          maxLength={40}
          autoComplete="off"
          placeholder="Image models"
          onChange={(e) => {
            setName(e.target.value);
            setSays(null);
          }}
        />
        <label htmlFor="d-s">
          Size <b>{size} GB</b>
        </label>
        <input
          id="d-s"
          type="range"
          min={t.minGb}
          max={t.maxGb}
          step={10}
          value={size}
          aria-valuetext={`${size} gigabytes`}
          onChange={(e) => setSize(Number(e.target.value))}
        />
        <p className="aside">
          On a machine it is the folder <code>{t.path}</code>. Only what you put there is kept. The image
          model for ComfyUI takes 21 GB.
        </p>
      </div>
      <div className="bench-out">
        <p className="cost-paid">{dollars(cents(perDay))}</p>
        <p>
          a day, about {dollars(cents(perDay * 30n))} a month. Each day is paid ahead from your balance, the
          first one now and the next on {day(first)}.
        </p>
        <p className="aside">
          If your balance runs out, the disk stays for {t.graceDays} more days. Then it is deleted with
          everything on it.
        </p>
        <button type="submit" className="button" aria-disabled={busy}>
          {busy ? "Making it…" : "Make the disk"}
        </button>
        <p className="says" role="status" data-bad="true">
          {says} {says?.startsWith("This needs") && <a href="/account">Add money</a>}
        </p>
      </div>
    </form>
  );
}
