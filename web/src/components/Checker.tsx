import { useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import Plain from "./Plain";
import Seal from "./Seal";
import { connectedWallet } from "../scripts/account";
import { CheckError, runCheck, type CheckResult } from "../lib/api";
import { saveCheck, type CheckThis } from "../lib/checks";
import { detect, type Request } from "../lib/detect";
import { EXAMPLES, RECORDED } from "../lib/examples";
import { shareText } from "../lib/share";
import { advice, describeChange, explain, markFor, shortenAddresses } from "../lib/explain";

interface Shown {
  request: Request;
  result: CheckResult;
  /** Set for the recorded example, unset for a check the visitor ran. */
  recordedAt?: string;
  run: number;
}

/** `sample` shows a recorded answer until the visitor runs a check of their own. */
export default function Checker({ sample = false }: { sample?: boolean }) {
  const id = useId();
  const [text, setText] = useState("");
  const [wallet, setWallet] = useState("");
  const [askWallet, setAskWallet] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<Shown | null>(
    sample
      ? { request: RECORDED.request, result: RECORDED.result, recordedAt: RECORDED.block, run: 0 }
      : null,
  );
  const pending = useRef<AbortController | null>(null);
  const answer = useRef<HTMLDivElement>(null);

  useEffect(() => () => pending.current?.abort(), []);
  // A connected wallet fills in its own address. It stays visible and can be changed.
  useEffect(() => {
    let filled = "";
    const fill = (address: string | null) => {
      // Read now: the update itself runs later, when `filled` has moved on.
      const before = filled;
      filled = address ?? "";
      setWallet((now) => (now === before ? (address ?? "") : now));
      if (address) setAskWallet(true);
    };
    fill(connectedWallet());
    const changed = (e: Event) => fill((e as CustomEvent<string | null>).detail);
    addEventListener("walletchange", changed);
    return () => removeEventListener("walletchange", changed);
  }, []);

  // The lists further down the page ask for a check here.
  useEffect(() => {
    const run = (e: Event) => {
      const { paste, wallet: from } = (e as CustomEvent<CheckThis>).detail;
      setText(paste);
      if (from) {
        setWallet(from);
        setAskWallet(true);
      }
      void check(paste, from);
    };
    addEventListener("checkthis", run);
    return () => removeEventListener("checkthis", run);
  });

  async function check(input: string, from: string, example = false) {
    pending.current?.abort();
    const found = detect(input, from);
    if (!found.ok) {
      // An old answer next to new input could be read as the answer to it.
      setShown(null);
      setBusy(false);
      setAskWallet((open) => open || found.needsWallet === true);
      setProblem(found.message);
      return;
    }
    const ctl = new AbortController();
    pending.current = ctl;
    setProblem(null);
    setShown(null);
    setBusy(true);
    const timer = setTimeout(() => ctl.abort(new Error("timeout")), 20_000);
    try {
      const result = await runCheck(found.request, ctl.signal);
      if (pending.current !== ctl) return;
      setShown({ request: found.request, result, run: Date.now() });
      if (!example) saveCheck(found.request, result, input, from);
      requestAnimationFrame(() => answer.current?.scrollIntoView({ block: "start" }));
    } catch (err) {
      if (pending.current !== ctl) return;
      setProblem(
        err instanceof CheckError
          ? err.message
          : "The check took too long and was stopped. Do not sign yet. Try again.",
      );
    } finally {
      clearTimeout(timer);
      if (pending.current === ctl) setBusy(false);
    }
  }

  /** An answer belongs to one exact input: once that changes, it goes away. */
  function edited() {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setProblem(null);
    setShown((s) => (s?.recordedAt ? s : null));
  }

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    void check(text, wallet);
  };

  return (
    <>
      <form onSubmit={submit} className="ask" noValidate>
        <label htmlFor={`${id}-in`}>
          Paste an address, link, transaction or signature request. Free, no account.
        </label>
        <div className="ask-row">
          <textarea
            id={`${id}-in`}
            value={text}
            rows={text.includes("\n") ? 5 : 1}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            placeholder="0x…, a link, or JSON"
            aria-describedby={problem ? `${id}-msg` : undefined}
            aria-invalid={problem ? true : undefined}
            onChange={(e) => {
              setText(e.target.value);
              edited();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void check(text, wallet);
              }
            }}
          />
          <button type="submit" className="button" aria-disabled={busy}>
            {busy ? "Checking…" : "Check it"}
          </button>
        </div>
        {askWallet && (
          <div className="ask-wallet">
            <label htmlFor={`${id}-w`}>Your wallet address (public address only)</label>
            <input
              id={`${id}-w`}
              value={wallet}
              spellCheck={false}
              autoComplete="off"
              placeholder="0x…"
              onChange={(e) => {
                setWallet(e.target.value);
                edited();
              }}
            />
          </div>
        )}
        <p className="tries">
          <span>Or try one:</span>
          {EXAMPLES.map((ex) => (
            <button
              type="button"
              key={ex.label}
              onClick={() => {
                setText(ex.paste);
                void check(ex.paste, "", true);
              }}
            >
              {ex.label}
            </button>
          ))}
        </p>
      </form>

      <div className="answer" ref={answer} aria-live="polite" aria-busy={busy}>
        {problem && (
          <p className="problem" id={`${id}-msg`}>
            {problem}
          </p>
        )}
        {busy && <p className="working">Running it against the current state of Robinhood Chain…</p>}
        {shown && <Answer key={shown.run} {...shown} />}
      </div>
    </>
  );
}

function CopyResult({ request, result }: Pick<Shown, "request" | "result">) {
  const [done, setDone] = useState<"yes" | "no" | null>(null);
  const [at] = useState(() => new Date());
  return (
    <p className="copy-result">
      <button
        type="button"
        className="as-link"
        onClick={() =>
          void navigator.clipboard.writeText(shareText(request, result, at)).then(
            () => {
              setDone("yes");
              setTimeout(() => setDone(null), 4000);
            },
            () => setDone("no"),
          )
        }
      >
        Copy the result
      </button>{" "}
      <span role="status">
        {done === "yes"
          ? "Copied. Paste it to whoever sent you this."
          : done === "no"
            ? "Your browser didn’t allow it."
            : ""}
      </span>
    </p>
  );
}

function Answer({ request, result, recordedAt }: Shown) {
  const lines = explain(request, result);
  const isData = request.kind === "tx";
  const changes = (result.simulation?.changes ?? [])
    .map(describeChange)
    .filter((c): c is string => c !== null);
  const block =
    recordedAt ??
    (result.simulation?.blockNumber ? Number(result.simulation.blockNumber).toLocaleString("en-US") : null);
  let nth = 0;
  return (
    <div className="specimen">
      <div className={isData ? "markup is-data" : "markup"}>
        {lines.map((l, i) => {
          const order = l.mark ? nth++ : 0;
          return (
            <div className="line" key={i}>
              {l.text && (
                <p className="code" translate="no">
                  {l.field && <span className="field">{l.field} </span>}
                  {l.pad && <span className="pad">{l.pad}</span>}
                  {l.mark ? (
                    <mark data-mark={l.mark} style={{ "--nth": order } as React.CSSProperties}>
                      {l.text}
                    </mark>
                  ) : (
                    <span>{l.text}</span>
                  )}
                </p>
              )}
              {l.note && <p className="note">{l.note}</p>}
            </div>
          );
        })}
      </div>
      <div className="verdict">
        <p className="word">
          <mark data-mark={markFor(result.verdict)} style={{ "--nth": nth } as React.CSSProperties}>
            <Seal
              of={lines.map((l) => l.text ?? "").join("")}
              torn={result.verdict === "BLOCK" ? 1 : result.verdict === "WARN" ? 0.35 : 0}
            />
            <span>{result.verdict}</span>
          </mark>
        </p>
        <div className="why">
          <p className="advice">{advice(request.kind, result.verdict)}</p>
          {result.findings.length > 0 ? (
            <ul>
              {result.findings.map((f, i) => (
                <li key={i}>{shortenAddresses(f.message)}</li>
              ))}
            </ul>
          ) : (
            <p>
              No rule was triggered.{" "}
              {request.kind === "domain" || request.kind === "address"
                ? "A brand-new scam can still look clean, so be sure you know who sent it."
                : "Make sure you know who you are paying."}
            </p>
          )}
          {changes.length > 0 && <p>{changes.join(". ")}.</p>}
          {result.info?.kind === "contract" && (
            <p>
              <a className="more" href={`/token-check#${result.info.address}`}>
                Is it a token? See if it can be sold
              </a>
            </p>
          )}
          {(block || recordedAt) && (
            <p className="stamp">
              {recordedAt
                ? `Example, recorded on 18 December 2026 at block ${block}.`
                : `Simulated at block ${block}.`}
            </p>
          )}
          {!recordedAt && <CopyResult request={request} result={result} />}
          {/* A delegation list is not part of what the AI is given, so it must not explain such a request as if it were ordinary. */}
          {!recordedAt &&
            (request.kind === "typed" ||
              (request.kind === "tx" && !request.tx.authorizationList?.length)) && (
              <Plain request={request} />
            )}
        </div>
      </div>
    </div>
  );
}
