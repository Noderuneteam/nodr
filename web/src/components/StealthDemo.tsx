import { useEffect, useState } from "react";
import {
  formatMetaAddress,
  generateStealthAddress,
  generateStealthKeys,
  isMyAnnouncement,
  type GeneratedStealthAddress,
  type StealthKeys,
} from "../../../packages/privacy/src/stealth";

const PAYERS = ["A client", "Your friend", "A stranger", "Your employer", "A buyer", "Your old roommate"];
const AMOUNTS = [1200, 45, 8, 3400, 260, 30];

interface Payment extends GeneratedStealthAddress {
  from: string;
  amount: number;
}

const payment = (keys: StealthKeys, i: number): Payment => ({
  ...generateStealthAddress(keys),
  from: PAYERS[i]!,
  amount: AMOUNTS[i]!,
});

/** Real stealth addresses from throwaway keys, made in the page by the code the app uses. */
export default function StealthDemo() {
  const [keys, setKeys] = useState<StealthKeys | null>(null);
  const [paid, setPaid] = useState<Payment[]>([]);
  const [mine, setMine] = useState(false);
  // Made after the page loads: keys must never be baked into the published HTML.
  // The first two payments come in by themselves, so there is something to look at.
  useEffect(() => {
    const made = generateStealthKeys();
    setKeys(made);
    const timers = [600, 1700].map((ms, i) =>
      setTimeout(() => setPaid((p) => (p.length === i ? [...p, payment(made, i)] : p)), ms),
    );
    return () => timers.forEach(clearTimeout);
  }, []);
  const full = paid.length === PAYERS.length;

  const pay = () => {
    if (!keys || full) return;
    setPaid((p) => (p.length < PAYERS.length ? [...p, payment(keys, p.length)] : p));
  };
  const meta = keys ? formatMetaAddress(keys) : "";

  return (
    <div className="stealth">
      <div className="stealth-you">
        <p>The only thing you share</p>
        <code>{meta ? `${meta.slice(0, 22)}…${meta.slice(-10)}` : "Making keys…"}</code>
        <button type="button" className="button" onClick={pay} disabled={!keys || full}>
          {paid.length === 0 ? "Get paid" : full ? "That’s everyone" : "Get paid again"}
        </button>
      </div>
      <div className="stealth-chain">
        <div className="switch" role="group" aria-label="Who is looking">
          <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>
            What everyone sees
          </button>
          <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>
            What you see
          </button>
        </div>
        <ul aria-live="polite">
          {paid.length === 0 && <li className="stealth-empty">No payments yet. Press “Get paid”.</li>}
          {paid.map((p) => (
            <li key={p.stealthAddress}>
              <code>
                {p.stealthAddress.slice(0, 10)}…{p.stealthAddress.slice(-6)}
              </code>
              <span>
                {mine && keys && isMyAnnouncement(p, keys)
                  ? `Yours, from ${p.from.toLowerCase()}`
                  : "Unknown owner"}
              </span>
              <strong>{p.amount.toLocaleString("en-US")} USDG</strong>
            </li>
          ))}
        </ul>
        <p className="stealth-sum" role="status">
          {paid.length === 0
            ? " "
            : mine
              ? `You have ${paid.reduce((a, p) => a + p.amount, 0).toLocaleString("en-US")} USDG in ${paid.length} ${paid.length === 1 ? "place" : "places"}.`
              : paid.length === 1
                ? "One address with one payment and no past."
                : `${paid.length} addresses. Nothing on chain says they share an owner.`}
        </p>
      </div>
      <p className="aside">
        These are real addresses, but only for practice, and the payments are pretend. Don’t send money to
        them: their keys are gone when you close this page.
      </p>
    </div>
  );
}
