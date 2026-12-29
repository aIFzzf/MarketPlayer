-- A pre-market report and its pending channels are recorded before any delivery.
-- Per-user pre-market analysis preferences (natural-language strategy prompts) and report history
CREATE TABLE IF NOT EXISTS pre_market_settings (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled_markets TEXT[] NOT NULL DEFAULT ARRAY['hk', 'us']::TEXT[],
  strategy_prompt TEXT NOT NULL DEFAULT '',
  hk_prompt TEXT NOT NULL DEFAULT '',
  us_prompt TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pre_market_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  market TEXT NOT NULL CHECK (market IN ('hk', 'us')),
  report_date TEXT NOT NULL,
  title TEXT NOT NULL,
  strategy_prompt TEXT NOT NULL DEFAULT '',
  ai_status TEXT NOT NULL DEFAULT 'skipped',
  ai_model TEXT,
  summary_text TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Older local installations already have reports but no reliable delivery key.
-- Keep those rows queryable and ineligible for redelivery.
ALTER TABLE pre_market_reports
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'legacy'
    CHECK (source IN ('legacy', 'manual', 'scheduled')),
  ADD COLUMN IF NOT EXISTS request_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pre_market_reports_request
  ON pre_market_reports (user_id, request_key);
CREATE INDEX IF NOT EXISTS idx_pre_market_reports_user_market_created
  ON pre_market_reports (user_id, market, created_at DESC);

CREATE TABLE IF NOT EXISTS pre_market_deliveries (
  report_id UUID NOT NULL REFERENCES pre_market_reports(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'skipped')),
  error TEXT,
  message_id TEXT,
  channel_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (report_id, channel)
);
