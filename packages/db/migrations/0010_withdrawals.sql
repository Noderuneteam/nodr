-- Users take unspent credit back in USDG, to the wallet the account belongs to and nowhere else.

ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_sign_check CHECK (
  (kind IN ('deposit', 'release', 'refund', 'withdrawal_returned', 'token_deposit') AND amount_micro > 0)
  OR (kind IN ('reserve', 'spend', 'withdrawal') AND amount_micro < 0)
  OR kind = 'adjustment'
);

-- review    waits for an admin (large, over the daily limit, or it failed too often)
-- queued    will be sent by the payout worker
-- sending   a signed transfer exists; it may land at any moment until valid_before
-- paid      the transfer is on chain in a block that is final enough
-- returned  nothing was sent and the credit is back on the balance
CREATE TABLE withdrawals (
  id            uuid PRIMARY KEY,
  chain_id      integer NOT NULL,
  account_id    uuid NOT NULL REFERENCES accounts(id),
  recipient     text NOT NULL CHECK (recipient ~ '^0x[0-9a-f]{40}$'),
  amount_micro  bigint NOT NULL CHECK (amount_micro > 0),
  status        text NOT NULL CHECK (status IN ('review', 'queued', 'sending', 'paid', 'returned')),
  -- Set with the first signature. The one-time nonce belongs to this wallet, so another
  -- payout wallet must never take over the row.
  payer         text CHECK (payer ~ '^0x[0-9a-f]{40}$'),
  valid_before  bigint,
  tx_hash       text,
  attempts      integer NOT NULL DEFAULT 0,
  note          text,
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  sent_at       timestamptz,
  closed_at     timestamptz,
  CHECK (status NOT IN ('sending', 'paid') OR (payer IS NOT NULL AND valid_before IS NOT NULL AND tx_hash IS NOT NULL))
);
-- One open withdrawal per account, enforced by the database.
CREATE UNIQUE INDEX withdrawals_one_open_idx ON withdrawals (account_id) WHERE status IN ('review', 'queued', 'sending');
CREATE INDEX withdrawals_open_idx ON withdrawals (chain_id, status, updated_at) WHERE status IN ('review', 'queued', 'sending');
CREATE INDEX withdrawals_account_idx ON withdrawals (account_id, created_at DESC);
CREATE INDEX withdrawals_sent_idx ON withdrawals (sent_at) WHERE sent_at IS NOT NULL;
