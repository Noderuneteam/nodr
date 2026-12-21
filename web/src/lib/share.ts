import type { CheckResult } from "./api";
import type { Request } from "./detect";
import { advice, short, shortenAddresses } from "./explain";

/** Written so that chat apps do not turn it into a link: nobody should open a bad site from a warning. */
const unlink = (host: string) => host.replaceAll(".", "[.]");

const MAX_LINE = 280;
/**
 * Part of a finding can come from a contract or a site, and the reader takes the whole text for ours.
 * So it stays one short line, without hidden characters and without anything to click.
 */
export function harmless(s: string): string {
  const line = s
    .normalize("NFKC")
    // Browsers read this one as a dot as well.
    .replaceAll("。", ".")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .replace(/\p{Cf}/gu, "")
    .replace(
      /\b(ht|f)tp(s?):\/\//gi,
      (_, p: string, tls: string) => `${p.toLowerCase() === "ht" ? "hxx" : "fx"}p${tls}://`,
    )
    .replace(/(?:[\p{L}\p{N}_-]+\.)+\p{L}[\p{L}\p{N}-]+/gu, unlink)
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, unlink)
    .trim();
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line;
}

function subject(r: Request, host: string): string {
  switch (r.kind) {
    case "address":
      return `Address: ${r.address}`;
    case "domain":
      return `Site: ${harmless(host)}`;
    case "tx":
      return r.tx.to ? `A transaction to ${short(r.tx.to)}` : "A transaction that creates a contract";
    case "typed":
      // The site picks this name, so only a plain type name is repeated.
      return /^[A-Za-z_]\w{0,59}$/.test(r.typedData.primaryType)
        ? `A signature request (${r.typedData.primaryType})`
        : "A signature request";
  }
}

/** A verdict as plain text for a chat. The wallet that would sign is never in it. */
export function shareText(r: Request, result: CheckResult, at = new Date()): string {
  const signer = r.kind === "typed" ? r.signer : r.kind === "tx" ? r.tx.from : undefined;
  const host = result.host ?? (r.kind === "domain" ? r.url.slice(0, 80) : "");
  const clean = (s: string) => {
    // What a contract says when it refuses is its own text, and may say "this is safe".
    const ours = result.simulation?.error ? s.replaceAll(` (${result.simulation.error})`, "") : s;
    const own = signer ? ours.replace(new RegExp(signer, "gi"), "the signer’s wallet") : ours;
    return harmless(shortenAddresses(own));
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
