import { randomUUID } from "node:crypto";
import { big, type Db, type Queryable } from "./db.js";

export class InsufficientCreditError extends Error {
  constructor(
    readonly available: bigint,
    readonly requested: bigint,
  ) {
    super(`Insufficient credit: available ${available}, requested ${requested}`);
  }
}

export class ReservationClosedError extends Error {}

export type CreditKind = "deposit" | "token_deposit" | "refund" | "adjustment";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Find or create the account for a wallet address (stored lowercase). */
export async function ensureAccount(q: Queryable, address: string): Promise<string> {
  if (!ADDRESS_RE.test(address)) throw new Error(`Invalid address: ${address}`);
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO accounts (address) VALUES ($1)
     ON CONFLICT (address) DO UPDATE SET address = EXCLUDED.address
     RETURNING id`,
    [address.toLowerCase()],
  );
  return rows[0]!.id;
}

/** Spendable balance: sum of every ledger entry (open reservations are already negative). */
export async function getBalance(q: Queryable, accountId: string): Promise<bigint> {
  const { rows } = await q.query<{ balance: string }>(
    "SELECT COALESCE(SUM(amount_micro), 0)::text AS balance FROM ledger_entries WHERE account_id = $1",
    [accountId],
  );
  return BigInt(rows[0]!.balance);
}

/** Serialise every balance-changing operation of one account inside a transaction. Returns its wallet. */
export async function lockAccount(q: Queryable, accountId: string): Promise<string> {
  const { rows } = await q.query<{ address: string }>(
    "SELECT address FROM accounts WHERE id = $1 FOR UPDATE",
    [accountId],
  );
  if (!rows[0]) throw new Error(`Unknown account ${accountId}`);
  return rows[0].address;
}

/**
 * Add credit. Idempotent: the same key never credits twice.
 * Returns true if this call created the entry.
 */
export async function credit(
  q: Queryable,
  input: { accountId: string; kind: CreditKind; amount: bigint; key: string; memo?: object },
): Promise<boolean> {
  if (input.amount <= 0n && input.kind !== "adjustment") throw new Error("Credit must be positive");
  if (input.amount === 0n) throw new Error("Amount cannot be zero");
  if (input.amount < 0n) {
    if ("tx" in q) throw new Error("A negative adjustment needs a transaction");
    // A negative adjustment must not race a reservation into a negative balance.
    // Callers pass the transaction handle from db.tx() so the lock holds until commit.
    await lockAccount(q, input.accountId);
    const available = await getBalance(q, input.accountId);
    if (available + input.amount < 0n) throw new InsufficientCreditError(available, -input.amount);
  }
  const { rows } = await q.query(
    `INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key, memo)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [input.accountId, input.kind, big(input.amount), input.key, JSON.stringify(input.memo ?? {})],
  );
  return rows.length === 1;
}

/**
 * Hold credit before a metered job (AI call, GPU pod). Fails if the balance is too low.
 * Idempotent on `key`: repeating the call returns the existing reservation.
 */
export async function reserve(
  db: Db,
  input: { accountId: string; amount: bigint; purpose: string; key: string },
): Promise<string> {
  return db.tx((q) => reserveIn(q, input));
}

/** reserve() inside a caller-owned transaction, so the hold commits together with the caller's rows. */
export async function reserveIn(
  q: Queryable,
  input: { accountId: string; amount: bigint; purpose: string; key: string },
): Promise<string> {
  if (input.amount <= 0n) throw new Error("Reservation must be positive");
  {
    await lockAccount(q, input.accountId);
    // The key is scoped to the account: another account reusing the same job key
    // must never receive (and later settle against) this account's reservation.
    const key = `reserve:${input.accountId}:${input.key}`;
    const existing = await q.query<{ reservation_id: string }>(
      "SELECT reservation_id FROM ledger_entries WHERE idempotency_key = $1 AND account_id = $2",
      [key, input.accountId],
    );
    if (existing.rows[0]) return existing.rows[0].reservation_id;

    const available = await getBalance(q, input.accountId);
    if (available < input.amount) throw new InsufficientCreditError(available, input.amount);

    const id = randomUUID();
    await q.query(
      "INSERT INTO reservations (id, account_id, amount_micro, purpose) VALUES ($1, $2, $3, $4)",
      [id, input.accountId, big(input.amount), input.purpose],
    );
    await q.query(
      `INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key, reservation_id)
       VALUES ($1, 'reserve', $2, $3, $4)`,
      [input.accountId, big(-input.amount), key, id],
    );
    return id;
  }
}

/**
 * Close a reservation: release the hold and charge what was actually used.
 * `used` is capped at the reserved amount; the caller must stop work before exceeding it.
 * Settling an already-closed reservation is a no-op that returns the recorded result.
 */
export async function settle(db: Db, reservationId: string, used: bigint): Promise<{ charged: bigint }> {
  return db.tx((q) => settleIn(q, reservationId, used));
}

/** settle() inside a caller-owned transaction. */
export async function settleIn(
  q: Queryable,
  reservationId: string,
  used: bigint,
): Promise<{ charged: bigint }> {
  if (used < 0n) throw new Error("Used amount cannot be negative");
  {
    const { rows } = await q.query<{ account_id: string; amount: string; status: string }>(
      "SELECT account_id, amount_micro::text AS amount, status FROM reservations WHERE id = $1 FOR UPDATE",
      [reservationId],
    );
    const r = rows[0];
    if (!r) throw new Error(`Unknown reservation ${reservationId}`);
    if (r.status !== "open") {
      const spent = await q.query<{ amount: string }>(
        "SELECT COALESCE(SUM(-amount_micro), 0)::text AS amount FROM ledger_entries WHERE reservation_id = $1 AND kind = 'spend'",
        [reservationId],
      );
      return { charged: BigInt(spent.rows[0]!.amount) };
    }
    const reserved = BigInt(r.amount);
    const charged = used > reserved ? reserved : used;

    await q.query(
      `INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key, reservation_id)
       VALUES ($1, 'release', $2, $3, $4)`,
      [r.account_id, big(reserved), `release:${reservationId}`, reservationId],
    );
    if (charged > 0n) {
      await q.query(
        `INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key, reservation_id)
         VALUES ($1, 'spend', $2, $3, $4)`,
        [r.account_id, big(-charged), `spend:${reservationId}`, reservationId],
      );
    }
    await q.query("UPDATE reservations SET status = $2, closed_at = now() WHERE id = $1", [
      reservationId,
      charged > 0n ? "settled" : "released",
    ]);
    return { charged };
  }
}

export interface DepositInput {
  chainId: number;
  txHash: string;
  logIndex: number;
  blockNumber: bigint;
  asset: "ETH" | "USDG";
  payer: string;
  amountRaw: bigint;
  /** null: no usable price yet. The deposit is stored as unpriced and credited by priceDeposit(). */
  usdMicro: bigint | null;
  ethPriceMicro?: bigint;
}

/**
 * Record an on-chain payment and credit the payer's account in one transaction.
 * Exactly-once per (chain, tx, log index), however many times the watcher sees it.
 */
export async function recordDeposit(
  db: Db,
  d: DepositInput,
): Promise<{ credited: boolean; accountId: string }> {
  return db.tx(async (q) => {
    const accountId = await ensureAccount(q, d.payer);
    const inserted = await q.query(
      `INSERT INTO deposits
         (chain_id, tx_hash, log_index, block_number, asset, payer, amount_raw, usd_micro, eth_price_micro, account_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING
       RETURNING id`,
      [
        d.chainId,
        d.txHash.toLowerCase(),
        d.logIndex,
        big(d.blockNumber),
        d.asset,
        d.payer.toLowerCase(),
        big(d.amountRaw),
        big(d.usdMicro ?? 0n),
        d.ethPriceMicro === undefined ? null : big(d.ethPriceMicro),
        accountId,
        d.usdMicro === null ? "unpriced" : "credited",
      ],
    );
    if (inserted.rows.length === 0 || d.usdMicro === null) return { credited: false, accountId };
    if (d.usdMicro > 0n) {
      await credit(q, {
        accountId,
        kind: "deposit",
        amount: d.usdMicro,
        key: `deposit:${d.chainId}:${d.txHash.toLowerCase()}:${d.logIndex}`,
        memo: { asset: d.asset, amountRaw: d.amountRaw.toString() },
      });
    }
    return { credited: d.usdMicro > 0n, accountId };
  });
}

export interface UnpricedDeposit {
  txHash: string;
  logIndex: number;
  blockNumber: bigint;
  amountRaw: bigint;
}

export async function listUnpricedDeposits(
  q: Queryable,
  chainId: number,
  limit: number,
): Promise<UnpricedDeposit[]> {
  const { rows } = await q.query<{
    tx_hash: string;
    log_index: number;
    block_number: string;
    amount_raw: string;
  }>(
    `SELECT tx_hash, log_index, block_number::text AS block_number, amount_raw::text AS amount_raw
     FROM deposits WHERE chain_id = $1 AND status = 'unpriced'
     ORDER BY block_number, log_index LIMIT $2`,
    [chainId, limit],
  );
  return rows.map((r) => ({
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: BigInt(r.block_number),
    amountRaw: BigInt(r.amount_raw),
  }));
}

/**
 * Price an unpriced deposit and credit it, exactly once: the status change is a
 * compare-and-set and the credit uses the same key recordDeposit would have used.
 */
export async function priceDeposit(
  db: Db,
  d: { chainId: number; txHash: string; logIndex: number; usdMicro: bigint; ethPriceMicro: bigint },
): Promise<boolean> {
  if (d.usdMicro < 0n) throw new Error("usdMicro cannot be negative");
  return db.tx(async (q) => {
    const { rows } = await q.query<{ account_id: string; asset: string; amount_raw: string }>(
      `UPDATE deposits SET status = 'credited', usd_micro = $4, eth_price_micro = $5
       WHERE chain_id = $1 AND tx_hash = $2 AND log_index = $3 AND status = 'unpriced'
       RETURNING account_id, asset, amount_raw::text AS amount_raw`,
      [d.chainId, d.txHash.toLowerCase(), d.logIndex, big(d.usdMicro), big(d.ethPriceMicro)],
    );
    const r = rows[0];
    if (!r || d.usdMicro === 0n) return false;
    return credit(q, {
      accountId: r.account_id,
      kind: "deposit",
      amount: d.usdMicro,
      key: `deposit:${d.chainId}:${d.txHash.toLowerCase()}:${d.logIndex}`,
      memo: { asset: r.asset, amountRaw: r.amount_raw },
    });
  });
}

export interface DepositView {
  asset: string;
  txHash: string;
  logIndex: number;
  blockNumber: bigint;
  amountRaw: bigint;
  usdMicro: bigint;
  status: "credited" | "unpriced";
  createdAt: string;
}

/** Recent deposits of one account, newest first. */
export async function listDeposits(q: Queryable, accountId: string, limit: number): Promise<DepositView[]> {
  const { rows } = await q.query<{
    asset: string;
    tx_hash: string;
    log_index: number;
    block_number: string;
    amount_raw: string;
    usd_micro: string;
    status: "credited" | "unpriced";
    created_at: Date | string;
  }>(
    `SELECT asset, tx_hash, log_index, block_number::text AS block_number, amount_raw::text AS amount_raw,
            usd_micro::text AS usd_micro, status, created_at
     FROM deposits WHERE account_id = $1 ORDER BY block_number DESC, log_index DESC LIMIT $2`,
    [accountId, limit],
  );
  return rows.map((r) => ({
    asset: r.asset,
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: BigInt(r.block_number),
    amountRaw: BigInt(r.amount_raw),
    usdMicro: BigInt(r.usd_micro),
    status: r.status,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}
