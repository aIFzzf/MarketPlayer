ALTER TABLE signal_outcomes
  ADD COLUMN IF NOT EXISTS benchmark_return_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS favorable_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS adverse_pct NUMERIC;
