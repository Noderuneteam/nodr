import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "./db.js";
import {
  credit,
  ensureAccount,
  getBalance,
  InsufficientCreditError,
  recordDeposit,
  reserve,
  settle,
} from "./ledger.js";
import { createTestDb } from "./testing.js";
import {
  approveWithdrawal,
  getLiabilities,
  getWithdrawable,
  getWithdrawal,
  isBackedByLedger,
  listWithdrawals,
  markWithdrawalPaid,
  markWithdrawalSending,
  releaseExpiredWithdrawal,
  requestWithdrawal,
  returnWithdrawal,
  WithdrawalLimitError,
} from "./withdrawals.js";

const ALICE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PAYER = "0x9999999999999999999999999999999999999999";
const POLICY = { minMicro: 1_000_000n, autoMicro: 500_000_000n, maxPerDay: 5 };
const $ = (n: number) => BigInt(Math.round(n * 1_000_000));

describe("withdrawals", () => {
  let db: Db;
  let alice: string;
  let n = 0;
  const deposit = (accountAddress: string, amount: bigint) =>
    recordDeposit(db, {
      chainId: 4663,
      txHash: `0x${(++n).toString(16).padStart(64, "0")}`,
      logIndex: 0,
      blockNumber: 1n,
      asset: "USDG",
      payer: accountAddress,
      amountRaw: amount,
      usdMicro: amount,
    });
  const ask = (amountMicro: bigint | "all", policy = POLICY) =>
    requestWithdrawal(db, { accountId: alice, chainId: 4663, amountMicro }, policy);
  const reasonOf = async (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (e) => (e instanceof WithdrawalLimitError ? e.reason : e.constructor.name),
    );
  const pay = async (id: string) => {
    expect(
      await markWithdrawalSending(db, id, { payer: PAYER, validBefore: 10n, txHash: `0x${"ab".repeat(32)}` }),
    ).toBe(true);
    expect(await markWithdrawalPaid(db, id)).toBe(true);
  };

  beforeEach(async () => {
    db = await createTestDb();
    alice = await ensureAccount(db, ALICE);
  });
  afterEach(() => db.close());

  it("takes the amount off the balance and pays the account's own wallet", async () => {
    await deposit(ALICE, $(10));
    const w = await ask($(4));
    expect(w).toMatchObject({ status: "queued", recipient: ALICE, amountMicro: $(4) });
    expect(await getBalance(db, alice)).toBe($(6));
    expect(await isBackedByLedger(db, w.id)).toBe(true);
    expect(await getLiabilities(db)).toEqual({ balancesMicro: $(6), openWithdrawalsMicro: $(4) });
  });

  it("never lets out credit that was not paid in with ETH or USDG", async () => {
    await credit(db, { accountId: alice, kind: "adjustment", amount: $(50), key: "gift" });
    await credit(db, { accountId: alice, kind: "token_deposit", amount: $(50), key: "token" });
    expect(await getWithdrawable(db, alice)).toBe(0n);
    await expect(ask($(1))).rejects.toThrow(InsufficientCreditError);
    await expect(ask("all")).rejects.toThrow(InsufficientCreditError);

    await deposit(ALICE, $(10));
    expect(await getWithdrawable(db, alice)).toBe($(10)); // balance is 110
    await pay((await ask("all")).id);
    expect(await getWithdrawable(db, alice)).toBe(0n);
    expect(await getBalance(db, alice)).toBe($(100));
  });

  it("does not turn credit into money once the money paid in was spent", async () => {
    await deposit(ALICE, $(1000));
    await settle(
      db,
      await reserve(db, { accountId: alice, amount: $(1000), purpose: "gpu", key: "all" }),
      $(1000),
    );
    await credit(db, { accountId: alice, kind: "token_deposit", amount: $(1000), key: "token" });
    expect(await getWithdrawable(db, alice)).toBe(0n);
    await deposit(ALICE, $(5));
    expect(await getWithdrawable(db, alice)).toBe($(5)); // only the new money
    // Credit is used up first: 1000 of it pays for this, the 5 stay withdrawable.
    await settle(
      db,
      await reserve(db, { accountId: alice, amount: $(1000), purpose: "gpu", key: "more" }),
      $(1000),
    );
    expect(await getWithdrawable(db, alice)).toBe($(5));
  });

  it("does not let out a deposit that was taken back", async () => {
    await deposit(ALICE, $(100));
    await db.tx((q) => credit(q, { accountId: alice, kind: "adjustment", amount: -$(100), key: "mistake" }));
    await credit(db, { accountId: alice, kind: "adjustment", amount: $(30), key: "gift" });
    expect(await getWithdrawable(db, alice)).toBe(0n);
    await expect(
      credit(db, { accountId: alice, kind: "adjustment", amount: -1n, key: "loose" }),
    ).rejects.toThrow("transaction");
  });

  it("does not send dust, not even to empty the account", async () => {
    await deposit(ALICE, $(0.099));
    expect(await reasonOf(ask("all"))).toBe("below_minimum");
    await deposit(ALICE, $(0.001));
    expect(await reasonOf(ask("all"))).toBe("ok");
  });

  it("leaves it to a person once a transfer was signed", async () => {
    await deposit(ALICE, $(10));
    const w = await ask($(10));
    await markWithdrawalSending(db, w.id, { payer: PAYER, validBefore: 10n, txHash: `0x${"cd".repeat(32)}` });
    expect(await releaseExpiredWithdrawal(db, w.id, 10n, 1)).toBe(true);
    expect((await getWithdrawal(db, w.id))!.status).toBe("review");
    expect(await returnWithdrawal(db, w.id, ["review"], { note: "x", accountId: alice })).toBeNull();
    expect(await returnWithdrawal(db, w.id, ["review"], { note: "checked" })).not.toBeNull();
  });

  it("cannot take out what is spent or held for a running job", async () => {
    await deposit(ALICE, $(10));
    const held = await reserve(db, { accountId: alice, amount: $(7), purpose: "gpu", key: "j1" });
    expect(await getWithdrawable(db, alice)).toBe($(3));
    await expect(ask($(5))).rejects.toThrow(InsufficientCreditError);
    await settle(db, held, $(2));
    expect(await getWithdrawable(db, alice)).toBe($(8));
  });

  it("lets only one of many parallel requests through", async () => {
    await deposit(ALICE, $(10));
    const all = await Promise.all(Array.from({ length: 8 }, () => reasonOf(ask($(6)))));
    expect(all.filter((r) => r === "ok")).toHaveLength(1);
    expect(all.filter((r) => r === "open_withdrawal")).toHaveLength(7);
    expect(await getBalance(db, alice)).toBe($(4));
  });

  it("has a minimum, except to empty the account, and a daily count", async () => {
    await deposit(ALICE, $(1.5));
    expect(await reasonOf(ask($(0.4)))).toBe("below_minimum");
    await pay((await ask($(1))).id);
    const rest = await ask("all");
    expect(rest.amountMicro).toBe($(0.5));
    await pay(rest.id);
    await deposit(ALICE, $(20));
    for (let i = 0; i < 3; i++) await pay((await ask($(1))).id);
    expect(await reasonOf(ask($(1)))).toBe("too_many_today");
  });

  it("sends large amounts, and small ones that add up, to a person", async () => {
    const policy = { ...POLICY, autoMicro: $(100) };
    await deposit(ALICE, $(1000));
    await pay((await ask($(60), policy)).id);
    const w = await ask($(60), policy);
    expect(w.status).toBe("review");
    expect(await approveWithdrawal(db, w.id, PAYER)).toBe(true);
    expect(await approveWithdrawal(db, w.id, PAYER)).toBe(false);
    expect((await getWithdrawal(db, w.id))!).toMatchObject({ status: "queued", approvedBy: PAYER });
  });

  it("gives the credit back exactly once, and never after a transfer was signed", async () => {
    await deposit(ALICE, $(10));
    const w = await ask($(10));
    const results = await Promise.all(
      [1, 2, 3].map(() => returnWithdrawal(db, w.id, ["review", "queued"], { note: "no" })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await getBalance(db, alice)).toBe($(10));
    expect(await getWithdrawable(db, alice)).toBe($(10));
    expect(await isBackedByLedger(db, w.id)).toBe(false);

    const again = await ask($(10));
    await markWithdrawalSending(db, again.id, {
      payer: PAYER,
      validBefore: 10n,
      txHash: `0x${"cd".repeat(32)}`,
    });
    expect(await returnWithdrawal(db, again.id, ["review", "queued"], { note: "no" })).toBeNull();
    expect(await getBalance(db, alice)).toBe(0n);
  });

  it("lets an account cancel only its own", async () => {
    const bob = await ensureAccount(db, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    await deposit(ALICE, $(10));
    const w = await ask($(10), { ...POLICY, autoMicro: 0n });
    expect(await returnWithdrawal(db, w.id, ["review"], { note: "x", accountId: bob })).toBeNull();
    expect(await returnWithdrawal(db, w.id, ["review"], { note: "x", accountId: alice })).toMatchObject({
      status: "returned",
    });
    expect(await listWithdrawals(db, bob, 10)).toHaveLength(0);
  });
});
