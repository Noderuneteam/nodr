import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import {
  enqueueSettlement,
  getSettlement,
  TooManyOpenSettlementsError,
  type Db,
  type NewSettlement,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import type { UsdgAuthorization } from "@noderune/chain";
import { settlerTick, type SettlerChain } from "./settler.js";

const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168" as Address;
const RECEIVER = "0x1111111111111111111111111111111111111111" as Address;
const PAYER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const NOW = 1_800_000_000n;
const TX = `0x${"77".repeat(32)}` as Hex;

class FakeChain implements SettlerChain {
  used = new Set<string>();
  simulateResult: string | null = null;
  receiptResult: "success" | "reverted" | null = "success";
  broadcastError: Error | null = null;
  prepareError: Error | null = null;
  gasOk = true;
  broadcasts = 0;
  nowValue = NOW;
  /** What "the chain" does when our transaction is mined. */
  onBroadcast: () => void = () => this.pendingNonce && this.used.add(this.pendingNonce);
  private pendingNonce: string | null = null;

  async isUsed(_payer: Address, nonce: Hex) {
    return this.used.has(nonce);
  }
  async simulate() {
    return this.simulateResult;
  }
  async prepare(a: UsdgAuthorization) {
    if (this.prepareError) throw this.prepareError;
    this.pendingNonce = a.nonce;
    return { hash: TX, raw: "0x02" as Hex };
  }
  async broadcast() {
    if (this.broadcastError) throw this.broadcastError;
    this.broadcasts += 1;
    this.onBroadcast();
  }
  async receipt() {
    return this.receiptResult;
  }
  async gasPriceAcceptable() {
    return this.gasOk;
  }
  now() {
    return this.nowValue;
  }
}

describe("USDG settler", () => {
  let db: Db;
  let chain: FakeChain;
  let n = 0;
  const opts = () => ({ db, chain, chainId: 4663, usdg: USDG, receiver: RECEIVER, staleSeconds: 0 });
  const nonceOf = (i: number) => `0x${i.toString(16).padStart(64, "0")}` as Hex;

  function input(patch: Partial<NewSettlement> = {}): NewSettlement {
    n += 1;
    return {
      chainId: 4663,
      token: USDG,
      payer: PAYER,
      recipient: RECEIVER,
      nonce: nonceOf(n),
      valueRaw: 5_000_000n,
      validAfter: 0n,
      validBefore: NOW + 3_600n,
      signature: `0x${"11".repeat(65)}`,
      ...patch,
    };
  }
  const queue = async (patch: Partial<NewSettlement> = {}) =>
    (await enqueueSettlement(db, input(patch), 5)).row.id;
  const row = async (id: string) => (await getSettlement(db, id))!;

  beforeEach(async () => {
    db = await createTestDb();
    chain = new FakeChain();
  });
  afterEach(async () => {
    await db.close();
  });

  it("submits a pending authorization and confirms it", async () => {
    const id = await queue();
    const r = await settlerTick(opts());
    expect(r.confirmed).toBe(1);
    expect((await row(id)).status).toBe("confirmed");
    expect((await row(id)).txHash).toBe(TX);
    expect(chain.broadcasts).toBe(1);
  });

  it("marks an authorization used by someone else as consumed, never confirmed", async () => {
    const id = await queue();
    chain.used.add(nonceOf(n));
    await settlerTick(opts());
    expect((await row(id)).status).toBe("consumed");
    expect(chain.broadcasts).toBe(0);
  });

  it("fails without sending when the simulation reverts", async () => {
    const id = await queue();
    chain.simulateResult = "FiatToken: invalid signature";
    await settlerTick(opts());
    expect((await row(id)).status).toBe("failed");
    expect((await row(id)).error).toContain("invalid signature");
    expect(chain.broadcasts).toBe(0);
  });

  it("reports consumed when our transaction lost a race to a front-runner", async () => {
    const id = await queue();
    chain.receiptResult = "reverted"; // reverted, and the nonce is used (onBroadcast marks it)
    await settlerTick(opts());
    expect((await row(id)).status).toBe("consumed");
  });

  it("marks a revert as failed when the nonce is still unused", async () => {
    const id = await queue();
    chain.onBroadcast = () => {};
    chain.receiptResult = "reverted";
    await settlerTick(opts());
    expect((await row(id)).status).toBe("failed");
  });

  it("expires authorizations that are too close to validBefore", async () => {
    const id = await queue({ validBefore: NOW + 5n });
    await settlerTick(opts());
    expect((await row(id)).status).toBe("expired");
    expect(chain.broadcasts).toBe(0);
  });

  it("refuses rows queued for another recipient", async () => {
    const id = await queue({ recipient: "0x2222222222222222222222222222222222222222" });
    await settlerTick(opts());
    expect((await row(id)).status).toBe("failed");
  });

  it("keeps trying through RPC errors, and only counts what it sent", async () => {
    const id = await queue();
    chain.prepareError = new Error("fetch failed");
    for (let i = 0; i < 5; i++) await settlerTick(opts());
    expect(await row(id)).toMatchObject({ status: "pending", attempts: 0 });
    chain.prepareError = null;
    await settlerTick(opts());
    expect(await row(id)).toMatchObject({ status: "confirmed", attempts: 1 });
  });

  it("never re-queues after the hash is stored, even if broadcasting throws", async () => {
    const id = await queue();
    chain.broadcastError = new Error("socket hang up");
    await settlerTick({ ...opts(), staleSeconds: 3600 });
    const r = await row(id);
    expect(r.status).toBe("submitted");
    expect(r.txHash).toBe(TX);
  });

  it("reconciles a stored hash whose transaction did land", async () => {
    const id = await queue();
    chain.receiptResult = null;
    await settlerTick({ ...opts(), staleSeconds: 3600 }); // sent, no receipt yet
    expect((await row(id)).status).toBe("submitted");
    chain.receiptResult = "success";
    await settlerTick(opts());
    expect((await row(id)).status).toBe("confirmed");
    expect(chain.broadcasts).toBe(1);
  });

  it("re-queues a dropped transaction whose nonce is still unused", async () => {
    const id = await queue();
    chain.receiptResult = null;
    chain.onBroadcast = () => {};
    await settlerTick({ ...opts(), staleSeconds: 3600 });
    chain.gasOk = false; // keep the re-queued row from being sent again in the same tick
    await settlerTick(opts());
    expect((await row(id)).status).toBe("pending");
  });

  it("leaves a stale row alone when the chain cannot be read", async () => {
    const id = await queue();
    chain.receiptResult = null;
    await settlerTick({ ...opts(), staleSeconds: 3600 });
    chain.receipt = async () => {
      throw new Error("fetch failed");
    };
    await settlerTick(opts());
    expect((await row(id)).status).toBe("submitted");
  });

  it("waits while gas is too expensive", async () => {
    const id = await queue();
    chain.gasOk = false;
    await settlerTick(opts());
    expect((await row(id)).status).toBe("pending");
    expect((await row(id)).attempts).toBe(0);
  });

  it("does not let old submitted rows starve pending ones", async () => {
    for (let i = 0; i < 3; i++) await queue();
    chain.receiptResult = null;
    await settlerTick({ ...opts(), staleSeconds: 3600, batchSize: 3 }); // all three stuck in submitted
    const fresh = await queue();
    chain.receiptResult = "success";
    await settlerTick({ ...opts(), staleSeconds: 3600, batchSize: 3 });
    expect((await row(fresh)).status).toBe("confirmed");
  });

  it("is idempotent per nonce and caps open top-ups per wallet, also under concurrency", async () => {
    const first = input();
    const a = await enqueueSettlement(db, first, 2);
    const again = await enqueueSettlement(db, first, 2);
    expect(again.created).toBe(false);
    expect(again.row.id).toBe(a.row.id);

    const results = await Promise.allSettled([
      enqueueSettlement(db, input(), 2),
      enqueueSettlement(db, input(), 2),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(TooManyOpenSettlementsError);
  });
});
