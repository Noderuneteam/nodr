import { useEffect, useRef, useState } from "react";
import type { Request } from "../lib/detect";
import { useLang } from "../lib/lang";
import { api, say, useAccount } from "../lib/session";
import { connectOrSignIn } from "../scripts/account";
import LangSwitch from "./LangSwitch";

interface Answer {
  ai: { summary: string; points: string[]; advice: string } | null;
  aiLimitReached: boolean;
}

/** The AI's words for a request that was just checked. It explains the verdict and cannot change it. */
export default function Plain({ request }: { request: Extract<Request, { kind: "tx" | "typed" }> }) {
  const a = useAccount();
  const [lang, setLang] = useLang();
  const [wanted, setWanted] = useState(false);
  const [state, setState] = useState<"idle" | "busy" | { done: Answer } | { failed: string }>("idle");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const ask = async (l = lang) => {
    pending.current?.abort();
    const ctl = new AbortController();
    pending.current = ctl;
    setState("busy");
    const body =
      request.kind === "tx"
        ? {
            from: request.tx.from,
            to: request.tx.to,
            value: request.tx.value,
            data: request.tx.data,
            lang: l,
          }
        : { signer: request.signer, typedData: request.typedData, lang: l };
    try {
      const r = await api<Answer>(request.kind === "tx" ? "ai/explain-tx" : "ai/explain-typed-data", {
        body,
        signal: ctl.signal,
        timeoutMs: 90_000,
      });
      if (pending.current === ctl) setState({ done: r });
    } catch (err) {
      if (pending.current === ctl) setState({ failed: say(err) });
    }
  };
  // Someone who had to sign in first does not have to press the button again.
  useEffect(() => {
    if (wanted && a.signedIn && state === "idle") void ask();
  });

  if (state === "idle")
    return (
      <div className="plainly">
        <button
          type="button"
          className="button is-second"
          aria-disabled={a.busy !== null}
          onClick={() => {
            setWanted(true);
            if (!a.signedIn) connectOrSignIn();
          }}
        >
          {a.busy === "sign"
            ? "Waiting for your wallet…"
            : wanted && a.address && !a.signedIn
              ? "Sign in to get it"
              : "Explain it in plain words"}
        </button>
        <p className="aside" role="status">
          {a.says ??
            (a.signedIn
              ? "The AI reads the result above. It can’t change it."
              : "For this you sign in with your wallet. The check itself stays free and open.")}
        </p>
      </div>
    );
  return (
    <div className="plainly" aria-live="polite" aria-busy={state === "busy"}>
      {state === "busy" ? (
        <p className="bench-idle">The AI is reading it…</p>
      ) : "failed" in state ? (
        <>
          <p className="says" data-bad="true">
            {state.failed}
          </p>
          <button type="button" className="quiet" onClick={() => void ask()}>
            Try again
          </button>
        </>
      ) : state.done.ai ? (
        <>
          <p className="desk-lead" lang={lang}>
            {state.done.ai.summary}
          </p>
          <ul lang={lang}>
            {state.done.ai.points.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          <p lang={lang}>
            <strong>{state.done.ai.advice}</strong>
          </p>
          <LangSwitch
            lang={lang}
            set={(l) => {
              if (l === lang) return;
              setLang(l);
              void ask(l);
            }}
          />
        </>
      ) : (
        <p className="aside">
          {state.done.aiLimitReached
            ? "You’ve used up your AI answers for today. The verdict above doesn’t need the AI."
            : "The AI didn’t answer this time. The verdict above doesn’t need it."}
        </p>
      )}
    </div>
  );
}
