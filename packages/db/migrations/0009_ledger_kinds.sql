-- New ledger kinds. They get their own migration because Postgres does not allow a new enum
-- value to be used in the transaction that adds it.
ALTER TYPE ledger_kind ADD VALUE IF NOT EXISTS 'withdrawal';
ALTER TYPE ledger_kind ADD VALUE IF NOT EXISTS 'withdrawal_returned';
-- Credit bought with the project token. Spendable, never withdrawable: otherwise anyone could
-- sell the token to the treasury at the price we quoted.
ALTER TYPE ledger_kind ADD VALUE IF NOT EXISTS 'token_deposit';
