import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { findSecrets, redactPii } from "../../../packages/ai/src/guard";
import type { Finding, Verdict } from "../lib/api";
import { useLang } from "../lib/lang";
import { api, say } from "../lib/session";
import Gate from "./Gate";
import LangSwitch from "./LangSwitch";

interface Result {
  verdict: Verdict;
  findings: Finding[];
  secretDetected: boolean;
  ai: { risk: "safe" | "suspicious" | "dangerous"; summary: string; points: string[] } | null;
  aiLimitReached: boolean;
}
const MAX = 20_000;

/** The stricter of the two opinions decides the headline: the rules can't be talked out of a block. */
function headline(r: Result): { word: string; level: "low" | "medium" | "high" } {
  if (r.verdict === "BLOCK" || r.ai?.risk === "dangerous")
    return { word: "Don’t do what it asks", level: "high" };
  if (r.verdict === "WARN" || r.ai?.risk === "suspicious")
    return { word: "Be careful with this one", level: "medium" };
  return { word: "Nothing stood out", level: "low" };
}

const EXAMPLE = (
  <>
    <blockquote className="chat">
      Support here. Your wallet will be frozen in 2 hours. Confirm it now at wallet-help.example
    </blockquote>
    <p className="finding-word" data-level="high">
      Don’t do what it asks
    </p>
    <ul>
      <li>It rushes you, so you don’t stop to think.</li>
      <li>Nobody can freeze a wallet that only you hold the keys to.</li>
    </ul>
  </>
);

export default function Scan() {
  return (
    <Gate why="Paste the message, sign in, and get a second opinion before you answer it." example={EXAMPLE}>
      <Box />
    </Gate>
  );
}

function Box() {
  const [text, setText] = useState("");
  const [lang, setLang] = useLang();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const secret = findSecrets(text).length > 0;
  const hidden = secret || text === "" ? 0 : (redactPii(text).text.match(/\[[A-Z]+_\d+\]/g) ?? []).length;

  /** An answer belongs to one exact text. */
  const edited = () => {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setResult(null);
    setProblem(null);
  };
  const ask = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy || secret) return;
    if (!text.trim()) return setProblem("Paste the message first.");
    const ctl = new AbortController();
    pending.current = ctl;
    setBusy(true);
    setResult(null);
    setProblem(null);
    try {
      const r = await api<Result>("ai/scan", { body: { text, lang }, signal: ctl.signal, timeoutMs: 90_000 });
      if (pending.current === ctl) setResult(r);
    } catch (err) {
      if (pending.current === ctl)
        setProblem(`${say(err)} Until you have an answer, treat the message as a scam.`);
    } finally {
      if (pending.current === ctl) setBusy(false);
    }
  };
  const head = result && headline(result);

  return (
    <div className="bench">
      <form className="bench-in" onSubmit={ask}>
        <label htmlFor="scan-text">The message you’re unsure about</label>
        <textarea
          id="scan-text"
          rows={9}
          maxLength={MAX}
          value={text}
          placeholder="Paste a DM, an email, a post or a whole chat"
          aria-describedby="scan-hint"
          onChange={(e) => {
            setText(e.target.value);
            edited();
          }}
        />
        <LangSwitch
          lang={lang}
          set={(l) => {
            setLang(l);
            edited();
          }}
        />
        <button type="submit" className="button" aria-disabled={busy || secret}>
          {busy ? "Reading it…" : "Is this a scam?"}
        </button>
        <p className="aside" id="scan-hint">
          {hidden > 0
            ? `${hidden} personal ${hidden === 1 ? "detail is" : "details are"} swapped for placeholders before the AI sees it. `
            : ""}
          The text isn’t stored.
        </p>
      </form>
      <div className="bench-out" aria-live="polite" aria-busy={busy}>
        {secret ? (
          <div className="finding" data-level="high">
            <p className="finding-word">Stop. That’s a recovery phrase or a private key.</p>
            <p>
              It stayed in your browser and nothing was sent. Take it out of the text. If you ever typed it
              into a site or sent it to someone, move your money to a new wallet now.
            </p>
            <p>
              <a className="more" href="/docs/hit">
                What to do if someone has it
              </a>
            </p>
          </div>
        ) : problem ? (
          <p className="says" data-bad="true">
            {problem}
          </p>
        ) : busy ? (
          <p className="bench-idle">
            First the links and addresses are checked against the threat list. Then the AI reads it, on a
            machine that was verified first.
          </p>
        ) : result && head ? (
          <div className="finding" data-level={head.level}>
            <p className="finding-word">{head.word}</p>
            {result.ai && (
              <>
                <p lang={lang}>{result.ai.summary}</p>
                {result.ai.points.length > 0 && (
                  <ul lang={lang}>
                    {result.ai.points.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {result.findings.length > 0 && (
              <>
                <p className="finding-from">Found by fixed rules, not by the AI</p>
                <ul>
                  {result.findings.map((f, i) => (
                    <li key={i}>{f.message}</li>
                  ))}
                </ul>
              </>
            )}
            {result.aiLimitReached ? (
              <p className="aside">
                You’ve used up your AI answers for today. The rules above still run, as often as you like.
              </p>
            ) : !result.ai ? (
              <p className="aside">
                The AI didn’t answer this time, so this comes from the fixed rules alone. A scam without a
                known link or address can slip past them.
              </p>
            ) : head.level === "low" ? (
              <p className="aside">
                That isn’t a promise. If it asks you to connect, sign, pay or hurry, check with the sender
                another way first.
              </p>
            ) : (
              <p className="aside">
                If it already cost you something, <a href="/threat-list#try">report it</a> so the next person
                gets a warning.
              </p>
            )}
          </div>
        ) : (
          <p className="bench-idle">
            The answer appears here: what it wants from you, what gives it away, and what to do.
          </p>
        )}
      </div>
    </div>
  );
}
