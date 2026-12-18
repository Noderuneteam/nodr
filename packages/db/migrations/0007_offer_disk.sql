-- The disk size an offer was priced with. A rental launches exactly that disk, so a config
-- change between pricing and launch can never sell one disk size and run another.
-- Existing rows predate this column and are dropped: the worker writes fresh offers within minutes.
DELETE FROM compute_offers;
ALTER TABLE compute_offers ADD COLUMN disk_gb integer NOT NULL CHECK (disk_gb BETWEEN 10 AND 500);
