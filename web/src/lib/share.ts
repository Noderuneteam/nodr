import type { CheckResult } from "./api";
import type { Request } from "./detect";
import { advice, short, shortenAddresses } from "./explain";

/** Written so that chat apps do not turn it into a link: nobody should open a bad site from a warning. */
const unlink = (host: string) => host.replaceAll(".", "[.]");

function subject(r: Request, host: string): string {
  switch (r.kind) {
    case "address":
      return `Address: ${r.address}`;
    case "domain":
      return `Site: ${unlink(host)}`;
    case "tx":
      return r.tx.to ? `A transaction to ${short(r.tx.to)}` : "A transaction that creates a contract";
    case "typed":
      return `A signature request (${r.typedData.primaryType.slice(0, 60)})`;
  }
}

/** A verdict as plain text for a chat. The wallet that would sign is never in it. */
export function shareText(r: Request, result: CheckResult, at = new Date()): string {
  const signer = r.kind === "typed" ? r.signer : r.kind === "tx" ? r.tx.from : undefined;
  const host = result.host ?? (r.kind === "domain" ? r.url.slice(0, 80) : "");
  const clean = (s: string) => {
    const own = signer ? s.replace(new RegExp(signer, "gi"), "the signer’s wallet") : s;
    return shortenAddresses(host ? own.replaceAll(host, unlink(host)) : own);
  };
  const time = at.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
  return [
    `Noderune check: ${result.verdict}. ${advice(r.kind, result.verdict)}`,
    subject(r, host),
    ...result.findings.map((f) => `- ${clean(f.message)}`),
    ...(result.verdict === "ALLOW" ? ["A new scam can still look clean, so be sure who sent it."] : []),
    `Checked ${time} UTC. Check it yourself, free: https://noderune.com/check`,
  ].join("\n");
}
