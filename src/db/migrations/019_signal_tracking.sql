ALTER TABLE signals ADD COLUMN IF NOT EXISTS research JSONB;
ALTER TABLE signals ADD COLUMN IF NOT EXISTS evaluate_after TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_signal_evaluation_due ON signals(evaluate_after)
  WHERE evaluate_after IS NOT NULL;
CREATE TABLE IF NOT EXISTS signal_outcomes (
  signal_id UUID NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  horizon TEXT NOT NULL CHECK (horizon IN ('15m','1h','1d','3d','5d')),
  observed_at TIMESTAMPTZ NOT NULL,
  observed_price NUMERIC NOT NULL CHECK (observed_price > 0),
  signed_return_pct NUMERIC NOT NULL,
  PRIMARY KEY (signal_id, horizon)
);
