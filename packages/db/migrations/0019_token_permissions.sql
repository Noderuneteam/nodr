-- Which contracts were ever allowed to take which token, read from public Approval events.
-- Never whose wallet gave the permission: the check asks the chain about that at the moment it runs.
CREATE TABLE token_spenders (
  token    text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  spender  text NOT NULL CHECK (spender ~ '^0x[0-9a-f]{40}$'),
  -- How many permissions we saw. Only used to read the most common ones first.
  seen     bigint NOT NULL CHECK (seen > 0),
  PRIMARY KEY (token, spender)
);

CREATE TABLE permission_tokens (
  token  text PRIMARY KEY CHECK (token ~ '^0x[0-9a-f]{40}$'),
  seen   bigint NOT NULL CHECK (seen > 0)
);
CREATE INDEX permission_tokens_seen ON permission_tokens (seen DESC, token);

-- The one stretch of blocks that has been read. It grows at both ends.
CREATE TABLE permission_coverage (
  chain_id    bigint PRIMARY KEY,
  from_block  bigint NOT NULL CHECK (from_block >= 0),
  to_block    bigint NOT NULL,
  CHECK (to_block >= from_block)
);
