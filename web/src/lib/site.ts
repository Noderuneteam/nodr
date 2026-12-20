/** Every page the header, the footer and the docs sidebar link to. */
export const TOOLS = [
  { href: "/check", name: "Check" },
  { href: "/threat-list", name: "Threat list" },
  { href: "/ai", name: "Private AI" },
  { href: "/privacy", name: "Privacy" },
  { href: "/machines", name: "Machines" },
  { href: "/agents", name: "Agents" },
] as const;

export interface Doc {
  href: string;
  title: string;
  group: "Start" | "Tools" | "Account" | "Reference";
  foot?: boolean;
}

export const DOCS: Doc[] = [
  { href: "/docs", title: "Start here", group: "Start", foot: true },
  { href: "/docs/stay-safe", title: "Stay safe", group: "Start", foot: true },
  { href: "/docs/hit", title: "If you got hit", group: "Start", foot: true },
  { href: "/docs/check", title: "Check a request", group: "Tools" },
  { href: "/docs/extension", title: "Warnings before your wallet opens", group: "Tools", foot: true },
  { href: "/docs/report", title: "Report a scam", group: "Tools" },
  { href: "/docs/ai", title: "Ask the private AI", group: "Tools" },
  { href: "/docs/ai-api", title: "Use the AI in your own tools", group: "Tools" },
  { href: "/docs/stealth", title: "Stealth addresses", group: "Tools" },
  { href: "/docs/footprint", title: "Footprint", group: "Tools" },
  { href: "/docs/machines", title: "Rent a machine", group: "Tools" },
  { href: "/docs/task-board", title: "Give an agent a list of tasks", group: "Tools" },
  { href: "/docs/gpu-api", title: "Let an agent rent a GPU", group: "Tools" },
  { href: "/docs/agent-wallet", title: "Let an agent pay", group: "Tools" },
  { href: "/docs/pay", title: "Sign in and pay", group: "Account", foot: true },
  { href: "/docs/data", title: "What we keep", group: "Account", foot: true },
  { href: "/docs/token", title: "The $NODR token", group: "Reference", foot: true },
  { href: "/docs/findings", title: "Every warning explained", group: "Reference", foot: true },
  { href: "/docs/rules", title: "How a BLOCK is decided", group: "Reference" },
  { href: "/docs/limits", title: "What Noderune can’t do", group: "Reference" },
  { href: "/docs/verify", title: "Check our proofs", group: "Reference" },
  { href: "/docs/api", title: "API", group: "Reference" },
  { href: "/docs/words", title: "Words explained", group: "Reference" },
];
