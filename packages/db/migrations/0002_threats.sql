-- Collective Immunity threat list. Security checks read it; verified reports and seeds write it.
-- The only update is delisting (setting delisted_at); a later relisting is a new row.

CREATE TABLE threat_entries (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('address', 'domain')),
  -- Lowercase 0x address, or a lowercase ASCII (punycode) hostname.
  value        text NOT NULL CHECK (length(value) BETWEEN 3 AND 253),
  reason       text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  source       text NOT NULL CHECK (source IN ('seed', 'report', 'manual')),
  report_id    uuid,
  listed_at    timestamptz NOT NULL DEFAULT now(),
  delisted_at  timestamptz,
  CHECK (kind <> 'address' OR value ~ '^0x[0-9a-f]{40}$'),
  CHECK (kind <> 'domain' OR value ~ '^[a-z0-9.-]+$')
);
CREATE UNIQUE INDEX threat_entries_active_idx ON threat_entries (kind, value) WHERE delisted_at IS NULL;
