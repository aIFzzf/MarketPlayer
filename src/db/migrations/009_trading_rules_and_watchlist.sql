-- Safe to replay on existing installations.
CREATE TABLE IF NOT EXISTS watchlist (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol VARCHAR(32) NOT NULL,
  market VARCHAR(16) NOT NULL,
  alias VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, symbol, market)
);

CREATE TABLE IF NOT EXISTS trading_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,
  symbol VARCHAR(32) NOT NULL,
  market VARCHAR(16) NOT NULL,
  condition_type VARCHAR(40) NOT NULL,
  condition_params JSONB NOT NULL DEFAULT '{}'::jsonb,
  action_type VARCHAR(20) NOT NULL DEFAULT 'signal_only',
  direction VARCHAR(10) NOT NULL DEFAULT 'buy',
  position_pct DECIMAL(6,2) NOT NULL DEFAULT 10,
  stop_loss_pct DECIMAL(6,2),
  take_profit_pct DECIMAL(6,2),
  trailing_stop_pct DECIMAL(6,2),
  dry_run BOOLEAN NOT NULL DEFAULT true,
  enabled BOOLEAN NOT NULL DEFAULT true,
  last_triggered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trading_rules_user_id ON trading_rules(user_id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS max_daily_loss_pct DECIMAL(6,2);
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_stop_loss_pct DECIMAL(6,2);
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_take_profit_pct DECIMAL(6,2);
ALTER TABLE users ADD COLUMN IF NOT EXISTS max_open_positions INT;
