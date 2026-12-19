-- Which tokens were looked up on the site: public token contracts only, never wallets and never who asked.
CREATE TABLE checked_tokens (
  address       text PRIMARY KEY CHECK (address ~ '^0x[0-9a-f]{40}$'),
  -- What the token calls itself, if that is plain text. Anyone can pick any name.
  symbol        text CHECK (symbol ~ '^[A-Za-z0-9$_+-]{1,16}$'),
  times         integer NOT NULL DEFAULT 1,
  -- Cut to the hour, so a row cannot be matched to one visit.
  checked_hour  timestamptz NOT NULL DEFAULT date_trunc('hour', now())
);
