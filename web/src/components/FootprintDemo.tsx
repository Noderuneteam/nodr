import { useState } from "react";
import { EXPOSURE } from "../lib/exposure";

// The same signals and maximum points as packages/privacy/src/footprint.ts.
const HABITS = [
  {
    max: 35,
    say: "I send money straight between my own wallets",
    fix: "Move it through a stealth address instead.",
  },
  { max: 30, say: "My first deposit came from an exchange", fix: "Keep that wallet for deposits only." },
  { max: 15, say: "I cash out to an exchange from this wallet", fix: "Use a separate wallet for exchanges." },
  { max: 10, say: "I forward the exact amount I just received", fix: "Split it, or wait." },
  {
    max: 10,
    say: "I’m active at the same hours every day",
    fix: "Vary the times, if where you live matters.",
  },
  {
    max: 10,
    say: "I use one address for everything",
    fix: "One wallet to trade, one for apps, one to hold.",
  },
] as const;
/** The same limits as the report of a real wallet. */
const level = (score: number) => (score < 25 ? "low" : score < 55 ? "medium" : "high");

/** Tick the habits you have and see how much each one gives away. */
export default function FootprintDemo() {
  const [on, setOn] = useState<readonly boolean[]>([true, true, false, false, false, false]);
  const score = Math.min(
    100,
    HABITS.reduce((sum, h, i) => sum + (on[i] ? h.max : 0), 0),
  );
  return (
    <div className="habits">
      <fieldset>
        <legend>Tick what’s true for your wallet</legend>
        {HABITS.map((h, i) => (
          <label key={h.say}>
            <input
              type="checkbox"
              checked={on[i]}
              onChange={() => setOn(on.map((v, k) => (k === i ? !v : v)))}
            />
            <span>
              {h.say}
              <small>{h.fix}</small>
            </span>
            <b>up to {h.max}</b>
          </label>
        ))}
      </fieldset>
      <div className="habits-score" data-level={level(score)} role="status">
        <p className="habits-number">{score}</p>
        <div className="habits-bar" aria-hidden="true">
          <i style={{ transform: `scaleX(${score / 100})` }} />
        </div>
        <p>
          <strong>Exposure is {level(score)}.</strong> {EXPOSURE[level(score)]}
        </p>
        <p className="aside">
          This is the most each habit can add. The real report reads your public history and shows the
          evidence behind every point.
        </p>
      </div>
    </div>
  );
}
