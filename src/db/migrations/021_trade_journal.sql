CREATE TABLE IF NOT EXISTS trade_journal (
  order_id UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 2000),
  fee NUMERIC(20,8) CHECK (fee >= 0),
  fee_currency VARCHAR(8),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((fee IS NULL) = (fee_currency IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_orders_owner_created ON orders (user_id, created_at DESC);
