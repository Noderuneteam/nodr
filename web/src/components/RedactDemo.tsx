import { useState } from "react";
import { findSecrets, redactPii } from "../../../packages/ai/src/guard";

// The phrase below is the public test phrase every wallet developer knows. It guards nothing.
const SAMPLES = [
  {
    label: "A support DM",
    text: "Hi, this is Dana from Wallet Support. We noticed unusual activity. Validate your wallet within 30 minutes at https://wallet-sync.example or your funds will be frozen.",
  },
  {
    label: "One with your details in it",
    text: "Your refund is ready! Reply to refunds@wallet-sync.example. We have you as rina.k@mail.example, phone +62 812 3456 7890, card 4111 1111 1111 1111 exp 12/28. Confirm to receive 500 USDG.",
  },
  {
    label: "One with a recovery phrase",
    text: "Is this safe to send them? test test test test test test test test test test test junk",
  },
];

/** Shows what a model would receive, using the same guard the server runs. Nothing is sent. */
export default function RedactDemo() {
  const [text, setText] = useState(SAMPLES[1]!.text);
  const secret = findSecrets(text).length > 0;
  const parts = redactPii(text).text.split(/(\[[A-Z]+_\d+\])/);
  return (
    <div className="redact">
      <div className="switch" role="group" aria-label="Sample messages">
        {SAMPLES.map((s) => (
          <button type="button" key={s.label} aria-pressed={text === s.text} onClick={() => setText(s.text)}>
            {s.label}
          </button>
        ))}
      </div>
      <div className="redact-pair">
        <label>
          What you paste
          <textarea value={text} rows={8} maxLength={2000} onChange={(e) => setText(e.target.value)} />
        </label>
        <div role="status">
          <p>What the AI receives</p>
          {secret ? (
            <div className="redact-out is-stopped">
              <strong>Nothing.</strong> There is a recovery phrase or a private key in there, so the message
              stops before any AI sees it.
            </div>
          ) : (
            <div className="redact-out">
              {parts.map((p, i) => (i % 2 ? <mark key={`${i}${p}`}>{p}</mark> : p))}
            </div>
          )}
        </div>
      </div>
      <p className="aside">
        This demo runs in your browser and sends nothing. Don’t type a real recovery phrase here, or on any
        website.
      </p>
    </div>
  );
}
