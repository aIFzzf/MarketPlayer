ALTER TABLE signal_deliveries ADD COLUMN IF NOT EXISTS queued_intent JSONB;
