import { useEffect, useState } from "react";
import { ago, checkAgain, forgetChecks, savedChecks, type SavedCheck } from "../lib/checks";
import { markFor } from "../lib/explain";

/** This visitor's own checks, read from this browser. */
export default function YourChecks() {
  const [checks, setChecks] = useState<SavedCheck[]>([]);
  useEffect(() => {
    const read = () => setChecks(savedChecks());
    read();
    addEventListener("checkschange", read);
    addEventListener("storage", read);
    return () => {
      removeEventListener("checkschange", read);
      removeEventListener("storage", read);
    };
  }, []);

  if (checks.length === 0)
    return <p className="bench-idle">Nothing yet. Your checks show up here, on this device only.</p>;
  return (
    <div className="checked">
      <ul>
        {checks.map((c) => (
          <li key={`${c.at} ${c.label}`}>
            <button type="button" className="quiet" title="Check it again" onClick={() => checkAgain(c)}>
              {c.label}
            </button>
            <mark data-mark={markFor(c.verdict)}>{c.verdict}</mark>
            <span>{ago(c.at)}</span>
          </li>
        ))}
      </ul>
      <button type="button" className="button" onClick={forgetChecks}>
        Forget them all
      </button>
    </div>
  );
}
