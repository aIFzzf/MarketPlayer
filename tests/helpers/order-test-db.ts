import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import { Client } from 'pg';
import { config } from '../../src/config';
import { closePostgres, getPool, initPostgres, queryOne } from '../../src/db/postgres';

export const orderMigrations = [
  '001_initial_schema', '002_signals_orders', '003_orders_logs', '005_add_feishu_support',
  '007_orders_sl_tp_and_oco', '008_omnichannel_notifications', '016_order_intent', '018_order_recovery',
  '025_order_safety',
];

export async function applyOrderMigration(name: string): Promise<void> {
  const sql = readFileSync(path.join(__dirname, '../../src/db/migrations', name + '.sql'), 'utf8');
  // gen_random_uuid is built in on the test server. Never install an extension in a disposable schema.
  await getPool().query(sql.replace('CREATE EXTENSION IF NOT EXISTS "pgcrypto";', ''));
}

/** Real PostgreSQL only when an explicit test URL is supplied. Each suite has its own search_path. */
export function describeOrderDb(name: string, suite: () => void, migrations = orderMigrations): void {
  const testUrl = process.env.MP_TEST_POSTGRES_URL;
  const pgSuite = testUrl ? describe : describe.skip;
  pgSuite(name, () => {
    const schema = 'order_test_' + randomUUID().replace(/-/g, '');
    const oldUrl = config.DATABASE_URL;
    let admin: Client;

    beforeAll(async () => {
      admin = new Client({ connectionString: testUrl });
      await admin.connect();
      await admin.query('CREATE SCHEMA ' + schema);
      const scoped = new URL(testUrl!);
      scoped.searchParams.set('options', '-csearch_path=' + schema);
      config.DATABASE_URL = scoped.toString();
      await initPostgres();
      expect((await queryOne<{ schema: string }>('SELECT current_schema() AS schema'))?.schema).toBe(schema);
      for (const migration of migrations) await applyOrderMigration(migration);
    });

    afterAll(async () => {
      await closePostgres();
      config.DATABASE_URL = oldUrl;
      if (admin) {
        try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
        finally { await admin.end(); }
      }
    });

    suite();
  });
}
