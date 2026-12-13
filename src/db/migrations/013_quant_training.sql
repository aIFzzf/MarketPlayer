-- Continuous quant walk-forward training history and anomaly findings.
CREATE TABLE IF NOT EXISTS quant_training_runs (
  run_id TEXT PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL,
  rounds INTEGER NOT NULL CHECK (rounds > 0),
  summary JSONB NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
  best_strategy_by_market JSONB NOT NULL CHECK (jsonb_typeof(best_strategy_by_market) = 'object'),
  findings JSONB NOT NULL CHECK (jsonb_typeof(findings) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quant_training_runs_finished_at
  ON quant_training_runs (finished_at DESC);
