-- 024_pre_market_reports.sql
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

CREATE INDEX IF NOT EXISTS idx_pre_market_reports_user_market_created
  ON pre_market_reports (user_id, market, created_at DESC);
