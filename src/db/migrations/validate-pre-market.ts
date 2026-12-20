import type { PoolClient } from 'pg';

const expected: Record<string, Record<string, string>> = {
  pre_market_settings: {
    user_id: 'uuid', enabled_markets: 'text[]', strategy_prompt: 'text', hk_prompt: 'text',
    us_prompt: 'text', updated_at: 'timestamp with time zone',
  },
  pre_market_reports: {
    id: 'uuid', user_id: 'uuid', market: 'text', report_date: 'text', title: 'text',
    strategy_prompt: 'text', ai_status: 'text', ai_model: 'text?', summary_text: 'text',
    payload: 'jsonb', created_at: 'timestamp with time zone', source: 'text', request_key: 'text?',
  },
  pre_market_deliveries: {
    report_id: 'uuid', channel: 'text', status: 'text', error: 'text?', message_id: 'text?',
    channel_id: 'text?', updated_at: 'timestamp with time zone',
  },
};

const defaults: Record<string, string[]> = {
  enabled_markets: ["ARRAY['hk'::text, 'us'::text]", "'{hk,us}'::text[]"],
  strategy_prompt: ["''::text"], hk_prompt: ["''::text"], us_prompt: ["''::text"],
  id: ['gen_random_uuid()', 'uuid_generate_v4()'],
  created_at: ['now()', 'CURRENT_TIMESTAMP', 'transaction_timestamp()', 'clock_timestamp()'],
  updated_at: ['now()', 'CURRENT_TIMESTAMP', 'transaction_timestamp()', 'clock_timestamp()'],
  ai_status: ["'skipped'::text"], source: ["'legacy'::text"], status: ["'pending'::text"],
};

/** CREATE IF NOT EXISTS cannot tell whether a local pre-024 table is compatible. */
export async function validatePreMarket(client: PoolClient): Promise<void> {
  const tables = Object.keys(expected);
  const { rows } = await client.query<{ relation: string; name: string; type: string; expression: string | null }>(
    `SELECT attrelid::regclass::text AS relation, attname AS name,
            format_type(atttypid, atttypmod) || CASE WHEN attnotnull THEN '' ELSE '?' END AS type,
            pg_get_expr(adbin, adrelid) AS expression
       FROM pg_attribute
       LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum
      WHERE attrelid = ANY($1::regclass[]) AND attnum > 0 AND NOT attisdropped`, [tables]);
  const errors: string[] = [];
  for (const [table, columns] of Object.entries(expected)) {
    for (const [name, type] of Object.entries(columns)) {
      const column = rows.find(row => row.relation === table && row.name === name);
      if (column?.type !== type) errors.push(`${table}.${name} expected ${type}, found ${column?.type ?? 'missing'}`);
      if (column && defaults[name] && !defaults[name].includes(column.expression ?? '')) {
        errors.push(`${table}.${name} expected default ${defaults[name][0]}, found ${column.expression ?? 'missing'}`);
      }
    }
  }

  const { rows: constraints } = await client.query<{ relation: string; definition: string }>(
    `SELECT conrelid::regclass::text AS relation, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint WHERE conrelid = ANY($1::regclass[]) AND convalidated`, [tables]);
  const requireConstraint = (table: string, definition: string): void => {
    if (!constraints.some(c => c.relation === table && c.definition === definition)) {
      errors.push(`${table} missing ${definition}`);
    }
  };
  requireConstraint('pre_market_settings', 'PRIMARY KEY (user_id)');
  requireConstraint('pre_market_reports', 'PRIMARY KEY (id)');
  requireConstraint('pre_market_deliveries', 'PRIMARY KEY (report_id, channel)');
  requireConstraint('pre_market_deliveries', 'FOREIGN KEY (report_id) REFERENCES pre_market_reports(id) ON DELETE CASCADE');
  for (const table of ['pre_market_settings', 'pre_market_reports']) {
    requireConstraint(table, 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE');
  }
  requireConstraint('pre_market_reports', "CHECK ((market = ANY (ARRAY['hk'::text, 'us'::text])))");
  requireConstraint('pre_market_reports', "CHECK ((source = ANY (ARRAY['legacy'::text, 'manual'::text, 'scheduled'::text])))");
  requireConstraint('pre_market_deliveries',
    "CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'unknown'::text, 'skipped'::text])))");

  const { rows: indexes } = await client.query<{ definition: string; is_unique: boolean }>(
    `SELECT pg_get_indexdef(indexrelid) AS definition, indisunique AS is_unique
       FROM pg_index WHERE indrelid = 'pre_market_reports'::regclass
         AND indisvalid AND indisready AND indimmediate AND indpred IS NULL`);
  if (!indexes.some(idx => idx.is_unique && idx.definition.endsWith('(user_id, request_key)'))) {
    errors.push('pre_market_reports missing unique request index');
  }
  if (!indexes.some(idx => idx.definition.endsWith('(user_id, market, created_at DESC)'))) {
    errors.push('pre_market_reports missing history index');
  }
  if (errors.length) throw new Error(`Incompatible pre-market schema: ${errors.join(', ')}`);
}
