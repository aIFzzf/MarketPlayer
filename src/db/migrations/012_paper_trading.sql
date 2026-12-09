-- Paper state and its ledger are isolated from live orders and broker protections.
-- A single locked row makes cash, positions and ledger updates atomic per user.
CREATE TABLE IF NOT EXISTS paper_accounts (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state JSONB NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
