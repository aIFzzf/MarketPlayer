import { spawnSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from 'pg';
import { getPool } from '../src/db/postgres';
import { migrationFiles, runMigrations } from '../src/db/migrations/runner';
import { validatePreMarket } from '../src/db/migrations/validate-pre-market';
import { validateOrderSafetySchema } from '../src/db/migrations/validate-order-safety';
import { validateControlPlaneSchema } from '../src/db/migrations/validate-control-plane';
import { validateIterationGoalsSchema } from '../src/db/migrations/validate-iteration-goals';

const { checkAgents, checkMigrations } = require('../scripts/check-manifests.cjs');

jest.mock('../src/db/postgres', () => ({ getPool: jest.fn() }));
jest.mock('../src/db/migrations/validate-pre-market', () => ({ validatePreMarket: jest.fn() }));
jest.mock('../src/db/migrations/validate-order-safety', () => ({ validateOrderSafetySchema: jest.fn() }));
jest.mock('../src/db/migrations/validate-control-plane', () => ({ validateControlPlaneSchema: jest.fn() }));
jest.mock('../src/db/migrations/validate-iteration-goals', () => ({ validateIterationGoalsSchema: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

const root = path.join(__dirname, '..');
const directory = path.join(root, 'src/db/migrations');
const files = fs.readdirSync(directory).filter(file => file.endsWith('.sql')).sort();
const scripts = files.map(file => fs.readFileSync(path.join(directory, file), 'utf8'));
const digest = (sql: string) => createHash('sha256').update(sql).digest('hex');

describe('migration runner', () => {
  const client = { query: jest.fn(), release: jest.fn() };
  const statements = () => client.query.mock.calls.map(([sql]) => sql as string);
  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(getPool).mockReturnValue({ connect: jest.fn(async () => client) } as unknown as ReturnType<typeof getPool>);
    client.query.mockResolvedValue({ rows: [] });
  });

  it('applies every migration in order and records checked versions only after validation', async () => {
    await runMigrations();
    expect(migrationFiles).toEqual(files);
    expect(statements().filter(sql => scripts.includes(sql))).toEqual(scripts);
    expect(client.release).toHaveBeenCalledTimes(files.length);
    for (const [i, validate] of [validatePreMarket, validateOrderSafetySchema, validateControlPlaneSchema, validateIterationGoalsSchema].entries()) {
      const file = files[i + 23];
      const statement = client.query.mock.calls.findIndex(([, params]) => params?.[1] === file);
      expect(client.query.mock.calls[statement]).toEqual([expect.stringContaining('INSERT INTO marketplayer_migrations'),
        [i + 24, file, digest(scripts[i + 23])]]);
      expect(validate).toHaveBeenCalledWith(client);
      expect(jest.mocked(validate).mock.invocationCallOrder[0]).toBeLessThan(client.query.mock.invocationCallOrder[statement]);
      expect(statements()[statement + 1]).toBe('COMMIT');
    }
  });

  it.each(['42P07', '42701'])('allows legacy SQLSTATE %s only before version 024', async code => {
    const duplicate = Object.assign(new Error('already exists'), { code });
    client.query.mockRejectedValueOnce(duplicate);
    await runMigrations();
    expect(client.release).toHaveBeenCalledTimes(files.length);
    for (const index of [23, 24]) {
      client.query.mockImplementation(async sql => {
        if (sql === scripts[index]) throw duplicate;
        return { rows: [] };
      });
      await expect(runMigrations()).rejects.toBe(duplicate);
      expect(statements().at(-1)).toBe('ROLLBACK');
    }
  });

  it('propagates invalid legacy SQL and releases the client', async () => {
    const failure = Object.assign(new Error('invalid SQL'), { code: '42601' });
    client.query.mockRejectedValueOnce(failure);
    await expect(runMigrations()).rejects.toBe(failure);
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it.each([24, 25, 26, 27])('revalidates version %i without repeating checked backfills and fails on drift', async version => {
    client.query.mockImplementation(async (sql, args) => {
      if (!sql.startsWith('SELECT filename, sha256')) return { rows: [] };
      const i = args[0] - 1;
      return { rows: [{ filename: files[i], sha256: digest(scripts[i]) }] };
    });
    const validator = version === 24
      ? validatePreMarket
      : version === 25
        ? validateOrderSafetySchema
        : version === 26
          ? validateControlPlaneSchema
          : validateIterationGoalsSchema;
    jest.mocked(validator).mockRejectedValueOnce(new Error('schema drift'));
    await expect(runMigrations()).rejects.toThrow('schema drift');
    expect(statements().filter(sql => scripts.includes(sql))).toEqual(scripts.slice(0, 23));
    expect(statements().at(-1)).toBe('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(version);
  });

  it('rejects a changed SQL digest for an already applied migration', async () => {
    client.query.mockImplementation(async sql => ({ rows: sql.startsWith('SELECT filename, sha256')
      ? [{ filename: files[23], sha256: 'changed' }] : [] }));
    await expect(runMigrations()).rejects.toThrow('differs from the applied version 24');
    expect(statements().at(-1)).toBe('ROLLBACK');
    expect(validatePreMarket).not.toHaveBeenCalled();
  });

  it('ships 024_pre_market_reports.sql on disk with idempotent pre-market tables', () => {
    const sql = fs.readFileSync(path.join(directory, '024_pre_market_reports.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS pre_market_settings');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS pre_market_reports');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_pre_market_reports_user_market_created');
    for (const col of ['enabled_markets', 'strategy_prompt', 'hk_prompt', 'us_prompt', 'report_date', 'ai_status', 'ai_model', 'summary_text', 'payload']) {
      expect(sql).toContain(col);
    }
  });
});

describe('Q01/Q04 artifact checks', () => {
  let fixture: string;
  beforeEach(() => { fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-manifests-')); });
  afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

  it('checks each tracked Agent script with Node without importing it, rejecting empty and broken lists', () => {
    const entries = ['agents/demo.cjs', 'agents/foo.js', 'agents/bar.mjs'];
    fs.mkdirSync(path.join(fixture, 'agents'));
    for (const file of entries) fs.writeFileSync(path.join(fixture, file), "throw Error('never run');");
    expect(checkAgents(fixture, [...entries, 'agents/README.md'])).toEqual(entries);
    expect(() => checkAgents(fixture, [])).toThrow('No tracked Agent scripts');
    fs.writeFileSync(path.join(fixture, entries[2]), '\nconst broken = ;');
    expect(() => checkAgents(fixture, entries)).toThrow(/bar\.mjs:2/);
  });

  it('detects missing, stale, duplicate and unregistered SQL across Git, manifests and dist', () => {
    const source = path.join(fixture, 'src/db/migrations'), dist = path.join(fixture, 'dist/db/migrations');
    const tracked = ['src/db/migrations/001_start.sql'];
    for (const dir of [source, dist]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '001_start.sql'), 'SELECT 1;');
    }
    const compiled = path.join(dist, 'runner.js');
    fs.writeFileSync(path.join(source, 'runner.ts'), "export const migrationFiles = ['001_start.sql'] as const;");
    fs.writeFileSync(compiled, "exports.migrationFiles = ['001_start.sql'];");
    expect(checkMigrations(fixture, tracked)).toEqual([digest('SELECT 1;') + '  001_start.sql']);
    expect(() => checkMigrations(fixture, [...tracked, 'src/db/migrations/001_duplicate.sql'])).toThrow('duplicate');
    fs.writeFileSync(compiled, "exports.migrationFiles = ['001_start.sql', '002_extra.sql'];");
    expect(() => checkMigrations(fixture, tracked)).toThrow('dist manifest mismatch');
    fs.writeFileSync(compiled, "exports.migrationFiles = ['001_start.sql'];");
    fs.writeFileSync(path.join(dist, '001_start.sql'), 'SELECT 2;');
    expect(() => checkMigrations(fixture, tracked)).toThrow('stale');
    fs.unlinkSync(path.join(dist, '001_start.sql'));
    expect(() => checkMigrations(fixture, tracked)).toThrow('dist SQL mismatch');
    fs.writeFileSync(path.join(source, '002_extra.sql'), 'SELECT 2;');
    expect(() => checkMigrations(fixture, tracked)).toThrow('source SQL mismatch');
  });
});

const postgresTest = process.env.MP_TEST_POSTGRES_URL ? it : it.skip;
postgresTest('Q04 runs the migrate command against an isolated schema, revalidates both versions and stops on drift', async () => {
  const schema = 'migrations_' + randomUUID().replace(/-/g, '');
  const url = new URL(process.env.MP_TEST_POSTGRES_URL!);
  url.searchParams.set('options', '-csearch_path=' + schema);
  const db = new Client({ connectionString: url.toString() });
  const run = (success: boolean) => {
    const command = spawnSync('npm', ['run', '--silent', 'migrate'], {
      cwd: root, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, DATABASE_URL: url.toString(), LOG_LEVEL: 'info', TS_NODE_TRANSPILE_ONLY: 'true' },
    });
    if (command.error) throw command.error;
    const log = command.stdout + command.stderr;
    if (command.status !== (success ? 0 : 1)) throw new Error('Unexpected migration command status: ' + log);
    expect(log).toContain('PostgreSQL connection closed');
    return log;
  };
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    expect((await db.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    const first = run(true);
    for (const file of files) expect(first).toContain('Migration ' + file + ' applied successfully');
    const records = async () => (await db.query('SELECT * FROM marketplayer_migrations ORDER BY version')).rows;
    const applied = await records();
    expect(applied).toEqual(files.slice(23).map((filename, i) => ({
      version: 24 + i, filename, sha256: digest(scripts[23 + i]), applied_at: expect.any(Date),
    })));
    const user = randomUUID();
    await db.query('INSERT INTO users (id) VALUES ($1)', [user]);
    await db.query("INSERT INTO pre_market_settings (user_id, enabled_markets) VALUES ($1, '{}')", [user]);
    const second = run(true);
    for (const file of files.slice(23)) expect(second).toContain('Migration ' + file + ' revalidated');
    expect(await records()).toEqual(applied);
    expect((await db.query('SELECT user_id, enabled_markets FROM pre_market_settings')).rows)
      .toEqual([{ user_id: user, enabled_markets: [] }]);
    expect((await db.query('SELECT count(*) FROM order_reservations')).rows[0].count).toBe('0');
    await db.query('ALTER TABLE pre_market_settings DROP COLUMN hk_prompt');
    expect(run(false)).toContain('pre_market_settings.hk_prompt');
    await db.query("ALTER TABLE pre_market_settings ADD COLUMN hk_prompt text NOT NULL DEFAULT ''");
    await db.query('ALTER TABLE orders DROP COLUMN poll_failures');
    expect(run(false)).toContain('orders.poll_failures');
    expect(await records()).toEqual(applied);
  } finally {
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}, 130000);
