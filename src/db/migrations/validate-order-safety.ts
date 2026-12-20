import type { PoolClient } from 'pg';

const columns: Record<string, Record<string, string>> = {
  broker_accounts: { binding_id: 'uuid' },
  orders: {
    intent_id: 'uuid?', protection_id: 'uuid?', send_state: 'text?', execution_mode: 'bpchar?',
    local_reference: 'text?', account_binding: 'text?', review_required: 'bool', version: 'int4', notification_state: 'text?', notification_channels: 'jsonb?',
    last_polled_at: 'timestamptz?', next_poll_at: 'timestamptz?', poll_lease_until: 'timestamptz?',
    poll_lease_token: 'uuid?', poll_failures: 'int4', poll_error: 'text?',
  },
  order_reservations: {
    intent_id: 'uuid', delivery_id: 'uuid', user_id: 'uuid', broker: 'varchar', currency: 'varchar',
    market: 'varchar', symbol: 'varchar', direction: 'varchar', reserved_cash: 'numeric', reserved_units: 'numeric',
    initial_cash: 'numeric?', initial_units: 'numeric?',
    created_at: 'timestamptz', released_at: 'timestamptz?', release_reason: 'text?',
  },
  order_review_issues: {
    order_id: 'uuid', reason: 'text', previous_status: 'text', previous_reference: 'text?',
    recorded_at: 'timestamptz', resolved_at: 'timestamptz?',
  },
  order_reconciliation_log: {
    order_id: 'uuid', version: 'int4', actor_id: 'uuid', evidence_ref: 'text', resolution: 'text',
    filled_quantity: 'numeric', recorded_at: 'timestamptz',
  },
};

// IF NOT EXISTS can accept a pre-existing relation with a different key or
// predicate. Verify the actual constraints even on a previously migrated DB.
export async function validateOrderSafetySchema(client: PoolClient): Promise<void> {
  const tables = Object.keys(columns);
  const { rows } = await client.query<{ relation: string; name: string; type: string; has_default: boolean }>(`
    SELECT a.attrelid::regclass::text AS relation, a.attname AS name,
      t.typname || CASE WHEN a.attnotnull THEN '' ELSE '?' END AS type, a.atthasdef AS has_default
    FROM pg_attribute a JOIN pg_type t ON a.atttypid=t.oid
    WHERE a.attrelid=ANY($1::regclass[]) AND a.attnum>0 AND NOT a.attisdropped`, [tables]);
  const errors: string[] = [];
  for (const [table, fields] of Object.entries(columns)) {
    for (const [name, type] of Object.entries(fields)) {
      const actual = rows.find(row => row.relation === table && row.name === name);
      if (actual?.type !== type) errors.push(`${table}.${name} expected ${type}${actual ? ', got ' + actual.type : ' missing'}`);
      if ((['binding_id','review_required','poll_failures','created_at','recorded_at'].includes(name) ||
        (table === 'orders' && name === 'version')) && !actual?.has_default) errors.push(`${table}.${name} needs a default`);
    }
  }
  const keys = await client.query<{ relation: string; definition: string }>(`
    SELECT conrelid::regclass::text AS relation, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conrelid=ANY($1::regclass[]) AND convalidated`, [tables]);
  for (const [table, definition] of [
    ['order_reservations', 'PRIMARY KEY (intent_id)'],
    ['order_review_issues', 'PRIMARY KEY (order_id, reason)'],
    ['order_reconciliation_log', 'PRIMARY KEY (order_id, version)'],
    ['orders', 'FOREIGN KEY (protection_id) REFERENCES position_protections(id)'],
  ]) {
    if (!keys.rows.some(k => k.relation === table && k.definition === definition)) errors.push(`${table} missing ${definition}`);
  }
  const indexes = await client.query<{ name: string; unique_key: boolean; column_name: string; predicate: string }>(`
    SELECT c.relname AS name, i.indisunique AS unique_key, pg_get_indexdef(i.indexrelid, 1, true) AS column_name,
      pg_get_expr(i.indpred,i.indrelid) AS predicate
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE i.indrelid='orders'::regclass AND i.indisvalid AND i.indisready AND i.indnkeyatts=1`);
  const required = [
    ['orders_intent_once', 'intent_id', 'intent_id IS NOT NULL'],
    ['orders_single_entry', 'delivery_id', "order_role = 'entry' AND intent_id IS NOT NULL"],
    ['orders_active_exit', 'protection_id', "order_role = 'exit' AND status = ANY ARRAY['pending', 'submitted', 'partial_filled', 'reconciliation']"],
  ];
  const normalize = (s: string) => s.replace(/::(?:text|character varying)(?:\[\])?/g, '').replace(/[\s()]/g, '');
  for (const [name, column, predicate] of required) {
    if (!indexes.rows.some(row => row.name === name && row.unique_key && row.column_name === column &&
        normalize(row.predicate ?? '') === normalize(predicate))) errors.push(`missing or incompatible unique index ${name}`);
  }
  if (errors.length) throw new Error(`Incompatible order schema: ${errors.join(', ')}`);
}
