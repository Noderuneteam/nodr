-- One running copy of a worker at a time, even if a second one is started by mistake.
CREATE TABLE worker_leases (
  name    text PRIMARY KEY,
  holder  text NOT NULL,
  until   timestamptz NOT NULL
);
