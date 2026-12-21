import type { APIRoute } from "astro";
import { DOCS, GITHUB, X } from "../lib/site";

const guides = import.meta.glob<{ frontmatter: { description: string } }>("./docs/*.md", { eager: true });
const aboutOf = (href: string) => {
  const file = href === "/docs" ? "index" : href.slice("/docs/".length);
  const about = guides[`./docs/${file}.md`]?.frontmatter.description;
  return about ? `: ${about}` : "";
};

/** The site in one short file, for agents. The shape is that of llmstxt.org. */
export const GET: APIRoute = ({ site }) => {
  const at = (path: string) => new URL(path, site).href;
  const list = (group: string) =>
    DOCS.filter((d) => d.group === group)
      .map((d) => `- [${d.title}](${at(d.href)})${aboutOf(d.href)}`)
      .join("\n");

  return new Response(`# Noderune

> Tools for people and agents on Robinhood Chain (chain id 4663): rent a GPU with an API key, pay from a wallet with limits, ask a private AI, and check a request before signing it.

A person starts: they sign in with their wallet, add funds, and make an API key with a limit per day at ${at("/app#keys")}. An agent cannot make an account or a key. If you have no key, ask your user for one that may also rent machines. Never ask for a private key or a seed phrase.

## Rent a GPU

- MCP server (Streamable HTTP): ${at("/api/gpu/mcp")} with the header \`Authorization: Bearer ndr_…\`. Tools: gpu_list, gpu_rent, gpu_status, gpu_stop.
- HTTP: ${at("/api/gpu/v1")}. The list of machines, prices and programs needs no key: ${at("/api/gpu/v1/machines")}
- Renting spends the user’s money. Take the cheapest machine that fits and the shortest time that is enough.
- The price of the whole time is held, and only the minutes used are charged. An account can have one machine at a time.
- Everything on a machine is deleted when it stops. Save the results first, then stop it.

## Ask the private AI

- Base URL for programs that speak OpenAI’s chat format: ${at("/api/ai/v1")}. Models and prices: ${at("/api/ai/v1/models")}
- It uses the same kind of key, balance and daily limit.

## Pay from an agent wallet

- One file for Node 22 or newer: ${at("/machine/wallet-1.mjs")}. \`node wallet-1.mjs address\` makes the agent’s own key on that machine and prints its address.
- The user makes the wallet and sets its limits at ${at("/agents")}. The agent can pay USDG or ETH up to those limits, and every payment is checked first.
- The wallet and the Noderune balance are separate. Machines and the AI are paid from the balance.
- Nobody outside Noderune has audited the wallet contract.

## Reference

- [OpenAPI](${at("/openapi.json")}): machines and the private AI
${list("Reference")}

## Guides

${list("Tools")}

## Account

${list("Account")}

## Optional

${list("Start")}
- [Changelog](${at("/changelog")})
- [Code](${GITHUB})
- [X](${X})
`);
};
