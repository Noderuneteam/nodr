import type { Address } from "viem";
import { formatUsd } from "@noderune/core";
import {
  getLiabilities,
  getOwnerCounts,
  latestPrice,
  paymentCursorName,
  readCursor,
  type Db,
} from "@noderune/db";
import { type App } from "./http.js";

export interface OwnWallet {
  address: Address;
  wei: bigint;
  usdgMicro: bigint;
}
export interface OwnWallets {
  /** Who may take money out of the payment contract, as the contract itself says. */
  owner: Address;
  contract: OwnWallet;
  payout: OwnWallet | null;
  settler: OwnWallet | null;
}

export interface AdminDeps {
  chainId: number;
  /** Balances of our own contract and wallets, read from the chain. */
  ownWallets?(): Promise<OwnWallets>;
  /** False: the enclave does not pass our check, so the AI answers nobody. Absent without an AI. */
  aiVerified?(): Promise<boolean>;
  /** What was paid into the contract after a block, by anyone. */
  incoming?(after: bigint): Promise<{ wei: bigint; usdgMicro: bigint }>;
}

const ethMicro = (wei: bigint, price: bigint | null) => (price === null ? 0n : (wei * price) / 10n ** 18n);

/**
 * The owner's page. Who may call this is decided in one place, for every path under
 * /api/v1/admin, before any of these run (see createApp).
 */
export function registerAdminRoutes(app: App, db: Db, deps: AdminDeps): void {
  /** Asked by the web server before it hands out the page itself. */
  app.get("/api/v1/admin/gate", (c) => c.body(null, 204));

  app.get("/api/v1/admin/overview", async (c) => {
    // The order matters: a payment that comes in meanwhile may be counted twice as owed, never left out.
    const wallets = (await deps.ownWallets?.().catch(() => null)) ?? null;
    const credited =
      wallets && (await readCursor(db, paymentCursorName(deps.chainId, wallets.contract.address)));
    const incoming = credited === null ? null : ((await deps.incoming?.(credited).catch(() => null)) ?? null);
    const [owed, counts, price, aiOn] = await Promise.all([
      getLiabilities(db),
      getOwnerCounts(db),
      latestPrice(db, deps.chainId, 900),
      deps.aiVerified?.().catch(() => false) ?? null,
    ]);
    const view = (w: OwnWallet | null) =>
      w && {
        address: w.address,
        wei: w.wei.toString(),
        usdgMicro: w.usdgMicro.toString(),
        ethUsd: price === null ? null : formatUsd(ethMicro(w.wei, price)),
        usdgUsd: formatUsd(w.usdgMicro),
      };
    const arrivingMicro =
      (incoming?.usdgMicro ?? 0n) + ethMicro((incoming?.wei ?? 0n) + counts.unpricedWei, price);
    const owedMicro = owed.balancesMicro + counts.heldMicro + owed.openWithdrawalsMicro + arrivingMicro;
    // Without a price the ETH counts for nothing, so the spare amount is never too high.
    const onHand =
      wallets &&
      incoming &&
      wallets.contract.usdgMicro + (wallets.payout?.usdgMicro ?? 0n) + ethMicro(wallets.contract.wei, price);
    return c.json({
      chain: wallets && {
        owner: wallets.owner,
        contract: view(wallets.contract),
        payout: view(wallets.payout),
        settler: view(wallets.settler),
      },
      ethPriceUsd: price === null ? null : formatUsd(price),
      owed: {
        balancesUsd: formatUsd(owed.balancesMicro),
        heldUsd: formatUsd(counts.heldMicro),
        withdrawalsUsd: formatUsd(owed.openWithdrawalsMicro),
        arrivingUsd: incoming === null ? null : formatUsd(arrivingMicro),
        totalUsd: formatUsd(owedMicro),
      },
      spareMicro: onHand === null ? null : (onHand - owedMicro).toString(),
      spareUsd: onHand === null ? null : formatUsd(onHand - owedMicro),
      waiting: { withdrawals: counts.withdrawalsToReview, reports: counts.reportsToReview },
      aiOn,
      openRentals: counts.openRentals,
      accounts: counts.accounts,
    });
  });
}
