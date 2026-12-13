CREATE TABLE IF NOT EXISTS technical_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  symbol TEXT NOT NULL,
  market TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  action TEXT NOT NULL,
  steps JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS technical_decisions_owner ON technical_decisions(user_id,created_at DESC);

CREATE TABLE IF NOT EXISTS decision_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('technical','signal','committee')),
  decision_id UUID NOT NULL,
  step TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  snapshot JSONB NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('agree','question','correct','exclude')),
  note TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 1500),
  review JSONB,
  UNIQUE (user_id,kind,decision_id,step,revision)
);
