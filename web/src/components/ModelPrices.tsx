import { useEffect, useState } from "react";

interface Model {
  id: string;
  name: string;
  description: string;
  pricing: { prompt: string; completion: string };
}

/** Dollars per token, as the API lists them, to dollars per million. */
const perMillion = (perToken: string) => {
  const usd = Number(perToken) * 1e6;
  return `$${usd.toFixed(usd < 0.1 || Math.round(usd * 1000) % 10 ? 3 : 2)}`;
};

/** The live list, so the page never shows a price the API does not charge. */
export default function ModelPrices() {
  const [models, setModels] = useState<Model[] | null | "failed">(null);
  useEffect(() => {
    const stop = new AbortController();
    fetch("/api/ai/v1/models", { credentials: "omit", signal: stop.signal })
      .then((r) => (r.ok ? (r.json() as Promise<{ data: Model[] }>) : Promise.reject(new Error("no list"))))
      .then(
        (d) => setModels(d.data),
        () => stop.signal.aborted || setModels("failed"),
      );
    return () => stop.abort();
  }, []);

  if (models === "failed")
    return <p className="bench-idle">The prices could not be read. Reload the page to try again.</p>;
  if (!models)
    return (
      <p className="bench-idle" role="status">
        Reading the prices…
      </p>
    );
  return (
    <div className="prices">
      <table>
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">It reads</th>
            <th scope="col">It writes</th>
          </tr>
        </thead>
        <tbody>
          {models.map((m) => (
            <tr key={m.id}>
              <th scope="row">
                {m.name} <span>{m.description}</span>
                <code translate="no">{m.id}</code>
              </th>
              <td>{perMillion(m.pricing.prompt)}</td>
              <td>{perMillion(m.pricing.completion)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="aside">
        For a million tokens, which is about 750,000 English words. Thinking counts as writing.
      </p>
    </div>
  );
}
