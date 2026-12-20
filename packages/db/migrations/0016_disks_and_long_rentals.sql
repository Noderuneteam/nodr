-- Disks that stay when the machine is gone. Each one is a volume on Noderune's provider account,
-- paid a day ahead from the renter's credit.
CREATE TABLE compute_disks (
  id                    uuid PRIMARY KEY,
  account_id            uuid NOT NULL REFERENCES accounts(id),
  provider              text NOT NULL CHECK (provider IN ('mock', 'runpod')),
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  size_gb               integer NOT NULL CHECK (size_gb BETWEEN 10 AND 4096),
  -- A disk can only be used by machines in the same place.
  data_center           text NOT NULL CHECK (data_center ~ '^[A-Z0-9-]{2,16}$'),
  status                text NOT NULL DEFAULT 'creating'
                        CHECK (status IN ('creating', 'ready', 'deleting', 'deleted', 'failed')),
  end_reason            text CHECK (end_reason IN ('user', 'unpaid', 'create_failed')),
  price_per_day_micro   bigint NOT NULL CHECK (price_per_day_micro > 0),
  -- The first day, held at order time and charged once the disk exists.
  reservation_id        uuid NOT NULL UNIQUE REFERENCES reservations(id),
  provider_volume_id    text CHECK (provider_volume_id ~ '^[A-Za-z0-9]{6,40}$'),
  create_attempts       integer NOT NULL DEFAULT 0 CHECK (create_attempts >= 0),
  paid_until            timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  ended_at              timestamptz,
  CHECK (status <> 'ready' OR (provider_volume_id IS NOT NULL AND paid_until IS NOT NULL)),
  CHECK (status NOT IN ('deleting', 'deleted', 'failed') OR end_reason IS NOT NULL)
);
CREATE INDEX compute_disks_account_idx ON compute_disks (account_id, created_at DESC);
CREATE INDEX compute_disks_open_idx ON compute_disks (created_at) WHERE status IN ('creating', 'ready', 'deleting');

-- Free machines of this type where the disks are. A machine elsewhere cannot use one.
ALTER TABLE compute_offers ADD COLUMN disk_availability text NOT NULL DEFAULT 'none'
  CHECK (disk_availability IN ('high', 'medium', 'low', 'none', 'unknown'));

ALTER TABLE compute_jobs ADD COLUMN disk_id uuid REFERENCES compute_disks(id);
CREATE UNIQUE INDEX compute_jobs_disk_in_use ON compute_jobs (disk_id)
  WHERE status IN ('queued', 'launching', 'running', 'stopping');

-- Secret of the rental's own web address, for programs that open in the browser. Gone when it ends.
ALTER TABLE compute_jobs ADD COLUMN web_token text CHECK (web_token ~ '^[0-9a-f]{48}$');

-- Without a key nobody can log in, only open the program.
ALTER TABLE compute_jobs ADD COLUMN ssh_login boolean NOT NULL DEFAULT true;

-- Stop by itself once the GPU did nothing for this long. Null: only at the end of the rental.
ALTER TABLE compute_jobs ADD COLUMN idle_stop_minutes integer CHECK (idle_stop_minutes BETWEEN 10 AND 1440);
ALTER TABLE compute_jobs ADD COLUMN idle_since timestamptz;

-- Rentals by the hour may now last up to a week as well.
ALTER TABLE compute_jobs DROP CONSTRAINT compute_jobs_max_seconds_check;
ALTER TABLE compute_jobs ADD CONSTRAINT compute_jobs_max_seconds_check
  CHECK (max_seconds > 0 AND max_seconds % 60 = 0 AND max_seconds <= 604800);

ALTER TABLE compute_jobs DROP CONSTRAINT compute_jobs_stop_reason_check;
ALTER TABLE compute_jobs ADD CONSTRAINT compute_jobs_stop_reason_check CHECK (stop_reason IN (
  'user', 'deadline', 'provider_exited', 'provider_lost', 'launch_failed',
  'no_capacity', 'boot_timeout', 'disabled', 'capital', 'tampered', 'idle'));
