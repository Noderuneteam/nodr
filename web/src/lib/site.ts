export const X = "https://x.com/noderune";
export const GITHUB = "https://github.com/Noderuneteam/nodr";

/** Every page the header, the footer and the docs sidebar link to. */
export const TOOLS = [
  { href: "/check", name: "Check" },
  { href: "/token-check", name: "Token check" },
  { href: "/permissions", name: "Permissions" },
  { href: "/threat-list", name: "Threat list" },
  { href: "/ai", name: "Private AI" },
  { href: "/privacy", name: "Privacy" },
  { href: "/machines", name: "Machines" },
  { href: "/agents", name: "Agents" },
] as const;

/** The header: three menus that hold every place to go. */
export const MENUS: {
  name: string;
  links: { href: string; name: string; about: string; account?: true }[];
}[] = [
  {
    name: "Shield",
    links: [
      { href: "/check", name: "Check", about: "See what a request would take from you" },
      { href: "/token-check", name: "Token check", about: "Can you sell it again after you buy?" },
      { href: "/permissions", name: "Permissions", about: "Who can still take your tokens" },
      { href: "/threat-list", name: "Threat list", about: "Reported scams that every check blocks" },
      { href: "/docs/extension", name: "Browser extension", about: "A warning before your wallet opens" },
      { href: "/privacy", name: "Privacy", about: "Stealth addresses and your footprint" },
    ],
  },
  {
    name: "Forge",
    links: [
      { href: "/machines", name: "Machines", about: "Rent a GPU or a small computer" },
      { href: "/ai", name: "Private AI", about: "Ask here, or use it in your own tools" },
      { href: "/agents", name: "Agents", about: "Let your agent rent a GPU and pay" },
      { href: "/docs/task-board", name: "Task board", about: "Work for a coding agent while you’re away" },
    ],
  },
  {
    name: "Hub",
    links: [
      { href: "/app", name: "App", about: "Machines, disks and keys in one place" },
      { href: "/account", name: "Account", about: "Your balance, rentals and withdrawals", account: true },
      { href: "/docs", name: "Docs", about: "A guide for every tool" },
      { href: "/docs/token", name: "$NODR", about: "The token, and what holders get" },
      { href: "/changelog", name: "Changelog", about: "What’s new" },
    ],
  },
];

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
  { href: "/docs/token-check", title: "Check a token before you buy", group: "Tools" },
  { href: "/docs/permissions", title: "Take back permissions", group: "Tools" },
  { href: "/docs/extension", title: "Warnings before your wallet opens", group: "Tools", foot: true },
  { href: "/docs/report", title: "Report a scam", group: "Tools" },
  { href: "/docs/ai", title: "Ask the private AI", group: "Tools" },
  { href: "/docs/ai-api", title: "Use the AI in your own tools", group: "Tools" },
  { href: "/docs/stealth", title: "Stealth addresses", group: "Tools" },
  { href: "/docs/footprint", title: "Footprint", group: "Tools" },
  { href: "/docs/machines", title: "Rent a machine", group: "Tools" },
  { href: "/docs/task-board", title: "Give an agent a list of tasks", group: "Tools" },
  { href: "/docs/gpu-api", title: "Let an agent rent a GPU", group: "Tools" },
  { href: "/docs/check-api", title: "Let an agent check first", group: "Tools" },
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
