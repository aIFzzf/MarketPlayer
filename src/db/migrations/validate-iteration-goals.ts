import { PoolClient } from 'pg';

const REQUIRED_COLUMNS = [
  'id',
  'title',
  'description',
  'target_criteria',
  'status',
  'interval_minutes',
  'max_rounds',
  'current_round',
  'budget_usd',
  'spent_usd',
  'best_commit_sha',
  'round_history_json',
  'next_run_at',
];

export async function validateIterationGoalsSchema(client: PoolClient): Promise<void> {
  const result = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'iteration_goals'`,
  );
  const existing = new Set(result.rows.map(r => r.column_name));
  const missing = REQUIRED_COLUMNS.filter(c => !existing.has(c));
  if (missing.length > 0) {
    throw new Error(`Migration 027 validation failed: iteration_goals missing columns [${missing.join(', ')}]`);
  }
}
