import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { isAddress } from "viem";
import { EXPOSURE } from "../lib/exposure";
import { forgetScores, keepScore, reportKey, SIGNALS, toScore, type Change } from "../lib/footprint-log";
import { when } from "../lib/money";
import { api, ApiError, say, useAccount } from "../lib/session";
import Gate from "./Gate";

interface Result {
  score: number;
  level: "low" | "medium" | "high";
  findings: { code: string; points: number; message: string; advice: string }[];
  coverage: { complete: boolean; nativeTransfers: boolean };
  stats: { transfers: number; counterparties: number; sent: number };
}
interface Job {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  position?: number;
  etaSeconds?: number;
  result?: Result;
}
interface Tracking {
  address: string;
  backfill: string;
  storedTransfers: number;
  capped: boolean;
}
const wait = (s: number) => (s < 90 ? "about a minute" : `about ${Math.round(s / 60)} minutes`);

const EXAMPLE = (
  <>
    <p className="finding-word">62 out of 100</p>
    <ul className="rows">
      <li>
        <strong>Two of your wallets pay each other</strong>
        <span>Anyone can tell they belong to one person.</span>
      </li>
      <li>
        <strong>One address paid you 14 times</strong>
        <span>It looks like a salary, with the dates to match.</span>
      </li>
    </ul>
  </>
);

export default function Footprint() {
  const { address } = useAccount();
  return (
    <Gate why="Sign in, and read your own wallet the way a stranger would." example={EXAMPLE}>
      <Form key={address} me={address!} />
    </Gate>
  );
}

function Form({ me }: { me: string }) {
  const [who, setWho] = useState(me);
  const [others, setOthers] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = starting || job?.status === "queued" || job?.status === "running";
  const id = busy ? job?.id : undefined;
  const asked = useRef<[string, string[]] | null>(null);
  const [change, setChange] = useState<Change | null>(null);
  const [forgot, setForgot] = useState(false);

  const result = job?.status === "done" ? job.result : undefined;
  useEffect(() => {
    if (!result || !asked.current) return;
    setChange(keepScore(reportKey(...asked.current, result.coverage), toScore(result)));
    setForgot(false);
    asked.current = null;
  }, [result]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    let t: ReturnType<typeof setTimeout>;
    let misses = 0;
    const poll = async () => {
      try {
        const j = await api<Job>(`privacy/footprint/${id}`);
        if (!live) return;
        misses = 0;
        setJob(j);
        if (j.status === "failed")
          setProblem("The chain did not answer in time, so there is no score. Try again in a few minutes.");
      } catch (err) {
        if (!live) return;
        // Reports wait in memory only: after a restart the server does not know them any more.
        if ((err instanceof ApiError && (err.status === 404 || err.status === 401)) || ++misses > 5) {
          setJob(null);
          return setProblem(
            err instanceof ApiError && err.status === 404
              ? "This report was dropped before it was ready. Start it again."
              : say(err),
          );
        }
      }
      if (live) t = setTimeout(poll, 4000);
    };
    t = setTimeout(poll, 1500);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [id]);

  const start = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    const own = others.split(/[\s,;]+/).filter(Boolean);
    if (!isAddress(who.trim(), { strict: false }))
      return setProblem("The first field needs a wallet address.");
    const bad = own.find((a) => !isAddress(a, { strict: false }));
    if (bad) return setProblem(`“${bad.slice(0, 24)}” is not a wallet address.`);
    if (own.length > 10) return setProblem("Up to 10 other wallets.");
    setStarting(true);
    setProblem(null);
    setJob(null);
    setChange(null);
    asked.current = [who.trim(), own];
    try {
      setJob(await api<Job>("privacy/footprint", { body: { address: who.trim(), ownWallets: own } }));
    } catch (err) {
      setProblem(say(err, { busy: "Many people are asking right now. Try again in a minute." }));
    } finally {
      setStarting(false);
    }
  };
  const r = result;

  return (
    <>
      <div className="bench">
        <form className="bench-in" onSubmit={start} noValidate>
          <label htmlFor="fp-who">Wallet to read</label>
          <input
            id="fp-who"
            value={who}
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => {
              setWho(e.target.value);
              setProblem(null);
              setJob(null);
            }}
          />
          <label htmlFor="fp-own">Your other wallets (optional)</label>
          <textarea
            id="fp-own"
            rows={3}
            value={others}
            spellCheck={false}
            placeholder="One address per line"
            disabled={busy}
            onChange={(e) => {
              setOthers(e.target.value);
              setProblem(null);
              setJob(null);
            }}
          />
          <p className="aside">
            With these, the report can tell you which of them are visibly connected. They are used for this
            one report, then forgotten.
          </p>
          <button type="submit" className="button" aria-disabled={busy}>
            {busy ? "Reading the chain…" : "Read my footprint"}
          </button>
        </form>
        <div className="bench-out" aria-live="polite" aria-busy={busy}>
          {problem ? (
            <p className="says" data-bad="true">
              {problem}
            </p>
          ) : r ? (
            <div className="habits-score" data-level={r.level}>
              <p className="habits-number">{r.score}</p>
              <div className="habits-bar" aria-hidden="true">
                <i style={{ transform: `scaleX(${r.score / 100})` }} />
              </div>
              <p>
                <strong>Exposure is {r.level}.</strong> {EXPOSURE[r.level]}
              </p>
              {change && !forgot && <Since change={change} now={r.score} />}
              <p className="aside">
                From {r.stats.transfers.toLocaleString("en-US")} token{" "}
                {r.stats.transfers === 1 ? "transfer" : "transfers"} with{" "}
                {r.stats.counterparties.toLocaleString("en-US")}{" "}
                {r.stats.counterparties === 1 ? "address" : "addresses"}.
                {!r.coverage.nativeTransfers &&
                  " Plain ETH payments are not in it yet, so the real number can be higher."}
                {!r.coverage.complete && " Part of the history could not be read."}
              </p>
              <p className="aside">
                {forgot
                  ? "Forgotten. The next report starts fresh."
                  : "Read it again after a change, and you see what it did. The score is kept in this browser only. "}
                {!forgot && (
                  <button
                    type="button"
                    className="as-link"
                    onClick={() => {
                      forgetScores();
                      setForgot(true);
                    }}
                  >
                    Forget my scores
                  </button>
                )}
              </p>
            </div>
          ) : busy ? (
            <p className="bench-idle">
              {job?.status === "queued" && job.etaSeconds
                ? `You’re number ${job.position} in line, ${wait(job.etaSeconds)} to go. `
                : "Reading your whole history takes two or three minutes. "}
              You can leave this page open and do something else.
            </p>
          ) : (
            <p className="bench-idle">
              Your score from 0 to 100 appears here, with the evidence for every point.
            </p>
          )}
        </div>
      </div>
      {r && !problem && (
        <ul className="rows is-findings">
          {r.findings.length === 0 && (
            <li>
              <strong>None of the known give-aways were found.</strong>
            </li>
          )}
          {r.findings.map((f, i) => (
            <li key={i}>
              <b>{f.points > 0 ? `+${f.points}` : "0"}</b>
              <strong>{f.message}</strong>
              <span>{f.advice}</span>
            </li>
          ))}
        </ul>
      )}
      <Track />
    </>
  );
}

/** What a fix has done since the last report. */
function Since({ change, now }: { change: Change; now: number }) {
  const d = now - change.before;
  const names = (codes: string[]) => codes.map((c) => SIGNALS[c] ?? "Another signal").join("; ");
  return (
    <div className="since" data-way={d < 0 ? "down" : d > 0 ? "up" : "same"}>
      <p>
        <strong>
          {d === 0
            ? "The same as last time"
            : `${Math.abs(d)} ${Math.abs(d) === 1 ? "point" : "points"} ${d < 0 ? "lower" : "higher"} than last time`}
        </strong>{" "}
        ({change.before} on {when(new Date(change.since).toISOString())}).
      </p>
      {change.gone.length > 0 && <p>Gone: {names(change.gone)}.</p>}
      {change.added.length > 0 && <p>New: {names(change.added)}.</p>}
    </div>
  );
}

function Track() {
  const [t, setT] = useState<Tracking | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const alive = useRef(true);
  const read = useCallback(async () => {
    const r = await api<{ tracking: Tracking | null }>("privacy/tracking").catch(() => null);
    if (r && alive.current) setT(r.tracking);
  }, []);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => void (alive.current = false);
  }, [read]);
  const flip = async () => {
    if (busy) return;
    setBusy(true);
    setSays(null);
    try {
      if (t) {
        await api("privacy/tracking", { method: "DELETE" });
        setT(null);
        setSays("Off. The stored transfers are deleted.");
      } else {
        setT((await api<{ tracking: Tracking }>("privacy/tracking", { method: "POST" })).tracking);
      }
    } catch (err) {
      setSays(say(err));
    } finally {
      setBusy(false);
    }
  };
  if (t === undefined) return null;
  return (
    <div className="track">
      <div>
        <h3>{t ? "Your wallet’s report is kept ready" : "Want the next report at once?"}</h3>
        <p>
          {t
            ? t.backfill === "pending"
              ? "Noderune is collecting the public token transfers of the wallet you signed in with. That takes a few minutes."
              : `Noderune keeps ${t.storedTransfers.toLocaleString("en-US")} public ${t.storedTransfers === 1 ? "transfer" : "transfers"} of the wallet you signed in with. Turning this off deletes them.`
            : "Noderune can keep the public token transfers of the wallet you signed in with, so your score comes without the wait. It’s off until you turn it on."}
        </p>
        <p className="says" role="status">
          {says}
        </p>
      </div>
      <button type="button" className="button is-second" aria-disabled={busy} onClick={flip}>
        {busy ? "One moment…" : t ? "Turn it off and delete" : "Keep it ready"}
      </button>
    </div>
  );
}
