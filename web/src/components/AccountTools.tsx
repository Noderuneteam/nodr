import { useEffect, useState } from "react";
import { when } from "../lib/money";
import { api } from "../lib/session";

/** What one tool has to say about this account. `live` marks something that is going on right now. */
interface State {
  text: string;
  live?: boolean;
}
interface Tool {
  name: string;
  href: string;
  go: string;
  read(address: string): Promise<State>;
}

const OPEN = ["queued", "launching", "running", "stopping"];
const many = (n: number, one: string, more = `${one}s`) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : more}`;

const TOOLS: Tool[] = [
  {
    name: "Machines",
    href: "/machines#try",
    go: "Open machines",
    async read() {
      const [{ jobs }, market] = await Promise.all([
        api<{ jobs: { status: string; endsAt: string | null }[] }>("compute/jobs"),
        api<{ enabled: boolean; access: string }>("compute/offers"),
      ]);
      const open = jobs.filter((j) => OPEN.includes(j.status));
      if (open.length) {
        const ends = open.flatMap((j) => (j.endsAt ? [j.endsAt] : [])).sort()[0];
        return {
          text: `${many(open.length, "machine")} on.${ends ? ` ${open.length === 1 ? "It switches" : "The first switches"} itself off ${when(ends)}.` : ""}`,
          live: true,
        };
      }
      if (!market.enabled) return { text: "Rentals are closed right now." };
      if (market.access === "admins")
        return { text: "Nothing running. Rentals are in closed testing, for invited wallets only." };
      return {
        text: jobs.length
          ? "Nothing running. Your past rentals are kept there."
          : "Nothing running. You have not rented one yet.",
      };
    },
  },
  {
    name: "Private AI",
    href: "/ai#try",
    go: "Ask it",
    async read() {
      const { ai } = await api<{ ai: { usedToday: number; perDay: number } }>("perks");
      const left = Math.max(0, ai.perDay - ai.usedToday);
      return {
        text: left
          ? `${left} of ${many(ai.perDay, "free answer")} left today.`
          : `You used all ${many(ai.perDay, "free answer")} for today.`,
      };
    },
  },
  {
    name: "$NODR",
    href: "/app#nodr",
    go: "See how far you are",
    async read() {
      const [{ token }, offer] = await Promise.all([
        api<{ token: { holder: boolean; average7d: string; holderMin: string } | null }>("perks"),
        api<{ discountGpuPercent?: number; aiPerDayHolder?: number }>("token", { anonymous: true }),
      ]);
      if (!token) return { text: "Holding it changes nothing here yet." };
      const gets = `${offer.discountGpuPercent}% off machines and ${offer.aiPerDayHolder} AI answers a day`;
      if (token.holder) return { text: `You count as a holder: ${gets}.`, live: true };
      const [has, needs] = [token.average7d, token.holderMin].map((n) =>
        Math.floor(Number(n)).toLocaleString("en-US"),
      );
      return { text: `Your 7-day average is ${has} of the ${needs} that bring ${gets}.` };
    },
  },
  {
    name: "Footprint",
    href: "/privacy#footprint",
    go: "See your score",
    async read() {
      const { tracking } = await api<{ tracking: { storedTransfers: number } | null }>("privacy/tracking");
      return tracking
        ? {
            text: `Kept ready, from ${many(tracking.storedTransfers, "public transfer")} of this wallet.`,
            live: true,
          }
        : { text: "Off. We keep none of your transfers." };
    },
  },
  {
    name: "Stealth address",
    href: "/privacy#try",
    go: "Open it",
    async read(address) {
      const { registered } = await api<{ registered: boolean }>(`privacy/stealth/meta/${address}`, {
        anonymous: true,
      });
      return registered
        ? {
            text: "Published. People can pay you without your wallet address showing up in the payment.",
            live: true,
          }
        : { text: "None published for this wallet." };
    },
  },
  {
    name: "Your reports",
    href: "/threat-list#try",
    go: "Report a scam",
    async read() {
      const { reports } = await api<{ reports: { status: string }[] }>("reports");
      if (!reports.length) return { text: "You have not reported anything yet." };
      const listed = reports.filter((r) => r.status === "verified").length;
      const waiting = reports.filter((r) => r.status === "pending" || r.status === "needs_review").length;
      return {
        text: `${many(reports.length, "report")} sent, ${listed} on the threat list${waiting ? `, ${waiting} being checked` : ""}.`,
        live: waiting > 0,
      };
    },
  },
  {
    name: "Check",
    href: "/check",
    go: "Check something",
    // Nothing is stored per account, so there is nothing to ask for.
    read: async () => ({ text: "Always free. We don’t keep what you check, so there is no history here." }),
  },
];

/** Every tool with what it knows about this account. Each line loads on its own, so one that fails leaves the rest alone. */
export default function AccountTools({ address }: { address: string }) {
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    let here = true;
    api<{ admin?: boolean }>("me").then(
      (me) => here && setOwner(me.admin === true),
      () => undefined,
    );
    return () => {
      here = false;
    };
  }, [address]);
  return (
    <section className="mine">
      <h2>Your tools</h2>
      <ul>
        {TOOLS.map((t) => (
          <Line key={t.name} tool={t} address={address} />
        ))}
        {owner && (
          <li data-live="true">
            <h3>Owner</h3>
            <p>
              Withdrawals and reports that wait for you, and the money in the contract. Only owners see this
              line.
            </p>
            <a className="more" href="/admin">
              Open it
            </a>
          </li>
        )}
      </ul>
    </section>
  );
}

function Line({ tool, address }: { tool: Tool; address: string }) {
  const [state, setState] = useState<State | null>(null);
  useEffect(() => {
    let here = true;
    tool.read(address).then(
      (s) => here && setState(s),
      () => here && setState({ text: "We couldn’t read this just now. The tool itself may still work." }),
    );
    return () => {
      here = false;
    };
  }, [tool, address]);
  return (
    <li data-live={state?.live ?? false} aria-busy={state === null}>
      <h3>{tool.name}</h3>
      <p>{state?.text ?? "Reading…"}</p>
      <a className="more" href={tool.href}>
        {tool.go}
      </a>
    </li>
  );
}
