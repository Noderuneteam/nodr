import { randomUUID } from "node:crypto";
import { big, type Db, type Queryable } from "./db.js";
import { getBalance, InsufficientCreditError, lockAccount } from "./ledger.js";

export type WithdrawalStatus = "review" | "queued" | "sending" | "paid" | "returned";

export interface Withdrawal {
  id: string;
  chainId: number;
  accountId: string;
  recipient: string;
  amountMicro: bigint;
  status: WithdrawalStatus;
  payer: string | null;
  validBefore: bigint | null;
  txHash: string | null;
  attempts: number;
  /** Why it waits or came back. Written by us or an admin, shown to the account. */
  note: string | null;
  approvedBy: string | null;
  createdAt: Date;
  closedAt: Date | null;
}

const COLUMNS = `id, chain_id, account_id, recipient, amount_micro::text AS amount, status, payer,
  valid_before::text AS valid_before, tx_hash, attempts, note, approved_by, created_at, closed_at`;

interface WithdrawalRow {
  id: string;
  chain_id: number;
  account_id: string;
  recipient: Withdrawal["recipient"];
  amount: string;
  status: Withdrawal["status"];
  payer: Withdrawal["payer"];
  valid_before: string | null;
  tx_hash: Withdrawal["txHash"];
  attempts: number;
  note: string | null;
  approved_by: string | null;
  created_at: Date;
  closed_at: Date | null;
}

const toWithdrawal = (r: WithdrawalRow): Withdrawal => ({
  id: r.id,
  chainId: Number(r.chain_id),
  accountId: r.account_id,
  recipient: r.recipient,
  amountMicro: BigInt(r.amount),
  status: r.status,
  payer: r.payer,
  validBefore: r.valid_before === null ? null : BigInt(r.valid_before),
  txHash: r.tx_hash,
  attempts: Number(r.attempts),
  note: r.note,
  approvedBy: r.approved_by,
  createdAt: new Date(r.created_at),
  closedAt: r.closed_at ? new Date(r.closed_at) : null,
});

export class WithdrawalLimitError extends Error {
  constructor(readonly reason: "open_withdrawal" | "too_many_today" | "below_minimum") {
    super(reason);
  }
}

/** Below this nothing is sent, not even to empty an account: it would cost us more than it is worth. */
const DUST_MICRO = 100_000n;

/**
 * What can be taken out: money paid in with ETH or USDG that was neither taken out nor spent.
 * Credit we gave (tests, rewards) or sold for the token is spendable only, and is used up before
 * money that was paid in. `other` runs over everything but cash and holds; wherever it went below
 * zero, that much cash had been spent by then, and credit added later does not bring it back.
 */
export async function getWithdrawable(q: Queryable, accountId: string): Promise<bigint> {
  const { rows } = await q.query<{ cash: string }>(
    `WITH e AS (
       SELECT CASE WHEN cash THEN amount_micro ELSE 0 END AS cash,
              SUM(CASE WHEN cash THEN 0 ELSE amount_micro END) OVER (ORDER BY id) AS other
       FROM (SELECT id, amount_micro, kind IN ('deposit', 'withdrawal', 'withdrawal_returned') AS cash
             FROM ledger_entries WHERE account_id = $1 AND kind NOT IN ('reserve', 'release')) k)
     SELECT (COALESCE(SUM(cash), 0) + LEAST(0, COALESCE(MIN(other), 0)))::text AS cash FROM e`,
    [accountId],
  );
  const cash = BigInt(rows[0]!.cash);
  const balance = await getBalance(q, accountId);
  const max = balance < cash ? balance : cash;
  return max > 0n ? max : 0n;
}

export interface WithdrawalPolicy {
  /** Smallest amount, unless the request empties the account. */
  minMicro: bigint;
  /** Sent without an admin up to this much per account in 24 hours. */
  autoMicro: bigint;
  maxPerDay: number;
}

/**
 * Take the amount off the balance and queue the payout, in one transaction under the account
 * lock: the same dollar can never be both spent and withdrawn. The recipient is always the
 * account's own wallet, read here from the account and never from the request.
 */
export async function requestWithdrawal(
  db: Db,
  r: { accountId: string; chainId: number; amountMicro: bigint | "all" },
  policy: WithdrawalPolicy,
): Promise<Withdrawal> {
  return db.tx(async (q) => {
    const recipient = await lockAccount(q, r.accountId);
    const recent = await q.query<{ open: string; n: string; total: string }>(
      `SELECT count(*) FILTER (WHERE status IN ('review', 'queued', 'sending'))::text AS open,
              count(*) FILTER (WHERE created_at > now() - interval '24 hours')::text AS n,
              COALESCE(SUM(amount_micro) FILTER (WHERE created_at > now() - interval '24 hours' AND status <> 'returned'), 0)::text AS total
       FROM withdrawals WHERE account_id = $1`,
      [r.accountId],
    );
    const { open, n, total } = recent.rows[0]!;
    if (Number(open) > 0) throw new WithdrawalLimitError("open_withdrawal");
    if (Number(n) >= policy.maxPerDay) throw new WithdrawalLimitError("too_many_today");

    const available = await getWithdrawable(q, r.accountId);
    const amount = r.amountMicro === "all" ? available : r.amountMicro;
    if (amount <= 0n) throw new InsufficientCreditError(available, amount);
    if (amount > available) throw new InsufficientCreditError(available, amount);
    if (amount < DUST_MICRO || (amount < policy.minMicro && amount !== available))
      throw new WithdrawalLimitError("below_minimum");

    const id = randomUUID();
    const auto = BigInt(total) + amount <= policy.autoMicro;
    const { rows } = await q.query<WithdrawalRow>(
      `INSERT INTO withdrawals (id, chain_id, account_id, recipient, amount_micro, status, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
      [
        id,
        r.chainId,
        r.accountId,
        recipient,
        big(amount),
        auto ? "queued" : "review",
        auto ? null : "Large withdrawals are checked by a person first",
      ],
    );
    await q.query(
      `INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key, memo)
       VALUES ($1, 'withdrawal', $2, $3, $4)`,
      [r.accountId, big(-amount), `withdrawal:${id}`, JSON.stringify({ asset: "USDG" })],
    );
    return toWithdrawal(rows[0]!);
  });
}

/**
 * Give the credit back. Only from states in which no signed transfer can still land: "review"
 * and "queued" (see the payout worker: a row leaves "sending" only once its transfer has expired).
 * An account can cancel by itself only what was never signed. After that a person looks at the
 * chain first, so that a provider's wrong answer can never turn into paid and returned.
 */
export async function returnWithdrawal(
  db: Db,
  id: string,
  from: ("review" | "queued")[],
  d: {
    note: string;
    accountId?: string;
    /** Only if no transfer was ever signed for it. */ unsignedOnly?: boolean;
  },
): Promise<Withdrawal | null> {
  return db.tx(async (q) => {
    const { rows } = await q.query<WithdrawalRow>(
      `UPDATE withdrawals SET status = 'returned', note = $3, closed_at = now(), updated_at = now()
       WHERE id = $1 AND status = ANY($2::text[]) AND ($4::uuid IS NULL OR (account_id = $4::uuid AND payer IS NULL))
         AND (NOT $5::boolean OR payer IS NULL) RETURNING ${COLUMNS}`,
      [id, from, d.note.slice(0, 300), d.accountId ?? null, d.unsignedOnly ?? false],
    );
    if (!rows[0]) return null;
    const w = toWithdrawal(rows[0]);
    await q.query(
      `INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key, memo)
       VALUES ($1, 'withdrawal_returned', $2, $3, '{"asset":"USDG"}')`,
      [w.accountId, big(w.amountMicro), `withdrawal-returned:${id}`],
    );
    return w;
  });
}

/** An admin lets a waiting withdrawal go out. Attempts start over. */
export async function approveWithdrawal(q: Queryable, id: string, by: string): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE withdrawals SET status = 'queued', approved_by = $2, note = NULL, attempts = 0, updated_at = now()
     WHERE id = $1 AND status = 'review' RETURNING id`,
    [id, by.toLowerCase()],
  );
  return rows.length === 1;
}

export async function listWithdrawals(q: Queryable, accountId: string, limit: number): Promise<Withdrawal[]> {
  const { rows } = await q.query<WithdrawalRow>(
    `SELECT ${COLUMNS} FROM withdrawals WHERE account_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [accountId, limit],
  );
  return rows.map(toWithdrawal);
}

export async function getWithdrawal(q: Queryable, id: string): Promise<Withdrawal | null> {
  const { rows } = await q.query<WithdrawalRow>(`SELECT ${COLUMNS} FROM withdrawals WHERE id = $1`, [id]);
  return rows[0] ? toWithdrawal(rows[0]) : null;
}

/** Everything still open, the ones that wait for a person first. */
export async function listOpenWithdrawals(q: Queryable, limit: number): Promise<Withdrawal[]> {
  const { rows } = await q.query<WithdrawalRow>(
    `SELECT ${COLUMNS} FROM withdrawals WHERE status IN ('review', 'queued', 'sending')
     ORDER BY (status = 'review') DESC, created_at LIMIT $1`,
    [limit],
  );
  return rows.map(toWithdrawal);
}

/** What we owe: credit on every account, plus withdrawals that have left a balance but are not paid. */
export async function getLiabilities(
  q: Queryable,
): Promise<{ balancesMicro: bigint; openWithdrawalsMicro: bigint }> {
  const { rows } = await q.query<{ balances: string; open: string }>(
    `SELECT (SELECT COALESCE(SUM(amount_micro), 0) FROM ledger_entries)::text AS balances,
            (SELECT COALESCE(SUM(amount_micro), 0) FROM withdrawals WHERE status IN ('review', 'queued', 'sending'))::text AS open`,
    [],
  );
  return { balancesMicro: BigInt(rows[0]!.balances), openWithdrawalsMicro: BigInt(rows[0]!.open) };
}

// ---- Payout worker ----

/** Queued rows that are due: new ones at once, ones looked at before after `retrySeconds`. */
export async function listQueuedWithdrawals(
  q: Queryable,
  chainId: number,
  retrySeconds: number,
  limit: number,
): Promise<Withdrawal[]> {
  const { rows } = await q.query<WithdrawalRow>(
    `SELECT ${COLUMNS} FROM withdrawals
     WHERE chain_id = $1 AND status = 'queued' AND (updated_at = created_at OR updated_at <= now() - make_interval(secs => $2))
     ORDER BY updated_at LIMIT $3`,
    [chainId, retrySeconds, limit],
  );
  return rows.map(toWithdrawal);
}

/** Sent rows not looked at for `staleSeconds`, least recently checked first. */
export async function listSendingWithdrawals(
  q: Queryable,
  chainId: number,
  staleSeconds: number,
  limit: number,
): Promise<Withdrawal[]> {
  const { rows } = await q.query<WithdrawalRow>(
    `SELECT ${COLUMNS} FROM withdrawals
     WHERE chain_id = $1 AND status = 'sending' AND updated_at <= now() - make_interval(secs => $2)
     ORDER BY updated_at LIMIT $3`,
    [chainId, staleSeconds, limit],
  );
  return rows.map(toWithdrawal);
}

export async function touchWithdrawal(q: Queryable, id: string): Promise<void> {
  await q.query("UPDATE withdrawals SET updated_at = now() WHERE id = $1", [id]);
}

/**
 * The worker's own check before it signs: the row pays the account's wallet and the same amount
 * left that account's balance. A row that was not written by requestWithdrawal() fails it.
 */
export async function isBackedByLedger(q: Queryable, id: string): Promise<boolean> {
  const { rows } = await q.query(
    `SELECT 1 FROM withdrawals w
     JOIN accounts a ON a.id = w.account_id AND a.address = w.recipient
     JOIN ledger_entries l ON l.account_id = w.account_id AND l.kind = 'withdrawal'
       AND l.idempotency_key = 'withdrawal:' || w.id::text AND l.amount_micro = -w.amount_micro
     WHERE w.id = $1 AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.idempotency_key = 'withdrawal-returned:' || w.id::text)`,
    [id],
  );
  return rows.length === 1;
}

/** Sent in the last 24 hours without an admin. */
export async function autoPaidLastDay(q: Queryable): Promise<bigint> {
  const { rows } = await q.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount_micro), 0)::text AS total FROM withdrawals
     WHERE sent_at > now() - interval '24 hours' AND approved_by IS NULL AND status IN ('sending', 'paid')`,
    [],
  );
  return BigInt(rows[0]!.total);
}

/** queued -> sending, with everything needed to find the transfer again. Stored before it is broadcast. */
export async function markWithdrawalSending(
  q: Queryable,
  id: string,
  t: { payer: string; validBefore: bigint; txHash: string },
): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE withdrawals SET status = 'sending', payer = $2, valid_before = $3, tx_hash = $4,
            attempts = attempts + 1, note = NULL, sent_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'queued' AND (payer IS NULL OR payer = $2) RETURNING id`,
    [id, t.payer.toLowerCase(), big(t.validBefore), t.txHash.toLowerCase()],
  );
  return rows.length === 1;
}

/** Nothing was signed or sent this time. Back in the queue, or to a person after `maxAttempts`. */
export async function failWithdrawalAttempt(
  q: Queryable,
  id: string,
  note: string,
  maxAttempts: number,
): Promise<void> {
  await q.query(
    `UPDATE withdrawals SET attempts = attempts + 1, note = $2, updated_at = now(),
            status = CASE WHEN attempts + 1 >= $3 THEN 'review' ELSE 'queued' END
     WHERE id = $1 AND status = 'queued'`,
    [id, note.slice(0, 300), maxAttempts],
  );
}

export async function holdWithdrawal(q: Queryable, id: string, note: string): Promise<boolean> {
  const { rows } = await q.query(
    "UPDATE withdrawals SET status = 'review', note = $2, updated_at = now() WHERE id = $1 AND status = 'queued' RETURNING id",
    [id, note.slice(0, 300)],
  );
  return rows.length === 1;
}

export async function markWithdrawalPaid(q: Queryable, id: string): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE withdrawals SET status = 'paid', note = NULL, closed_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'sending' RETURNING id`,
    [id],
  );
  return rows.length === 1;
}

/** The signed transfer expired unused, so it can never land: try again, or ask a person after `maxAttempts`. */
export async function releaseExpiredWithdrawal(
  q: Queryable,
  id: string,
  validBefore: bigint,
  maxAttempts: number,
): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE withdrawals SET status = CASE WHEN attempts >= $3 THEN 'review' ELSE 'queued' END,
            note = 'The transfer did not go through', sent_at = NULL, updated_at = now()
     WHERE id = $1 AND status = 'sending' AND valid_before = $2 RETURNING id`,
    [id, big(validBefore), maxAttempts],
  );
  return rows.length === 1;
}
