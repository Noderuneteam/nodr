import { erc20Abi, getAddress } from "viem";
import { z } from "zod";
import { chainFor, erc20ApprovalEvent, erc20TransferEvent } from "@noderune/chain";
import { loadBaseConfig, loadPerksConfig } from "@noderune/core";
import { createPgDb, pruneDailyUsage } from "@noderune/db";
import {
  announcerAbi,
  collectActivity,
  createPacer,
  ERC5564_ANNOUNCER,
  isRangeRefused,
  parseMetadata,
  RangeRefusedError,
  viemLogReader,
} from "@noderune/privacy";
import { requireSafeBlocks, settledBlock, verifiedClients } from "../chain.js";
import { createLogger, safeErrorText, sleep } from "../runtime.js";
import { nextGapSeconds, sampleHolders } from "../token/holders.js";
import { indexAnnouncements, type AnnouncementSource } from "./announcements.js";
import { countSpenders, indexPermissions, MAX_WINDOW, type PermissionSource } from "./permissions.js";
import { backfillNext, indexWalletTransfers, type TransferSource } from "./transfers.js";

const POLL_MS = 30_000;
const STARTUP_DELAY_MS = 60_000;

async function main(): Promise<void> {
  const config = loadBaseConfig();
  const extra = z
    .object({
      /** First block to index when the table is empty. The whole Announcer history is small. */
      STEALTH_START_BLOCK: z.coerce.bigint().nonnegative().default(0n),
      /** Blocks per request; the official RPC allows 10M with one address filter. Refused ranges are split. */
      STEALTH_WINDOW_BLOCKS: z.coerce.bigint().min(1_000n).max(10_000_000n).default(10_000_000n),
    })
    .safeParse(process.env);
  if (!extra.success)
    throw new Error(`Invalid configuration: ${extra.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  requireSafeBlocks(config);

  const log = createLogger("privacy");
  const network = config.NODERUNE_NETWORK;
  const chain = chainFor(network);
  // One RPC for a whole pass: "does this block exist" and "its logs" must come from the same one, or a node
  // that is behind leaves logs out without saying so. After a failed pass the next RPC takes over.
  const pinned = await verifiedClients(config, log);
  let turn = 0;
  const client = () => pinned[turn % pinned.length]!;
  const announcementEvent = announcerAbi[1];
  /** An RPC that calls the range too big is asked again in halves. */
  const refusable = async <T>(read: Promise<T>): Promise<T> => {
    try {
      return await read;
    } catch (err) {
      throw isRangeRefused(err) ? new RangeRefusedError("range refused") : err;
    }
  };

  const source: AnnouncementSource = {
    targetBlock: () =>
      settledBlock(client(), {
        confirmations: config.WATCHER_CONFIRMATIONS,
        finality: config.WATCHER_FINALITY,
      }),
    async logs(fromBlock, toBlock) {
      // A lagging node may clamp toBlock to its own head and return fewer logs without an error.
      const c = client();
      await c.getBlock({ blockNumber: toBlock });
      const logs = await refusable(
        c.getLogs({
          address: ERC5564_ANNOUNCER,
          event: announcementEvent,
          fromBlock,
          toBlock,
          strict: true,
        }),
      );
      return logs.map((l) => ({
        blockNumber: l.blockNumber,
        logIndex: l.logIndex,
        txHash: l.transactionHash,
        schemeId: l.args.schemeId,
        stealthAddress: getAddress(l.args.stealthAddress),
        caller: getAddress(l.args.caller),
        ephemeralPubKey: l.args.ephemeralPubKey,
        metadata: l.args.metadata,
        viewTag: parseMetadata(l.args.metadata)?.viewTag ?? null,
      }));
    },
  };

  const tokens = [config.USDG_ADDRESS, config.WETH_ADDRESS];
  const transfers: TransferSource = {
    targetBlock: () => source.targetBlock(),
    async tokenTransfers(token, fromBlock, toBlock) {
      const c = client();
      await c.getBlock({ blockNumber: toBlock });
      const logs = await refusable(
        c.getLogs({
          address: token as `0x${string}`,
          event: erc20TransferEvent[0],
          fromBlock,
          toBlock,
          strict: true,
        }),
      );
      return logs.map((l) => ({
        token: getAddress(l.address),
        from: getAddress(l.args.from),
        to: getAddress(l.args.to),
        value: l.args.value,
        blockNumber: l.blockNumber,
        logIndex: l.logIndex,
        txHash: l.transactionHash,
      }));
    },
  };
  // Backfills read wide log ranges, which the RPC rate-limits per IP (shared with the payments
  // watcher and the API): one every 5 s from here.
  const historyReader = viemLogReader(pinned[0]!, createPacer(5_000));

  const db = createPgDb(config.DATABASE_URL);
  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));
  log("start", { chainId: chain.id, announcer: ERC5564_ANNOUNCER });
  // After a deploy every service starts at once; let the payments watcher catch up first.
  await sleep(STARTUP_DELAY_MS, () => stopping);

  // Beside the main loop, which a long backfill can hold up for minutes.
  const { token } = loadPerksConfig();
  const holders = (async () => {
    let gap = nextGapSeconds();
    while (!stopping) {
      try {
        await pruneDailyUsage(db);
        const balances = (addresses: string[], blockNumber: bigint) =>
          client().multicall({
            blockNumber,
            allowFailure: false,
            batchSize: 0, // one call, one block
            contracts: addresses.map((a) => ({
              address: token!.address,
              abi: erc20Abi,
              functionName: "balanceOf" as const,
              args: [getAddress(a)] as const,
            })),
          });
        if (
          token &&
          (await sampleHolders(
            { db, token, head: () => client().getBlockNumber({ cacheTime: 0 }), balances, log },
            gap,
          ))
        )
          gap = nextGapSeconds();
      } catch (err) {
        log("holders.failed", { error: safeErrorText(err) });
      }
      await sleep(5 * 60_000, () => stopping);
    }
  })();

  const permissions: PermissionSource = {
    targetBlock: () => source.targetBlock(),
    async spenders(fromBlock, toBlock) {
      const c = client();
      await c.getBlock({ blockNumber: toBlock });
      const logs = await refusable(
        c.getLogs({ event: erc20ApprovalEvent[0], fromBlock, toBlock, strict: true }),
      );
      return countSpenders(logs.map((l) => ({ token: l.address, spender: l.args.spender })));
    },
  };
  const pace = { blocks: MAX_WINDOW / 4n };
  let indexed = false;

  while (!stopping) {
    try {
      await indexAnnouncements({
        db,
        chainId: chain.id,
        source,
        startBlock: extra.data.STEALTH_START_BLOCK,
        windowBlocks: extra.data.STEALTH_WINDOW_BLOCKS,
        log,
      });
    } catch (err) {
      turn++;
      log("pass.failed", { error: safeErrorText(err) });
    }
    try {
      await indexWalletTransfers({ db, chainId: chain.id, source: transfers, tokens, log });
      await backfillNext({
        db,
        chainId: chain.id,
        history: (address, toBlock) =>
          collectActivity(historyReader, getAddress(address), {
            tokens,
            fromBlock: 0n,
            toBlock,
            maxEvents: 20_000,
            maxCalls: 150,
            concurrency: 1,
            deadlineMs: 20 * 60_000,
            timestampBlocks: 0, // not stored; footprint stamps the newest blocks itself
          }),
        log,
      });
    } catch (err) {
      turn++;
      log("transfers.failed", { error: safeErrorText(err) });
    }
    try {
      const { done } = await indexPermissions({
        db,
        chainId: chain.id,
        source: permissions,
        pace,
        olderReads: 5,
        pause: () => sleep(15_000, () => stopping),
      });
      if (done && !indexed) log("permissions.complete");
      indexed = done;
    } catch (err) {
      turn++;
      log("permissions.failed", { error: safeErrorText(err) });
      // The payment reader shares this RPC. When it is short of room, this index is the one that waits.
      await sleep(120_000, () => stopping);
    }
    await sleep(POLL_MS, () => stopping);
  }
  await holders;
  await db.close();
  log("stopped");
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      t: new Date().toISOString(),
      service: "privacy",
      event: "fatal",
      error: safeErrorText(err),
    }),
  );
  process.exit(1);
});
