-- Privacy foundation: address labels (for the footprint score) and the public ERC-5564
-- announcement index that wallets scan locally for payments to their stealth addresses.

CREATE TABLE address_labels (
  address     text PRIMARY KEY CHECK (address ~ '^0x[0-9a-f]{40}$'),
  kind        text NOT NULL CHECK (kind IN ('exchange', 'robinhood', 'bridge', 'service')),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  source      text NOT NULL CHECK (length(source) BETWEEN 1 AND 200),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Copies of on-chain Announcement events. Public data: anyone can rebuild this table.
-- No account or user data is stored here, and requests to read it carry none either.
CREATE TABLE stealth_announcements (
  id                 bigserial PRIMARY KEY,
  chain_id           integer NOT NULL,
  block_number       bigint NOT NULL,
  log_index          integer NOT NULL,
  tx_hash            text NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  scheme_id          numeric(78, 0) NOT NULL,
  stealth_address    text NOT NULL CHECK (stealth_address ~ '^0x[0-9a-f]{40}$'),
  caller             text NOT NULL CHECK (caller ~ '^0x[0-9a-f]{40}$'),
  ephemeral_pub_key  text NOT NULL CHECK (ephemeral_pub_key ~ '^0x([0-9a-f]{2})*$' AND length(ephemeral_pub_key) <= 1026),
  metadata           text NOT NULL CHECK (metadata ~ '^0x([0-9a-f]{2})*$' AND length(metadata) <= 2050),
  view_tag           smallint CHECK (view_tag BETWEEN 0 AND 255),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, tx_hash, log_index)
);
CREATE INDEX stealth_announcements_chain_id ON stealth_announcements (chain_id, id);
