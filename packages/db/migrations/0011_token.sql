-- Groundwork for the project token. Nothing here is written until TOKEN_ADDRESS is configured,
-- except daily_usage, which limits paid AI calls for everyone.

-- Balances are sampled about once an hour; perks follow the 7-day average, so tokens borrowed
-- or bought for a moment are worth next to nothing.
CREATE TABLE holder_sample_runs (
  id        bigserial PRIMARY KEY,
  token     text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  taken_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX holder_sample_runs_idx ON holder_sample_runs (token, taken_at);

CREATE TABLE holder_samples (
  run_id       bigint NOT NULL REFERENCES holder_sample_runs(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES accounts(id),
  balance_raw  numeric(78, 0) NOT NULL CHECK (balance_raw > 0),
  PRIMARY KEY (account_id, run_id)
);
CREATE INDEX holder_samples_run_idx ON holder_samples (run_id);

CREATE TABLE daily_usage (
  account_id  uuid NOT NULL REFERENCES accounts(id),
  day         date NOT NULL,
  what        text NOT NULL,
  used        integer NOT NULL CHECK (used > 0),
  PRIMARY KEY (account_id, day, what)
);
CREATE INDEX daily_usage_day_idx ON daily_usage (day);

-- One reward per verified report that added something new to the threat list.
CREATE TABLE token_rewards (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token       text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  report_id   uuid NOT NULL UNIQUE REFERENCES threat_reports(id),
  chain_id    integer NOT NULL,
  kind        text NOT NULL,
  target      text NOT NULL,
  account_id  uuid NOT NULL REFERENCES accounts(id),
  amount_raw  numeric(78, 0) NOT NULL CHECK (amount_raw > 0),
  tx_hash     text CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  paid_at     timestamptz,
  UNIQUE (chain_id, kind, target)
);
CREATE INDEX token_rewards_account_idx ON token_rewards (account_id);

-- Published burns: one transaction per row, checkable by anyone.
CREATE TABLE token_burns (
  tx_hash     text PRIMARY KEY CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  token       text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  week_start  date NOT NULL,
  amount_raw  numeric(78, 0) NOT NULL CHECK (amount_raw > 0),
  created_at  timestamptz NOT NULL DEFAULT now()
);
