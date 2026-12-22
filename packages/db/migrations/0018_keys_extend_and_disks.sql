-- A key may lengthen its own rentals. A rental counts for the day it was made on, so what a key adds on
-- a later day is written down here and counts for that day.
ALTER TABLE compute_jobs ADD COLUMN key_extra_day timestamptz;
ALTER TABLE compute_jobs ADD COLUMN key_extra_micro bigint NOT NULL DEFAULT 0 CHECK (key_extra_micro >= 0);

-- A key can be allowed to use its owner's kept disks, which means their files. Off unless asked for.
ALTER TABLE api_keys ADD COLUMN can_use_disks boolean NOT NULL DEFAULT false;
