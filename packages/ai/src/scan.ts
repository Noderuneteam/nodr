import { getAddress, type Address } from "viem";
import { findSecrets, type SecretKind } from "./guard.js";

export type ScanCode =
  | "SECRET_DETECTED"
  | "ASKS_FOR_SECRET"
  | "WALLET_VALIDATION_SCAM"
  | "FAKE_SUPPORT"
  | "AIRDROP_CLAIM_LINK"
  | "DOUBLING_SCHEME"
  | "URGENCY";

export interface ScanFinding {
  code: ScanCode;
  severity: "warn" | "block";
  message: string;
}

export interface ScanResult {
  findings: ScanFinding[];
  secrets: SecretKind[];
  /** Up to 10 of each, de-duplicated, for the address and domain checks. */
  addresses: Address[];
  urls: string[];
}

const MAX_EXTRACT = 10;

// English and Indonesian phrasings. Matching is on lowercase text.
const RULES: {
  code: Exclude<ScanCode, "SECRET_DETECTED">;
  severity: "warn" | "block";
  re: RegExp;
  message: string;
}[] = [
  {
    code: "ASKS_FOR_SECRET",
    severity: "block",
    re: /(seed|recovery|secret|mnemonic)\s*(phrase|words)|private\s*key|frasa\s*(pemulihan|rahasia)|kunci\s*(pribadi|privat)|12\s*(kata|words)|24\s*(kata|words)/,
    message:
      "It mentions a seed phrase or private key. Nobody legitimate ever needs them, not support, not an airdrop.",
  },
  {
    code: "WALLET_VALIDATION_SCAM",
    severity: "block",
    re: /(validate|verify|sync|synchroni[sz]e|rectify|restore|unlock|reactivate)\s+(your\s+)?wallet|(validasi|verifikasi|sinkronisasi|pulihkan|aktifkan)\s+(ulang\s+)?wallet|wallet\s*connect\s*(error|issue|fix)/,
    message:
      'It asks you to "validate" or "sync" your wallet. Wallets never need that: this is a common drainer lure.',
  },
  {
    code: "FAKE_SUPPORT",
    severity: "warn",
    re: /(support|admin|helpdesk|customer\s*service|tim\s*dukungan|cs\s+resmi)\b.*\b(dm|message|contact|hubungi|chat)|(official|resmi)\s+(support|admin)/,
    message: "It claims to be support or an admin. Real support never contacts you first by DM.",
  },
  {
    code: "AIRDROP_CLAIM_LINK",
    severity: "warn",
    re: /(claim|klaim)\b.{0,40}(airdrop|reward|hadiah|token|allocation|alokasi)|(airdrop|reward|hadiah).{0,40}(claim|klaim)/,
    message: "It pushes you to claim an airdrop or reward through a link. Most such links are drainers.",
  },
  {
    code: "DOUBLING_SCHEME",
    severity: "block",
    re: /(send|kirim)\b.{0,40}\b(receive|get|dapat|terima)\b.{0,20}(2x|double|dua\s*kali|back)|giveaway.{0,60}(send|kirim)/,
    message: '"Send crypto to get more back" is always a scam.',
  },
  {
    code: "URGENCY",
    severity: "warn",
    re: /within\s+\d+\s*(hours?|minutes?)|(account|wallet)\s+(will\s+be\s+)?(suspended|locked|frozen)|last\s+chance|segera|dalam\s+\d+\s*(jam|menit)|akun\s+(anda\s+)?(akan\s+)?(diblokir|dibekukan)/,
    message: "It pressures you to act fast. Scams rush you so you skip checking.",
  },
];

/**
 * Deterministic part of "check anything you paste": secrets, known scam phrasings, and the
 * addresses and links to look up. The verdict comes from these rules and the lookups; an AI
 * assessment may be shown next to it but never changes it.
 */
export function scanText(text: string): ScanResult {
  const t = text.slice(0, 20_000);
  const lower = t.toLowerCase();
  const findings: ScanFinding[] = [];

  const secrets = [...new Set(findSecrets(t).map((s) => s.kind))];
  if (secrets.length) {
    findings.push({
      code: "SECRET_DETECTED",
      severity: "block",
      message:
        "This contains a wallet secret (seed phrase or private key). It was not sent to any AI. If you shared it with anyone, move your assets to a new wallet now.",
    });
  }
  for (const r of RULES)
    if (r.re.test(lower)) findings.push({ code: r.code, severity: r.severity, message: r.message });

  const addresses = [
    ...new Set([...t.matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)].map((m) => getAddress(m[0]))),
  ].slice(0, MAX_EXTRACT);
  // The lookbehind skips the domain of an email address: mail is not a link to open.
  const urls = [
    ...new Set(
      [...t.matchAll(/(?<![@\w.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:\/[^\s<>"']*)?/gi)].map(
        (m) => m[0],
      ),
    ),
  ].slice(0, MAX_EXTRACT);

  return { findings, secrets, addresses, urls };
}
