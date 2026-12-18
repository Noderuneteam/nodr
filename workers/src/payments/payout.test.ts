import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import {
  approveWithdrawal,
  ensureAccount,
  getBalance,
  getWithdrawal,
  recordDeposit,
  requestWithdrawal,
  returnWithdrawal,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import type { UsdgAuthorization } from "@noderune/chain";
import { payoutTick, withdrawalNonce, type PayoutChain } from "./payout.js";

const NOW = 1_800_000_000n;
const $ = (n: number) => BigInt(n) * 1_000_000n;

/** A token that behaves like USDG: a nonce works once, and only before validBefore. */
class FakeChain implements PayoutChain {
  payer = "0x9999999999999999999999999999999999999999" as Address;
  balance = $(10_000);
  time = NOW;
  clock = NOW;
  used = new Set<string>();
  paid = new Map<string, bigint>();
  mempool: UsdgAuthorization[] = [];
  refuse: string | null = null;
  lose = false;
  broadcastError = false;
  rpcDown = false;
  beforeBroadcast: (() => Promise<void>) | null = null;
  private last: UsdgAuthorization | null = null;

  async float() {
    return this.balance;
  }
  /** Blocks become final this long after the head. */
  lag = 0n;
  /** A provider that answers from this far in the past: it has not seen the latest payments. */
  behind = 0n;
  private minedAt = new Map<string, bigint>();
  knowsReceipt = true;
  /** The wallet each nonce belongs to: asking for another wallet's says "unused". */
  asked: Address[] = [];
  async transferState(payer: Address, nonce: Hex) {
    this.asked.push(payer);
    if (this.rpcDown) throw new Error("rpc down");
    const finalTime = this.time - this.lag;
    const headTime = this.time - this.behind;
    const at = this.minedAt.get(nonce);
    return {
      landed: this.knowsReceipt && at !== undefined && at <= finalTime,
      finalTime,
      headTime,
      used: at !== undefined && at <= headTime,
    };
  }
  async sign(a: Omit<UsdgAuthorization, "signature">) {
    return { ...a, signature: "0x11" as Hex };
  }
  async simulate() {
    return this.refuse;
  }
  async prepare(a: UsdgAuthorization) {
    if (this.rpcDown) throw new Error("rpc down");
    this.last = a;
    await this.beforeBroadcast?.();
    return { hash: `0x${"ab".repeat(32)}` as Hex, raw: "0x02" as Hex };
  }
  async broadcast() {
    if (!this.lose) this.mempool.push(this.last!);
    if (this.broadcastError) throw new Error("timeout");
  }
  async gasPriceAcceptable() {
    return true;
  }
  async now() {
    return this.clock;
  }
  /** Mine everything sent so far, then let `seconds` pass. */
  mine(seconds = 0n) {
    for (const a of this.mempool.splice(0)) {
      if (this.time >= a.validBefore || this.used.has(a.nonce)) continue;
      this.used.add(a.nonce);
      this.minedAt.set(a.nonce, this.time);
      this.balance -= a.value;
      this.paid.set(a.to, (this.paid.get(a.to) ?? 0n) + a.value);
    }
    this.time += seconds;
    this.clock += seconds;
  }
}

describe("payout worker", () => {
  let db: Db;
  let chain: FakeChain;
  let n = 0;
  const events: string[] = [];
  const tick = (patch: object = {}) =>
    payoutTick({
      db,
      chain,
      chainId: 4663,
      dailyLimitMicro: $(2_000),
      staleSeconds: 0,
      retrySeconds: 0,
      log: (e) => events.push(e),
      ...patch,
    });
  const wallet = (i: number) => `0x${i.toString(16).padStart(40, "a")}`;
  async function ask(i: number, amount: bigint, autoMicro = $(1_000_000)) {
    const payer = wallet(i);
    await recordDeposit(db, {
      chainId: 4663,
      txHash: `0x${(++n).toString(16).padStart(64, "0")}`,
      logIndex: 0,
      blockNumber: 1n,
      asset: "USDG",
      payer,
      amountRaw: amount,
      usdMicro: amount,
    });
    const accountId = await ensureAccount(db, payer);
    const w = await requestWithdrawal(
      db,
      { accountId, chainId: 4663, amountMicro: amount },
      { minMicro: 1n, autoMicro, maxPerDay: 9 },
    );
    return { id: w.id, accountId, payer };
  }
  const status = async (id: string) => (await getWithdrawal(db, id))!.status;

  beforeEach(async () => {
    db = await createTestDb();
    chain = new FakeChain();
    events.length = 0;
  });
  afterEach(() => db.close());

  it("pays once and closes the row from a final block", async () => {
    const w = await ask(1, $(5));
    expect((await tick()).sent).toBe(1);
    expect(await status(w.id)).toBe("sending");
    expect((await tick()).sent).toBe(0); // not mined yet: nothing is sent again
    chain.mine();
    expect((await tick()).paid).toBe(1);
    expect(await status(w.id)).toBe("paid");
    expect(chain.paid.get(w.payer)).toBe($(5));
  });

  it("pays once even when a lost answer makes it look unsent", async () => {
    const w = await ask(1, $(5));
    chain.broadcastError = true; // it arrived, but we got a timeout
    await tick();
    chain.broadcastError = false;
    chain.mine(700n);
    await tick();
    await tick();
    chain.mine(700n);
    expect(await status(w.id)).toBe("paid");
    expect(chain.paid.get(w.payer)).toBe($(5));
  });

  it("sends again after a lost transfer has expired, never before", async () => {
    const w = await ask(1, $(5));
    chain.lose = true;
    await tick();
    chain.mine(599n);
    expect((await tick()).released).toBe(0);
    chain.mine(2n);
    chain.lose = false;
    const r = await tick();
    expect(r).toMatchObject({ released: 1, sent: 1 });
    chain.mine();
    await tick();
    expect(await status(w.id)).toBe("paid");
    expect(chain.paid.get(w.payer)).toBe($(5));
  });

  it("asks a person after three lost transfers, and the credit can then come back", async () => {
    const w = await ask(1, $(5));
    chain.lose = true;
    for (let i = 0; i < 4; i++) {
      await tick();
      chain.mine(700n);
    }
    expect(await status(w.id)).toBe("review");
    expect(await returnWithdrawal(db, w.id, ["review"], { note: "back" })).not.toBeNull();
    expect(await getBalance(db, w.accountId)).toBe($(5));
    expect(chain.paid.size).toBe(0);
  });

  it("drops a signed transfer when the row was returned just before sending", async () => {
    const w = await ask(1, $(5));
    chain.beforeBroadcast = async () =>
      void (await returnWithdrawal(db, w.id, ["queued"], { note: "admin" }));
    expect((await tick()).sent).toBe(0);
    chain.mine();
    expect(chain.paid.size).toBe(0);
    expect(await status(w.id)).toBe("returned");
  });

  it("waits for the float without blocking smaller ones or counting a failure", async () => {
    chain.balance = $(50);
    const big = await ask(1, $(100));
    const small = await ask(2, $(20));
    await tick();
    expect(await status(small.id)).toBe("sending");
    expect((await getWithdrawal(db, big.id))!).toMatchObject({ status: "queued", attempts: 0 });
    expect(events).toContain("payout.float_low");
  });

  it("stops at the daily limit until a person approves", async () => {
    const a = await ask(1, $(1_500));
    const b = await ask(2, $(1_000));
    await tick();
    expect([await status(a.id), await status(b.id)].sort()).toEqual(["review", "sending"]);
    const held = (await status(a.id)) === "review" ? a : b;
    await approveWithdrawal(db, held.id, wallet(9));
    await tick();
    expect(await status(held.id)).toBe("sending");
  });

  it("refuses rows that did not come from the ledger", async () => {
    const w = await ask(1, $(5));
    // As if someone could write to the withdrawals table but not through our code.
    await db.query("UPDATE withdrawals SET recipient = $2 WHERE id = $1", [w.id, wallet(66)]);
    expect((await tick()).held).toBe(1);
    const x = await ask(2, $(5));
    await db.query("UPDATE withdrawals SET amount_micro = 999000000 WHERE id = $1", [x.id]);
    expect((await tick()).held).toBe(1);
    chain.mine();
    expect(chain.paid.size).toBe(0);
  });

  it("follows a transfer signed by an earlier payout wallet, but does not sign it again", async () => {
    const before = chain.payer;
    const [a, b] = [await ask(1, $(5)), await ask(2, $(7))];
    await tick({ batchSize: 1 });
    chain.mine();
    chain.lose = true;
    await tick({ batchSize: 1, staleSeconds: 99 });
    expect([await status(a.id), await status(b.id)]).toEqual(["sending", "sending"]);
    chain.payer = "0x8888888888888888888888888888888888888888";
    chain.lose = false;
    chain.mine(10_000n);
    chain.asked = [];
    expect(await tick()).toMatchObject({ sent: 0, released: 1, paid: 1, held: 1 });
    expect(chain.asked).toEqual([before, before]);
    expect([await status(a.id), await status(b.id)]).toEqual(["paid", "review"]);
  });

  it("does nothing while another copy of the worker is running", async () => {
    const w = await ask(1, $(5));
    expect((await tick({ holder: "one" })).sent).toBe(1);
    await ask(2, $(5));
    expect((await tick({ holder: "two" })).sent).toBe(0);
    expect(events).toContain("payout.other_copy_running");
    chain.mine();
    expect(await tick({ holder: "one" })).toMatchObject({ paid: 1, sent: 1 });
    expect(await status(w.id)).toBe("paid");
  });

  it("changes nothing while the RPC is down, and asks a person when USDG refuses", async () => {
    const w = await ask(1, $(5));
    chain.rpcDown = true;
    for (let i = 0; i < 5; i++) await tick();
    expect((await getWithdrawal(db, w.id))!).toMatchObject({ status: "queued", attempts: 0 });
    chain.rpcDown = false;
    chain.refuse = "Frozen";
    for (let i = 0; i < 3; i++) await tick();
    expect(await status(w.id)).toBe("review");
  });

  it("waits for a final block before it calls a transfer paid", async () => {
    const w = await ask(1, $(5));
    chain.lag = 660n;
    await tick();
    chain.mine(659n);
    expect((await tick()).paid).toBe(0);
    chain.mine(1n);
    expect((await tick()).paid).toBe(1);
    expect(await status(w.id)).toBe("paid");
  });

  it("recognises its payment without a receipt, once nothing can change any more", async () => {
    const w = await ask(1, $(5));
    chain.knowsReceipt = false;
    await tick();
    chain.mine(500n);
    expect((await tick()).paid).toBe(0);
    chain.mine(101n);
    expect(await tick()).toMatchObject({ paid: 1, released: 0 });
    expect(await status(w.id)).toBe("paid");
  });

  it("does not believe a provider that is behind", async () => {
    const w = await ask(1, $(5));
    chain.knowsReceipt = false;
    await tick();
    chain.mine(700n);
    chain.behind = 701n; // answers "unused", from before the payment
    expect(await tick()).toMatchObject({ paid: 0, released: 0 });
    chain.behind = 0n;
    expect((await tick()).paid).toBe(1);
    expect(await status(w.id)).toBe("paid");
  });

  it("gives every withdrawal its own nonce", () => {
    const id = "3f1c8a52-6a0e-4c5c-9a4e-0d7c1b2a9e11";
    expect(withdrawalNonce(4663, id)).toBe(withdrawalNonce(4663, id.toUpperCase()));
    expect(withdrawalNonce(4663, id)).not.toBe(withdrawalNonce(46630, id));
  });
});
