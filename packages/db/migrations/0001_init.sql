-- Noderune initial schema.
-- Money is integer micro-dollars (bigint). The ledger is append-only and enforced by triggers.

CREATE TABLE accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  address     text NOT NULL UNIQUE CHECK (address ~ '^0x[0-9a-f]{40}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE ledger_kind AS ENUM ('deposit', 'reserve', 'release', 'spend', 'refund', 'adjustment');

CREATE TABLE ledger_entries (
  id               bigserial PRIMARY KEY,
  account_id       uuid NOT NULL REFERENCES accounts(id),
  kind             ledger_kind NOT NULL,
  amount_micro     bigint NOT NULL CHECK (amount_micro <> 0),
  idempotency_key  text NOT NULL UNIQUE,
  reservation_id   uuid,
  memo             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (kind IN ('deposit', 'release', 'refund') AND amount_micro > 0)
    OR (kind IN ('reserve', 'spend') AND amount_micro < 0)
    OR kind = 'adjustment'
  )
);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id);

CREATE FUNCTION noderune_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END
$$;

CREATE TRIGGER ledger_entries_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION noderune_forbid_mutation();

CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION noderune_forbid_mutation();

CREATE TABLE reservations (
  id            uuid PRIMARY KEY,
  account_id    uuid NOT NULL REFERENCES accounts(id),
  amount_micro  bigint NOT NULL CHECK (amount_micro > 0),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'released')),
  purpose       text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz
);
CREATE INDEX reservations_open_idx ON reservations (account_id) WHERE status = 'open';

CREATE TABLE deposits (
  id               bigserial PRIMARY KEY,
  chain_id         integer NOT NULL,
  tx_hash          text NOT NULL,
  log_index        integer NOT NULL,
  block_number     bigint NOT NULL,
  asset            text NOT NULL CHECK (asset IN ('ETH', 'USDG')),
  payer            text NOT NULL,
  amount_raw       numeric(78, 0) NOT NULL CHECK (amount_raw > 0),
  usd_micro        bigint NOT NULL CHECK (usd_micro >= 0),
  eth_price_micro  bigint,
  account_id       uuid NOT NULL REFERENCES accounts(id),
  -- unpriced: an ETH payment seen before a usable price sample existed; credited later.
  status           text NOT NULL DEFAULT 'credited' CHECK (status IN ('credited', 'unpriced')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, tx_hash, log_index)
);
CREATE INDEX deposits_unpriced_idx ON deposits (chain_id, block_number) WHERE status = 'unpriced';

-- ETH/USD samples taken by the watcher at the chain head. ETH payments are priced
-- from the samples around their own block, never from a price chosen later.
CREATE TABLE price_samples (
  chain_id      integer NOT NULL,
  block_number  bigint NOT NULL,
  price_micro   bigint NOT NULL CHECK (price_micro > 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, block_number)
);

CREATE TABLE auth_nonces (
  nonce       text PRIMARY KEY,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX auth_nonces_expires_idx ON auth_nonces (expires_at);

CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id),
  token_hash  text NOT NULL UNIQUE,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX sessions_account_idx ON sessions (account_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE watcher_cursors (
  name          text PRIMARY KEY,
  block_number  bigint NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- EIP-3009 USDG authorizations waiting to be submitted. Crediting never happens here:
-- the payments watcher credits from the on-chain Transfer log, so a front-run settlement
-- still credits exactly once.
CREATE TABLE settlements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chain_id      integer NOT NULL,
  token         text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  payer         text NOT NULL CHECK (payer ~ '^0x[0-9a-f]{40}$'),
  recipient     text NOT NULL CHECK (recipient ~ '^0x[0-9a-f]{40}$'),
  nonce         text NOT NULL CHECK (nonce ~ '^0x[0-9a-f]{64}$'),
  value_raw     numeric(78, 0) NOT NULL CHECK (value_raw > 0),
  valid_after   bigint NOT NULL,
  valid_before  bigint NOT NULL,
  signature     text NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                -- consumed: the authorization was used or cancelled by a transaction that was not ours.
                CHECK (status IN ('pending', 'submitted', 'confirmed', 'consumed', 'failed', 'expired')),
  tx_hash       text,
  error         text,
  attempts      integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, payer, nonce)
);
CREATE INDEX settlements_open_idx ON settlements (chain_id, status, updated_at) WHERE status IN ('pending', 'submitted');
CREATE INDEX settlements_payer_idx ON settlements (payer, status);
