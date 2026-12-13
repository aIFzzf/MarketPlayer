-- Additive and safe to reapply to databases containing existing signals/orders.
ALTER TABLE signals
  ADD COLUMN IF NOT EXISTS stop_loss_pct DECIMAL(8,4),
  ADD COLUMN IF NOT EXISTS take_profit_pct DECIMAL(8,4),
  ADD COLUMN IF NOT EXISTS trailing_stop_pct DECIMAL(8,4);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS order_role VARCHAR(20) NOT NULL DEFAULT 'entry'
    CHECK (order_role IN ('entry', 'stop_loss', 'take_profit', 'exit')),
  ADD COLUMN IF NOT EXISTS parent_order_id UUID REFERENCES orders(id),
  ADD COLUMN IF NOT EXISTS oco_group_id UUID,
  ADD COLUMN IF NOT EXISTS order_type VARCHAR(20) NOT NULL DEFAULT 'MO',
  ADD COLUMN IF NOT EXISTS time_in_force VARCHAR(20) NOT NULL DEFAULT 'Day',
  ADD COLUMN IF NOT EXISTS trigger_price DECIMAL(18,6),
  ADD COLUMN IF NOT EXISTS limit_price DECIMAL(18,6),
  ADD COLUMN IF NOT EXISTS filled_quantity DECIMAL(18,6) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deep_link TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_parent ON orders(parent_order_id);
CREATE INDEX IF NOT EXISTS idx_orders_oco_group ON orders(oco_group_id);

CREATE TABLE IF NOT EXISTS position_protections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  entry_order_id UUID NOT NULL UNIQUE REFERENCES orders(id),
  symbol VARCHAR(20) NOT NULL,
  market VARCHAR(10) NOT NULL,
  direction VARCHAR(10) NOT NULL CHECK (direction IN ('long', 'short')),
  quantity DECIMAL(18,6) NOT NULL,
  entry_price DECIMAL(18,6),
  stop_loss_price DECIMAL(18,6),
  take_profit_price DECIMAL(18,6),
  trailing_stop_pct DECIMAL(8,4),
  high_water_mark DECIMAL(18,6),
  stop_loss_order_id UUID REFERENCES orders(id),
  take_profit_order_id UUID REFERENCES orders(id),
  oco_group_id UUID NOT NULL DEFAULT gen_random_uuid(),
  status VARCHAR(20) NOT NULL DEFAULT 'pending_entry'
    CHECK (status IN ('pending_entry', 'active', 'triggered', 'cancelled', 'completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_position_protections_user_status
  ON position_protections(user_id, status);
CREATE INDEX IF NOT EXISTS idx_position_protections_oco_group
  ON position_protections(oco_group_id);
