CREATE TABLE IF NOT EXISTS daily_equity (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  broker TEXT NOT NULL,
  account_id UUID NOT NULL REFERENCES broker_accounts(id) ON DELETE CASCADE,
  trading_day DATE NOT NULL,
  currency TEXT NOT NULL,
  opening_equity NUMERIC NOT NULL,
  first_sample_at TIMESTAMPTZ NOT NULL,
  latest_equity NUMERIC NOT NULL,
  sampled_at TIMESTAMPTZ NOT NULL,
  net_cash_flow NUMERIC,
  units_per_usd NUMERIC CHECK (units_per_usd > 0),
  PRIMARY KEY (user_id, broker, account_id, trading_day, currency),
  CHECK (first_sample_at <= sampled_at)
);
