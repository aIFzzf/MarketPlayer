CREATE TABLE IF NOT EXISTS research_committee (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  report JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  outcome JSONB
);
CREATE INDEX IF NOT EXISTS idx_committee_owner_time ON research_committee (user_id, created_at DESC);
