-- A key can be allowed to rent machines, so a program can do it without a browser. Off unless asked for.
ALTER TABLE api_keys ADD COLUMN can_rent boolean NOT NULL DEFAULT false;

-- The key that ordered a rental. Such a key sees and stops its own rentals only.
ALTER TABLE compute_jobs ADD COLUMN api_key_id uuid REFERENCES api_keys(id);
CREATE INDEX compute_jobs_key_idx ON compute_jobs (api_key_id, created_at) WHERE api_key_id IS NOT NULL;
