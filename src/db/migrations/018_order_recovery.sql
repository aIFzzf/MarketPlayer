-- The confirmed delivery is itself the transactional outbox record.
ALTER TABLE signal_deliveries ADD COLUMN IF NOT EXISTS next_dispatch_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_pending_dispatch ON signal_deliveries (next_dispatch_at, confirmed_at)
  WHERE status = 'confirmed' AND queued_intent IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pending_entry_recovery ON orders (updated_at)
  WHERE order_role = 'entry' AND status = 'pending';
