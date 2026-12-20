-- Agent seats: one machine for a week at a fixed price. The price covers the whole week and is
-- below cost on purpose, so the hourly rules do not apply to these rows.

ALTER TABLE compute_jobs ADD COLUMN seat_price_micro bigint CHECK (seat_price_micro > 0);

ALTER TABLE compute_jobs DROP CONSTRAINT compute_jobs_check;
ALTER TABLE compute_jobs ADD CONSTRAINT compute_jobs_price_covers_cost
  CHECK (seat_price_micro IS NOT NULL OR price_per_hour_micro >= cost_per_hour_micro);

ALTER TABLE compute_jobs DROP CONSTRAINT compute_jobs_max_seconds_check;
ALTER TABLE compute_jobs ADD CONSTRAINT compute_jobs_max_seconds_check CHECK (
  max_seconds > 0 AND max_seconds % 60 = 0
  AND max_seconds <= CASE WHEN seat_price_micro IS NULL THEN 86400 ELSE 604800 END);

-- One open rental per account, and one open seat beside it.
DROP INDEX compute_jobs_one_open;
CREATE UNIQUE INDEX compute_jobs_one_open ON compute_jobs (account_id, (seat_price_micro IS NOT NULL))
  WHERE status IN ('queued', 'launching', 'running', 'stopping');
