import { useEffect, useState } from "react";
import { ago, checkAgain } from "../lib/checks";
import { short } from "../lib/explain";

interface Token {
  address: string;
  symbol: string | null;
  times: number;
  checkedHour: string;
  listed: boolean;
}

const when = (hour: string) => {
  const t = Date.parse(hour);
  return Date.now() - t < 3_600_000 ? "this hour" : ago(t);
};

/** Tokens anyone looked up here. The server knows the hour of the last check, not who asked. */
export default function CheckedTokens() {
  const [tokens, setTokens] = useState<Token[] | null | "failed">(null);
  useEffect(() => {
    const stop = new AbortController();
    const read = () =>
      fetch("/api/v1/checks/tokens", { credentials: "omit", signal: stop.signal })
        .then((r) =>
          r.ok ? (r.json() as Promise<{ tokens: Token[] }>) : Promise.reject(new Error("no list")),
        )
        .then(
          (d) => setTokens(d.tokens),
          () => stop.signal.aborted || setTokens((t) => (Array.isArray(t) ? t : "failed")),
        );
    void read();
    let later: ReturnType<typeof setTimeout>;
    // The server writes the list after it has answered, so a new check needs a moment to show.
    const soon = () => {
      clearTimeout(later);
      later = setTimeout(() => void read(), 1_500);
    };
    addEventListener("checkschange", soon);
    return () => {
      stop.abort();
      clearTimeout(later);
      removeEventListener("checkschange", soon);
    };
  }, []);

  if (tokens === "failed")
    return <p className="bench-idle">The list could not be read. Reload the page to try again.</p>;
  if (!tokens)
    return (
      <p className="bench-idle" role="status">
        Reading the list…
      </p>
    );
  if (tokens.length === 0) return <p className="bench-idle">No token was checked in the last 30 days.</p>;
  return (
    <div className="prices looked-up">
      <table>
        <thead>
          <tr>
            <th scope="col">It calls itself</th>
            <th scope="col">Threat list</th>
            <th scope="col">Checked</th>
          </tr>
        </thead>
        <tbody>
          {tokens.map((t) => (
            <tr key={t.address}>
              <th scope="row">
                {t.symbol ?? "A name we don’t repeat"}
                <button
                  type="button"
                  className="quiet"
                  title={t.address}
                  aria-label={`Check ${t.address}`}
                  onClick={() => checkAgain({ paste: t.address, wallet: "" })}
                >
                  <code translate="no">{short(t.address)}</code>
                </button>
              </th>
              <td>{t.listed ? <mark data-mark="block">On it</mark> : "Not on it"}</td>
              <td>
                {t.times === 1 ? "once" : `${t.times.toLocaleString("en-US")} times`}
                <span>{when(t.checkedHour)}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="aside">
        Any token can call itself USDG, so go by the address. “Not on it” means nobody has proved it bad yet.
        It does not mean safe.
      </p>
    </div>
  );
}
