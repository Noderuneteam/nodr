import { useEffect, useState, type SyntheticEvent } from "react";
import { isAddress } from "viem";
import { short } from "../lib/explain";
import { api, say } from "../lib/session";
import { facts, WORD, type TokenReport } from "../lib/token-check";

const TROUBLE = {
  busy: "Many people are checking right now. Try again in a few seconds.",
  token_unavailable:
    "The chain did not answer, so we know nothing yet. Don’t buy on this. Try again in a minute.",
  not_a_token:
    "There is no token at this address on Robinhood Chain. Copy it again from where you found it, and check that it is not a wallet.",
};
const LEVEL = { ALLOW: undefined, WARN: "medium", BLOCK: "high" } as const;

export default function TokenCheck() {
  const [token, setToken] = useState("");
  const [report, setReport] = useState<TokenReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const run = async (text: string) => {
    const address = text.trim();
    setReport(null);
    if (!isAddress(address, { strict: false }))
      return setProblem(
        address
          ? "That isn’t a token address. It starts with 0x and has 42 characters."
          : "Paste the address of a token.",
      );
    setBusy(true);
    setProblem(null);
    try {
      setReport(
        await api<TokenReport>("token-check", { body: { address }, anonymous: true, timeoutMs: 45_000 }),
      );
    } catch (err) {
      setProblem(say(err, TROUBLE));
    } finally {
      setBusy(false);
    }
  };

  // Other pages link here with the address behind a #, which a browser never sends to a server.
  useEffect(() => {
    const given = location.hash.slice(1);
    if (!isAddress(given, { strict: false })) return;
    setToken(given);
    void run(given);
  }, []);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    if (!busy) void run(token);
  };

  return (
    <div className="bench">
      <form className="bench-in" onSubmit={submit} noValidate>
        <label htmlFor="tk-address">Token to check</label>
        <input
          id="tk-address"
          value={token}
          spellCheck={false}
          autoComplete="off"
          placeholder="0x…"
          aria-describedby="tk-note"
          disabled={busy}
          onChange={(e) => {
            setToken(e.target.value);
            setProblem(null);
            setReport(null);
          }}
        />
        <p className="aside" id="tk-note">
          Free, and no sign-in. The test is a simulation: nothing is bought and nothing is sent.
        </p>
        <div className="actions">
          <button type="submit" className="button" aria-disabled={busy}>
            {busy ? "Testing a sale…" : report ? "Check again" : "Check token"}
          </button>
        </div>
      </form>
      <div className="bench-out" aria-live="polite">
        {problem ? (
          <p className="problem" role="alert">
            {problem}
          </p>
        ) : report ? (
          <Result report={report} />
        ) : (
          <p className="bench-idle">
            {busy
              ? "Buying and selling it in a simulation. A few seconds."
              : "Here you’ll see if it can be sold again, what it takes from a trade and who can change its rules."}
          </p>
        )}
      </div>
    </div>
  );
}

function Result({ report: r }: { report: TokenReport }) {
  const reasons = r.findings.filter((f) => f.severity !== "info");
  return (
    <div className="finding" data-level={LEVEL[r.verdict]}>
      <p className="finding-word">{WORD[r.verdict]}</p>
      <p>
        {r.known
          ? `This is the real ${r.symbol}.`
          : `${r.symbol ?? "A token without a plain name"}, ${short(r.address)}.`}{" "}
        {r.verdict === "ALLOW" && "It can still lose all its value: we test the token, not the price."}
      </p>
      {reasons.length > 0 && (
        <ul>
          {reasons.map((f) => (
            <li key={f.code}>{f.message}</li>
          ))}
        </ul>
      )}
      <ul className="rows">
        {facts(r).map((f) => (
          <li key={f.ask}>
            <strong>{f.ask}</strong>
            <span>{f.answer}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
