-- Opt-in wallet tracking for the footprint score. Only the signed-in account's own address
-- can be tracked (no list of "my other wallets" is ever stored). Transfers are public chain
-- data; they are kept only while tracking is on and deleted with it.

CREATE TABLE tracked_wallets (
  account_id        uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  chain_id          integer NOT NULL,
  address           text NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  backfill_status   text NOT NULL DEFAULT 'pending' CHECK (backfill_status IN ('pending', 'done', 'partial')),
  backfilled_to     bigint,
  stored_transfers  integer NOT NULL DEFAULT 0 CHECK (stored_transfers >= 0),
  -- A very busy wallet (a bot or a service) stops being stored past the cap.
  capped            boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, address)
);
CREATE INDEX tracked_wallets_backfill ON tracked_wallets (chain_id, created_at) WHERE backfill_status = 'pending';

CREATE TABLE wallet_transfers (
  chain_id      integer NOT NULL,
  address       text NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  token         text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  block_number  bigint NOT NULL,
  log_index     integer NOT NULL,
  tx_hash       text NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  from_addr     text NOT NULL CHECK (from_addr ~ '^0x[0-9a-f]{40}$'),
  to_addr       text NOT NULL CHECK (to_addr ~ '^0x[0-9a-f]{40}$'),
  value         numeric(78, 0) NOT NULL CHECK (value >= 0),
  PRIMARY KEY (chain_id, address, block_number, log_index)
);
