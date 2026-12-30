import type { PoolClient } from 'pg';

const REQUIRED_TABLES: Record<string, string[]> = {
  automation_task_states: ['task_id', 'desired_state', 'lifecycle_stage', 'critical', 'consecutive_failures', 'circuit_open', 'updated_at'],
  automation_runs: ['run_id', 'task_id', 'scheduler_type', 'trigger_source', 'status', 'started_at', 'token_cost_usd'],
  iteration_focus: ['id', 'week_of', 'mode', 'focuses', 'non_goals', 'is_active', 'created_at'],
  requirement_jobs: ['id', 'title', 'description', 'source', 'requester', 'status', 'github_issue_number', 'github_pr_number', 'created_at'],
  remote_commands: ['idempotency_key', 'action_id', 'action_type', 'actor', 'channel', 'expires_at', 'status'],
  governance_audit_log: ['decision_id', 'event_type', 'actor', 'channel', 'target_type', 'target_id', 'decision', 'created_at'],
};

export async function validateControlPlaneSchema(client: PoolClient): Promise<void> {
  const tables = Object.keys(REQUIRED_TABLES);
  const { rows } = await client.query<{ relation: string; name: string }>(`
    SELECT a.attrelid::regclass::text AS relation, a.attname AS name
    FROM pg_attribute a
    WHERE a.attrelid = ANY($1::regclass[]) AND a.attnum > 0 AND NOT a.attisdropped`, [tables]);

  const errors: string[] = [];
  for (const [table, cols] of Object.entries(REQUIRED_TABLES)) {
    for (const col of cols) {
      if (!rows.some(r => r.relation === table && r.name === col)) {
        errors.push(`${table}.${col} missing`);
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`Incompatible control-plane schema: ${errors.join(', ')}`);
  }
}
