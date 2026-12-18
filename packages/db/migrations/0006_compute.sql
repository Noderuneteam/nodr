-- GPU rentals. Machines run on Noderune's provider account; renters pay from prepaid credit
-- through a reservation (held at order time, settled with the real charge at the end).

CREATE TABLE compute_offers (
  provider              text NOT NULL CHECK (provider IN ('mock', 'runpod')),
  offer_id              text NOT NULL CHECK (offer_id ~ '^[a-z0-9-]{1,32}$'),
  gpu_type_id           text NOT NULL CHECK (length(gpu_type_id) BETWEEN 1 AND 128),
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  memory_gb             integer NOT NULL CHECK (memory_gb >= 0),
  -- Provider GPU price plus container disk, per hour.
  cost_per_hour_micro   bigint NOT NULL CHECK (cost_per_hour_micro > 0),
  price_per_hour_micro  bigint NOT NULL CHECK (price_per_hour_micro >= cost_per_hour_micro),
  availability          text NOT NULL CHECK (availability IN ('high', 'medium', 'low', 'none', 'unknown')),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, offer_id)
);

CREATE TABLE compute_jobs (
  id                    uuid PRIMARY KEY,
  account_id            uuid NOT NULL REFERENCES accounts(id),
  provider              text NOT NULL CHECK (provider IN ('mock', 'runpod')),
  offer_id              text NOT NULL CHECK (offer_id ~ '^[a-z0-9-]{1,32}$'),
  gpu_type_id           text NOT NULL CHECK (length(gpu_type_id) BETWEEN 1 AND 128),
  image_id              text NOT NULL CHECK (image_id ~ '^[a-z0-9.-]{1,32}$'),
  disk_gb               integer NOT NULL CHECK (disk_gb BETWEEN 1 AND 1000),
  -- Needed only until the machine is created; cleared afterwards.
  ssh_public_key        text CHECK (length(ssh_public_key) <= 4096),
  cost_per_hour_micro   bigint NOT NULL CHECK (cost_per_hour_micro > 0),
  price_per_hour_micro  bigint NOT NULL CHECK (price_per_hour_micro >= cost_per_hour_micro),
  max_seconds           integer NOT NULL CHECK (max_seconds > 0 AND max_seconds <= 86400 AND max_seconds % 60 = 0),
  reservation_id        uuid NOT NULL UNIQUE REFERENCES reservations(id),
  status                text NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'launching', 'running', 'stopping', 'stopped', 'failed')),
  stop_reason           text CHECK (stop_reason IN (
                          'user', 'deadline', 'provider_exited', 'provider_lost', 'launch_failed',
                          'no_capacity', 'boot_timeout', 'disabled', 'capital')),
  provider_job_id       text CHECK (provider_job_id ~ '^[A-Za-z0-9]{6,40}$'),
  -- Provider-side automatic stop, fixed at the first launch attempt so a retried launch
  -- sends the same body (the provider's idempotency key requires it).
  provider_stop_at      timestamptz,
  launch_attempts       integer NOT NULL DEFAULT 0 CHECK (launch_attempts >= 0),
  launch_started_at     timestamptz,
  started_at            timestamptz,
  stop_requested_at     timestamptz,
  -- When Noderune decided to stop: billing ends here, not when the provider confirms.
  billing_end_at        timestamptz,
  ended_at              timestamptz,
  ssh_host              text CHECK (length(ssh_host) <= 255),
  ssh_port              integer CHECK (ssh_port BETWEEN 1 AND 65535),
  ssh_user              text CHECK (length(ssh_user) <= 64),
  billed_seconds        integer CHECK (billed_seconds >= 0),
  charged_micro         bigint CHECK (charged_micro >= 0),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('stopped', 'failed') OR (charged_micro IS NOT NULL AND ended_at IS NOT NULL)),
  CHECK (status <> 'running' OR started_at IS NOT NULL),
  CHECK (status <> 'stopping' OR billing_end_at IS NOT NULL)
);

-- One open rental per account.
CREATE UNIQUE INDEX compute_jobs_one_open ON compute_jobs (account_id)
  WHERE status IN ('queued', 'launching', 'running', 'stopping');
CREATE INDEX compute_jobs_open_idx ON compute_jobs (created_at)
  WHERE status IN ('queued', 'launching', 'running', 'stopping');
CREATE INDEX compute_jobs_account_idx ON compute_jobs (account_id, created_at DESC);
