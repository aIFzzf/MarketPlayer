-- Unified Control Plane, Direction Lock (Iteration Focus), Requirement Loop & Mobile Idempotency Ledger
-- Strictly additive migration: zero modifications to live trading, risk, or broker tables.

CREATE TABLE IF NOT EXISTS automation_task_states (
  task_id TEXT PRIMARY KEY,
  desired_state TEXT NOT NULL DEFAULT 'active' CHECK (desired_state IN ('active', 'paused', 'retired')),
  lifecycle_stage TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_stage IN ('proposed', 'pilot', 'active', 'review', 'paused', 'retired')),
  critical BOOLEAN NOT NULL DEFAULT FALSE,
  paused_reason TEXT,
  paused_by TEXT,
  paused_at TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  circuit_open BOOLEAN NOT NULL DEFAULT FALSE,
  circuit_opened_at TIMESTAMPTZ,
  last_run_id TEXT,
  last_run_at TIMESTAMPTZ,
  last_status TEXT,
  last_error TEXT,
  last_summary TEXT,
  zero_output_streak INTEGER NOT NULL DEFAULT 0 CHECK (zero_output_streak >= 0),
  pilot_started_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS automation_runs (
  run_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  scheduler_type TEXT NOT NULL,
  trigger_source TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'skipped', 'failed', 'timeout', 'blocked')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER,
  token_input INTEGER NOT NULL DEFAULT 0,
  token_cached_input INTEGER NOT NULL DEFAULT 0,
  token_output INTEGER NOT NULL DEFAULT 0,
  token_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  files_changed INTEGER NOT NULL DEFAULT 0,
  output_count INTEGER NOT NULL DEFAULT 0,
  is_zero_output BOOLEAN NOT NULL DEFAULT FALSE,
  change_card_id TEXT,
  focus_id TEXT,
  requirement_id TEXT,
  summary TEXT,
  error_class TEXT,
  error_message TEXT,
  artifact_uri TEXT,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_task_started ON automation_runs (task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_started ON automation_runs (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_requirement ON automation_runs (requirement_id) WHERE requirement_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS iteration_focus (
  id BIGSERIAL PRIMARY KEY,
  week_of TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'build' CHECK (mode IN ('build', 'stabilize', 'freeze')),
  focuses JSONB NOT NULL DEFAULT '[]'::jsonb,
  non_goals JSONB NOT NULL DEFAULT '[]'::jsonb,
  weekly_budget_usd NUMERIC(10, 2) NOT NULL DEFAULT 25.00,
  daily_batch_limit INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  updated_by TEXT NOT NULL,
  source_channel TEXT NOT NULL DEFAULT 'cli',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_iteration_focus_active ON iteration_focus (is_active, created_at DESC);

CREATE TABLE IF NOT EXISTS requirement_jobs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('feishu', 'web', 'github_issue', 'cli')),
  requester TEXT NOT NULL,
  feishu_chat_id TEXT,
  feishu_message_id TEXT,
  github_issue_number INTEGER,
  github_issue_url TEXT,
  github_pr_number INTEGER,
  github_pr_url TEXT,
  focus_id TEXT,
  subsystem TEXT NOT NULL DEFAULT 'general',
  estimated_tier INTEGER NOT NULL DEFAULT 1 CHECK (estimated_tier BETWEEN 0 AND 3),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'preflight_blocked', 'running', 'verifying',
    'awaiting_approval', 'approved', 'merging', 'merged',
    'rejected', 'failed', 'rolled_back'
  )),
  branch_name TEXT,
  dual_loop_run_id TEXT,
  change_card_ref TEXT,
  commit_sha TEXT,
  rollback_sha TEXT,
  allowed_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  acceptance_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  result_summary TEXT,
  error_message TEXT,
  verification_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_requirement_jobs_status_created ON requirement_jobs (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_requirement_jobs_github_issue
  ON requirement_jobs (github_issue_number) WHERE github_issue_number IS NOT NULL;

CREATE TABLE IF NOT EXISTS remote_commands (
  idempotency_key TEXT PRIMARY KEY,
  action_id TEXT NOT NULL,
  action_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  channel TEXT NOT NULL,
  target_id TEXT,
  target_hash TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN (
    'processing', 'succeeded', 'failed', 'expired_while_offline', 'rejected'
  )),
  result_json JSONB,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_remote_commands_created ON remote_commands (created_at DESC);

CREATE TABLE IF NOT EXISTS governance_audit_log (
  decision_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  channel TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  note TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_governance_audit_target ON governance_audit_log (target_type, target_id, created_at DESC);
