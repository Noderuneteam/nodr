// As text: a plain import would make every page wait for these styles.
import styles from "@rainbow-me/rainbowkit/styles.css?inline";
import {
  connectorsForWallets,
  darkTheme,
  lightTheme,
  RainbowKitProvider,
  useConnectModal,
} from "@rainbow-me/rainbowkit";
import {
  injectedWallet,
  metaMaskWallet,
  okxWallet,
  rabbyWallet,
  rainbowWallet,
  trustWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { createConfig, createStorage, fallback, http, WagmiProvider, type Config } from "wagmi";
import { robinhood } from "../../../packages/chain/src/chains";
import { theme } from "./scenes";

// RainbowKit: the list of wallets, the code for phones, and the connection itself.

/** Public by design: it names this project to the WalletConnect network and opens nothing. */
const PROJECT_ID = "1f9355ab5560c75db88bc3ebc6a8e3fc";

// Same shape; only an optional field is typed differently.
const chain = robinhood as unknown as Config["chains"][number];
const named = connectorsForWallets(
  [
    {
      groupName: "Popular",
      wallets: [
        metaMaskWallet,
        rabbyWallet,
        trustWallet,
        okxWallet,
        rainbowWallet,
        walletConnectWallet,
        // For wallets that don't announce themselves.
        ...("ethereum" in window ? [injectedWallet] : []),
      ],
    },
  ],
  {
    appName: "Noderune",
    appDescription: "Know what you sign on Robinhood Chain.",
    appUrl: location.origin,
    appIcon: `${location.origin}/brand/noderune-icon.png`,
    projectId: PROJECT_ID,
  },
);
/** WalletConnect calls home as soon as it is set up, for every visitor. Left out, it starts once a phone wallet is picked. */
const quiet: typeof named = named.map((make) => (c) => {
  const it = make(c);
  if (it.type === "walletConnect") delete it.setup;
  return it;
});
/** Some browsers refuse to store anything. The wallet is then forgotten with the page. */
const kept = (() => {
  try {
    return createStorage({ key: "noderune", storage: localStorage });
  } catch {
    return null;
  }
})();
export const config: Config = createConfig({
  chains: [chain],
  // Some internet providers block the chain's own server. The second one is asked only when the first fails.
  transports: {
    [chain.id]: fallback(chain.rpcUrls.default.http.map((url) => http(url, { timeout: 8_000 }))),
  },
  // Installed wallets announce themselves and are listed first; these are for everyone else.
  connectors: quiet,
  storage: kept,
}) as unknown as Config;

const font = '"Schibsted Grotesk Variable", "Segoe UI", sans-serif';
const look = () => {
  const dawn = theme() === "dawn";
  const t = dawn
    ? lightTheme({
        accentColor: "#0c0d0f",
        accentColorForeground: "#ffffff",
        borderRadius: "medium",
        overlayBlur: "none",
      })
    : darkTheme({
        accentColor: "#f3f2ee",
        accentColorForeground: "#000000",
        borderRadius: "medium",
        overlayBlur: "none",
      });
  t.fonts.body = font;
  if (!dawn) {
    t.colors.modalBackground = "#0f0f10";
    t.colors.modalBackdrop = "rgba(0, 0, 0, 0.72)";
  }
  return t;
};

let ready: () => void = () => undefined;
/** Settles once the kit is on the page. Wagmi forgets its connections while it mounts, so restore them after this. */
export const kitReady = new Promise<void>((r) => (ready = r));

let show: (() => void) | undefined;
let waiting = false;
let closed: () => void = () => undefined;

function Door() {
  const { openConnectModal, connectModalOpen } = useConnectModal();
  const was = useRef(false);
  useEffect(() => ready(), []);
  useEffect(() => {
    show = openConnectModal;
    if (waiting && openConnectModal) {
      waiting = false;
      openConnectModal();
    }
  }, [openConnectModal]);
  useEffect(() => {
    if (was.current && !connectModalOpen) closed();
    was.current = connectModalOpen;
  }, [connectModalOpen]);
  return null;
}

const queries = new QueryClient();
/** Follows the theme. It sits below WagmiProvider, which drops the connection each time it is drawn again. */
function Look({ children }: { children: ReactNode }) {
  const [colours, setColours] = useState(look);
  useEffect(() => {
    const f = () => setColours(look());
    addEventListener("themechange", f);
    return () => removeEventListener("themechange", f);
  }, []);
  return (
    <RainbowKitProvider theme={colours} modalSize="compact" appInfo={{ appName: "Noderune" }}>
      {children}
    </RainbowKitProvider>
  );
}

document.head.append(Object.assign(document.createElement("style"), { textContent: styles }));
const box = document.createElement("div");
document.body.append(box);
createRoot(box).render(
  <WagmiProvider config={config} reconnectOnMount={false}>
    <QueryClientProvider client={queries}>
      <Look>
        <Door />
      </Look>
    </QueryClientProvider>
  </WagmiProvider>,
);

/** Opens RainbowKit at one wallet: a code to scan, or the wallet's app when this is the phone. */
export function openKit(id: string): void {
  if (show) show();
  else waiting = true;
  // It has no way to open at a wallet, so press that line as soon as it is there. Failing that, its own list stays up.
  const until = Date.now() + 3_000;
  const press = () => {
    const line = document.querySelector<HTMLElement>(`[data-testid="rk-wallet-option-${id}"]`);
    if (line) line.click();
    else if (Date.now() < until) requestAnimationFrame(press);
  };
  press();
}
/** Called whenever the list goes away, with or without a wallet. */
export const onKitClosed = (tell: () => void) => void (closed = tell);
