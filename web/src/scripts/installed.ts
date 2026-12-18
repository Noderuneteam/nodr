// The wallets installed in this browser. They announce themselves (EIP-6963), so the list costs nothing to show.

export interface Eip1193 {
  request(a: { method: string; params?: unknown }): Promise<unknown>;
}

export interface Installed {
  /** Reverse domain name the wallet gives itself, such as io.metamask. */
  id: string;
  name: string;
  icon: string | null;
  provider: Eip1193;
}

const found = new Map<string, Installed>();
const listeners = new Set<() => void>();
let listening = false;

const add = (e: Event) => {
  const { info, provider } =
    (e as CustomEvent<{ info?: Record<string, unknown>; provider?: Eip1193 }>).detail ?? {};
  if (
    typeof info?.["rdns"] !== "string" ||
    typeof info["name"] !== "string" ||
    typeof provider?.request !== "function"
  )
    return;
  // The first wallet to use a name keeps it: a later one can't take its place in the list.
  if (found.has(info["rdns"])) return;
  const icon = info["icon"];
  found.set(info["rdns"], {
    id: info["rdns"],
    name: info["name"].slice(0, 32),
    icon: typeof icon === "string" && /^data:image\//.test(icon) ? icon : null,
    provider,
  });
  listeners.forEach((f) => f());
};

/** Asks every wallet to announce itself, and tells when one does. */
export function watchInstalled(tell?: () => void): void {
  if (tell) listeners.add(tell);
  if (!listening) addEventListener("eip6963:announceProvider", add);
  listening = true;
  dispatchEvent(new Event("eip6963:requestProvider"));
}

/** Wallet apps with their own browser often offer the older way only. */
export function installed(): Installed[] {
  const old = (window as { ethereum?: Eip1193 }).ethereum;
  if (found.size || typeof old?.request !== "function") return [...found.values()];
  return [{ id: "injected", name: "Browser Wallet", icon: null, provider: old }];
}
