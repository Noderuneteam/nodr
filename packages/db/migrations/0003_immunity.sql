-- Collective Immunity: user reports, and the versioned Merkle roots of the threat list.

CREATE TABLE threat_reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id),
  chain_id     integer NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('tx', 'address', 'domain')),
  -- Lowercase tx hash or address, or a normalized hostname.
  target       text NOT NULL CHECK (length(target) BETWEEN 3 AND 253),
  note         text CHECK (note IS NULL OR length(note) <= 1000),
  -- pending: waiting for the verifier. needs_review: a person decides. verified/rejected: final.
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'rejected', 'needs_review')),
  -- Written only by the verifier or a reviewer, never from user input.
  verdict      jsonb,
  attempts     integer NOT NULL DEFAULT 0,
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz,
  UNIQUE (account_id, chain_id, kind, target)
);
CREATE INDEX threat_reports_queue_idx ON threat_reports (next_try_at) WHERE status = 'pending';
CREATE INDEX threat_reports_review_idx ON threat_reports (created_at) WHERE status = 'needs_review';
CREATE INDEX threat_reports_account_idx ON threat_reports (account_id, created_at DESC);

ALTER TABLE threat_entries
  ADD CONSTRAINT threat_entries_report_fk FOREIGN KEY (report_id) REFERENCES threat_reports(id);

-- One row per distinct threat list. `dataset` is the exact list behind `root`, published so
-- anyone can rebuild the root and check it against the on-chain ThreatRegistry.
CREATE TABLE threat_roots (
  id               bigserial PRIMARY KEY,
  root             text NOT NULL CHECK (root ~ '^0x[0-9a-f]{64}$'),
  leaf_count       integer NOT NULL CHECK (leaf_count >= 0),
  dataset_hash     text NOT NULL CHECK (dataset_hash ~ '^0x[0-9a-f]{64}$'),
  dataset          jsonb NOT NULL,
  -- built: not on-chain yet. submitted: tx sent. confirmed: the registry holds this root.
  status           text NOT NULL DEFAULT 'built' CHECK (status IN ('built', 'submitted', 'confirmed', 'superseded')),
  chain_id         integer,
  onchain_version  bigint,
  tx_hash          text CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-f]{64}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX threat_roots_status_idx ON threat_roots (status, id DESC);
