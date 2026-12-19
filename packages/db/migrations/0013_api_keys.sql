-- Keys for the AI API, and one row per call. No prompt and no answer is ever stored, only counts.

CREATE TABLE api_keys (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES accounts(id),
  name               text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  key_hash           text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  -- The last characters, so people can tell their keys apart.
  hint               text NOT NULL CHECK (char_length(hint) = 4),
  daily_limit_micro  bigint NOT NULL CHECK (daily_limit_micro > 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz,
  revoked_at         timestamptz
);
CREATE INDEX api_keys_account_idx ON api_keys (account_id);

CREATE TABLE ai_calls (
  id              uuid PRIMARY KEY,
  key_id          uuid NOT NULL REFERENCES api_keys(id),
  account_id      uuid NOT NULL REFERENCES accounts(id),
  reservation_id  uuid NOT NULL UNIQUE REFERENCES reservations(id),
  model           text NOT NULL,
  held_micro      bigint NOT NULL CHECK (held_micro > 0),
  -- Null while the answer is on its way.
  charged_micro   bigint CHECK (charged_micro >= 0 AND charged_micro <= held_micro),
  input_tokens    integer CHECK (input_tokens >= 0),
  output_tokens   integer CHECK (output_tokens >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  CHECK ((charged_micro IS NULL) = (closed_at IS NULL))
);
CREATE INDEX ai_calls_key_idx ON ai_calls (key_id, created_at);
CREATE INDEX ai_calls_day_idx ON ai_calls (created_at);
CREATE INDEX ai_calls_open_idx ON ai_calls (account_id) WHERE closed_at IS NULL;

-- A balance is the sum of all entries. An agent adds three per call, so that sum has to be read
-- from the index alone.
CREATE INDEX ledger_entries_balance_idx ON ledger_entries (account_id) INCLUDE (amount_micro);
DROP INDEX ledger_entries_account_idx;
CREATE INDEX ledger_entries_recent_idx ON ledger_entries (account_id, id DESC);
