import { useEffect, useState } from "react";
import { NODR } from "../lib/chain";
import { standing } from "../lib/nodr";
import { api, say, useAccount } from "../lib/session";
import { connectOrSignIn } from "../scripts/account";

interface Terms {
  live: boolean;
  holderMin?: string;
  discountGpuPercent?: number;
  aiPerDay?: number;
  aiPerDayHolder?: number;
}
interface Perks {
  ai: { usedToday: number; perDay: number };
  token: { holder: boolean; average7d: string; holderMin: string } | null;
}
const whole = (n: number) => Math.floor(n).toLocaleString("en-US");

/** What $NODR does here, how far this wallet is, and the one real address. */
export default function Nodr() {
  const account = useAccount();
  const [terms, setTerms] = useState<Terms | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let here = true;
    setProblem(null);
    api<Terms>("token", { anonymous: true }).then(
      (t) => here && setTerms(t),
      (err: unknown) => here && setProblem(say(err)),
    );
    return () => {
      here = false;
    };
  }, [turn]);

  return (
    <div className="nodr">
      {problem ? (
        <div className="app-problem" role="status">
          <p>{problem}</p>
          <button type="button" className="button" onClick={() => setTurn(turn + 1)}>
            Try again
          </button>
        </div>
      ) : !terms ? (
        <p className="bench-idle" role="status">
          One moment…
        </p>
      ) : (
        <>
          {account.signedIn && account.address ? (
            <Yours key={account.address} me={account.address} terms={terms} />
          ) : (
            <div className="nodr-you">
              <p className="gate-why">See how far your wallet is.</p>
              <button
                type="button"
                className="button"
                aria-disabled={account.busy !== null}
                onClick={connectOrSignIn}
              >
                {account.address ? "Sign in" : "Connect wallet"}
              </button>
              <p className="aside" role="status">
                {account.says ??
                  "You sign a short text message. It’s free, and your tokens stay where they are."}
              </p>
            </div>
          )}
          {terms.live && (
            <table className="nodr-terms">
              <thead>
                <tr>
                  <th scope="col">What you get</th>
                  <th scope="col">Everyone</th>
                  <th scope="col">Holders</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">
                    <a href="#gpus">Machines</a>
                  </th>
                  <td>Listed price</td>
                  <td>Up to {terms.discountGpuPercent}% off, never below our own cost</td>
                </tr>
                <tr>
                  <th scope="row">
                    <a href="/ai#try">Private AI</a>
                  </th>
                  <td>{terms.aiPerDay} answers a day</td>
                  <td>{terms.aiPerDayHolder} answers a day</td>
                </tr>
              </tbody>
            </table>
          )}
        </>
      )}
      <RealOne me={account.signedIn ? account.address : null} />
    </div>
  );
}

function Yours({ me, terms }: { me: string; terms: Terms }) {
  const [perks, setPerks] = useState<Perks | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let here = true;
    api<Perks>("perks").then(
      (p) => here && setPerks(p),
      (err: unknown) => here && setProblem(say(err)),
    );
    // Only helps to explain the average. Without an answer the rest still stands.
    void import("../scripts/nodr")
      .then((m) => m.heldNow(me))
      .then(
        (raw) => here && setHeld(Number(raw / 10n ** 18n)),
        () => undefined,
      );
    return () => {
      here = false;
    };
  }, [me]);

  if (problem)
    return (
      <p className="says" data-bad="true" role="status">
        {problem}
      </p>
    );
  if (!perks) return <p className="bench-idle">Looking at your wallet…</p>;
  if (!perks.token) return <p className="bench-idle">Holding $NODR changes nothing here yet.</p>;
  const { holder } = perks.token;
  const average = Number(perks.token.average7d);
  const needed = Number(perks.token.holderMin);
  return (
    <div className="nodr-you" data-holder={holder}>
      <p className="nodr-word">
        {holder ? "You count as a holder." : `${whole(average)} of ${whole(needed)}`}
      </p>
      <div className="nodr-bar" aria-hidden="true">
        <i style={{ transform: `scaleX(${Math.min(1, average / needed)})` }} />
      </div>
      <p>{standing({ holder, average, needed, held })}</p>
      <dl className="expect">
        <dt>Average over 7 days</dt>
        <dd>{whole(average)} NODR</dd>
        {held !== null && (
          <>
            <dt>In your wallet now</dt>
            <dd>{whole(held)} NODR</dd>
          </>
        )}
        <dt>AI answers today</dt>
        <dd>
          {perks.ai.usedToday} of {perks.ai.perDay} used
        </dd>
        {holder && (
          <>
            <dt>Machines</dt>
            <dd>Up to {terms.discountGpuPercent}% off</dd>
          </>
        )}
      </dl>
    </div>
  );
}

function RealOne({ me }: { me: string | null }) {
  const [says, setSays] = useState<string | null>(null);
  const list = async () => {
    setSays("Look at your wallet.");
    try {
      await (await import("../scripts/nodr")).listInWallet(me!);
      setSays("Your wallet has it now.");
    } catch (err) {
      setSays(err instanceof Error ? err.message : "That didn’t work.");
    }
  };
  return (
    <section className="nodr-real">
      <h2>The only real one</h2>
      <p>On Robinhood Chain. Any other address with this name is a copy.</p>
      <code className="codebox" translate="no">
        {NODR}
      </code>
      <div className="actions">
        <button
          type="button"
          className="button is-second"
          onClick={() =>
            void navigator.clipboard.writeText(NODR).then(
              () => setSays("Copied."),
              () => setSays("Your browser didn’t allow it. Select the address instead."),
            )
          }
        >
          Copy the address
        </button>
        {me && (
          <button type="button" className="button is-second" onClick={() => void list()}>
            Add it to your wallet
          </button>
        )}
        <a
          className="more"
          href={`https://ponsfamily.com/launchpad/${NODR.toLowerCase()}`}
          target="_blank"
          rel="noreferrer"
        >
          Its page on Pons
        </a>
        <a className="more" href="/docs/token">
          What its code can and can’t do
        </a>
      </div>
      <p className="aside" role="status">
        {says}
      </p>
    </section>
  );
}
