/** Money as text in, whole units out. Nothing here goes through floating point. */

/** "12.5" with 6 decimals is 12500000n. Null when it is not a plain positive amount. */
export function toUnits(text: string, decimals: number): bigint | null {
  const m = /^\s*(\d{1,12})(?:\.(\d*))?\s*$/.exec(text);
  if (!m || (m[2] ?? "").length > decimals) return null;
  const units = BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0") || "0");
  return units > 0n ? units : null;
}

/** The other way round, without trailing zeros. */
export function fromUnits(units: bigint, decimals: number, show = decimals): string {
  const s = units.toString().padStart(decimals + 1, "0");
  const part = s.slice(-decimals).slice(0, show).replace(/0+$/, "");
  return s.slice(0, -decimals) + (part && `.${part}`);
}

/** "-3.10" from the API as "−$3.10". */
export const dollars = (usd: string, sign = false) =>
  usd.startsWith("-") ? `−$${group(usd.slice(1))}` : `${sign ? "+" : ""}$${group(usd)}`;

const group = (v: string) => v.replace(/^\d+/, (n) => n.replace(/\B(?=(\d{3})+$)/g, ","));

/** Millionths of a dollar, the way the API counts. The sign is left out. */
export const micro = (usd: string): bigint => {
  const [whole = "0", part = ""] = usd.replace("-", "").split(".");
  return BigInt(whole) * 1_000_000n + BigInt(part.padEnd(6, "0").slice(0, 6));
};

/** Millionths as whole cents: a price is rounded up, money someone has is rounded down. */
export function cents(micros: bigint, down = false): string {
  const c = (micros + (down ? 0n : 9_999n)) / 10_000n;
  return `${c / 100n}.${(c % 100n).toString().padStart(2, "0")}`;
}

/** "45 minutes", "4 h", "1 h 30 min", "3 days". */
export const span = (min: number) =>
  min >= 1440 && min % 1440 === 0
    ? `${min / 1440} ${min === 1440 ? "day" : "days"}`
    : min < 60
      ? `${min} minutes`
      : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;

export const when = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export const txUrl = (hash: string) => `https://robinhoodchain.blockscout.com/tx/${hash}`;
