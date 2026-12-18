-- A rental ends with reason 'tampered' when the renter locks the machine or changes its disk or
-- image from inside it (the provider's pod-scoped key allows that).
ALTER TABLE compute_jobs DROP CONSTRAINT compute_jobs_stop_reason_check;
ALTER TABLE compute_jobs ADD CONSTRAINT compute_jobs_stop_reason_check CHECK (stop_reason IN (
  'user', 'deadline', 'provider_exited', 'provider_lost', 'launch_failed',
  'no_capacity', 'boot_timeout', 'disabled', 'capital', 'tampered'));
