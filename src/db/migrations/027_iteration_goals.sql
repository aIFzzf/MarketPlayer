-- 027_iteration_goals.sql
-- 目标驱动定时巡检持续推进引擎（gov-goal-autopilot）持久化账本
-- 严格幂等可重入（IF NOT EXISTS）

CREATE TABLE IF NOT EXISTS iteration_goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  target_criteria TEXT NOT NULL,
  source TEXT NOT NULL,
  requester TEXT NOT NULL,
  feishu_chat_id TEXT,
  subsystem TEXT NOT NULL DEFAULT 'general',
  allowed_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active',
  interval_minutes INTEGER NOT NULL DEFAULT 120,
  max_rounds INTEGER NOT NULL DEFAULT 6,
  current_round INTEGER NOT NULL DEFAULT 0,
  budget_usd DOUBLE PRECISION NOT NULL DEFAULT 8.0,
  spent_usd DOUBLE PRECISION NOT NULL DEFAULT 0.0,
  max_consecutive_no_progress INTEGER NOT NULL DEFAULT 3,
  consecutive_no_progress INTEGER NOT NULL DEFAULT 0,
  best_requirement_id TEXT,
  best_commit_sha TEXT,
  best_branch_name TEXT,
  best_metric_summary TEXT,
  last_requirement_id TEXT,
  last_outcome_summary TEXT,
  next_step_plan TEXT,
  steering_note TEXT,
  round_history_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  next_run_at TIMESTAMPTZ,
  last_run_at TIMESTAMPTZ,
  paused_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_iteration_goals_status_next_run
  ON iteration_goals (status, next_run_at ASC);
