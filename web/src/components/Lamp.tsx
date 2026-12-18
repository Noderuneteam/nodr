import { useEffect, useRef, useState } from "react";
import Seal from "./Seal";

interface Case {
  tab: string;
  site: string;
  title: string;
  says: string;
  button: string;
  real: string;
  facts: [string, string][];
  verdict: "BLOCK" | "WARN";
}

const CASES: Case[] = [
  {
    tab: "Log in",
    site: "claim-portal.example",
    title: "Sign in",
    says: "Sign this message to prove you own this wallet. This will not cost any gas.",
    button: "Sign",
    real: "A permission, not a login",
    facts: [
      ["Who", "A personal wallet"],
      ["What", "All your USDG"],
      ["Until", "Forever, in practice"],
    ],
    verdict: "BLOCK",
  },
  {
    tab: "Upgrade",
    site: "smart-upgrade.example",
    title: "Enable smart account",
    says: "Upgrade your wallet for faster, cheaper transactions.",
    button: "Upgrade",
    real: "Hands over your wallet",
    facts: [
      ["Who", "A contract nobody knows"],
      ["What", "Every asset you hold"],
      ["How", "EIP-7702: it acts as you"],
    ],
    verdict: "BLOCK",
  },
  {
    tab: "List an NFT",
    site: "nft-offers.example",
    title: "Confirm listing",
    says: "List your item to receive offers from collectors.",
    button: "List item",
    real: "Gives the item away",
    facts: [
      ["You give", "Your NFT"],
      ["You get", "Nothing"],
      ["Who", "Anyone who fills the order"],
    ],
    verdict: "BLOCK",
  },
  {
    tab: "Other network",
    site: "rewards-hub.example",
    title: "Verify eligibility",
    says: "Sign to check whether your wallet qualifies for rewards.",
    button: "Verify",
    real: "Works on another chain",
    facts: [
      ["Where", "Not Robinhood Chain"],
      ["What", "Your tokens over there"],
      ["Why", "You won’t be watching"],
    ],
    verdict: "BLOCK",
  },
  {
    tab: "Pay gasless",
    site: "checkout.example",
    title: "Authorize payment",
    says: "Approve this payment. The store covers the network fee.",
    button: "Authorize",
    real: "Sends money by itself",
    facts: [
      ["Who", "The address shown"],
      ["What", "The exact USDG amount"],
      ["When", "The moment it is sent"],
    ],
    verdict: "WARN",
  },
];

/**
 * A wallet request under an ultraviolet lamp. The cover is what the wallet shows; the hidden ink is
 * what the request does. The lamp follows the pointer, wanders by itself when left alone, and can be left on.
 */
export default function Lamp() {
  const [at, setAt] = useState(0);
  const [on, setOn] = useState(false);
  const note = useRef<HTMLDivElement>(null);
  const aim = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const el = note.current;
    if (!el) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    let pos = { x: 0.3, y: 0.34 };
    const place = () => {
      el.style.setProperty("--x", `${(pos.x * 100).toFixed(2)}%`);
      el.style.setProperty("--y", `${(pos.y * 100).toFixed(2)}%`);
      el.style.setProperty("--tx", ((pos.x - 0.5) * (aim.current ? 1 : 0.35)).toFixed(3));
      el.style.setProperty("--ty", ((pos.y - 0.5) * (aim.current ? 1 : 0.35)).toFixed(3));
    };
    const tick = (now: number) => {
      const t = now / 1000;
      const goal = aim.current ?? { x: 0.36 + 0.16 * Math.sin(t * 0.5), y: 0.52 + 0.32 * Math.sin(t * 0.72) };
      const k = aim.current ? 0.16 : 0.04;
      pos = { x: pos.x + (goal.x - pos.x) * k, y: pos.y + (goal.y - pos.y) * k };
      place();
      frame = requestAnimationFrame(tick);
    };
    if (still) {
      pos = { x: 0.35, y: 0.5 };
      place();
    }
    const io = new IntersectionObserver(([e]) => {
      cancelAnimationFrame(frame);
      if (e?.isIntersecting && !still) frame = requestAnimationFrame(tick);
    });
    io.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      io.disconnect();
    };
  }, []);

  const follow = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    aim.current = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const leave = () => (aim.current = null);
  const c = CASES[at]!;
  return (
    <div className="lamp">
      <div
        className={on ? "request is-on" : "request"}
        ref={note}
        onPointerMove={follow}
        onPointerDown={follow}
        onPointerLeave={leave}
        onPointerCancel={leave}
      >
        <div className="note-face" role="group" aria-label="What the wallet shows">
          <Seal of={c.site} className="seal note-seal" />
          <p className="note-site">{c.site}</p>
          <p className="note-title">{c.title}</p>
          <p className="note-says">{c.says}</p>
          <div className="note-buttons" aria-hidden="true">
            <span>Cancel</span>
            <span>{c.button}</span>
          </div>
          <p className="note-micro" aria-hidden="true">
            {"what the site wants you to read ".repeat(12)}
          </p>
        </div>
        <div className="note-uv" role="group" aria-label="What the request really does">
          <Seal of={c.site} torn={1} className="seal note-seal" key={at} />
          <p className="note-site">What it really does</p>
          <p className="note-title">{c.real}</p>
          <dl>
            {c.facts.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <p className="note-verdict" data-v={c.verdict}>
            {c.verdict}
          </p>
          <p className="note-micro" aria-hidden="true">
            {"what you would be signing ".repeat(15)}
          </p>
        </div>
        <span className="note-glow" aria-hidden="true" />
      </div>
      <div className="note-under">
        <div className="note-tabs" role="group" aria-label="Kinds of request">
          {CASES.map((x, i) => (
            <button type="button" key={x.tab} aria-pressed={i === at} onClick={() => setAt(i)}>
              {x.tab}
            </button>
          ))}
        </div>
        <button type="button" className="note-hold" aria-pressed={on} onClick={() => setOn(!on)}>
          {on ? "Lamp off" : "Light it all"}
        </button>
      </div>
    </div>
  );
}
