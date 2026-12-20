import { Pool, PoolClient } from 'pg';
import { TradeError } from '../services/trading/errors';
import { config } from '../config';
import { logger } from '../utils/logger';

let pool: Pool | null = null;

// A broker request can outlive multiple short database transactions. Separate
// pools keep a user -> protection lock sequence from starving its own writes.
const lockPools = new Map<string, Pool>();

export async function withSessionLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  if (!pool) throw new Error('PostgreSQL pool not initialized');
  const group = key.startsWith('protection:') ? 'protection' : 'trading';
  let locks = lockPools.get(group);
  if (!locks) {
    locks = new Pool({ connectionString: config.DATABASE_URL, max: 4, idleTimeoutMillis: 10000, connectionTimeoutMillis: 2000 });
    locks.on('error', () => logger.warn('An idle advisory lock connection was closed'));
    lockPools.set(group, locks);
  }
  const client = await locks.connect();
  let locked = false;
  let discard = true;
  const onError = () => { discard = true; };
  client.on('error', onError);
  try {
    const result = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
    locked = result.rows[0].locked === true;
    discard = locked;
    if (!locked) throw new TradeError(409, 'Another order is being processed');
    return await run();
  } finally {
    if (locked) {
      try {
        const unlocked = await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released', [key]);
        discard = unlocked.rows[0].released !== true;
      } catch { logger.warn('Discarding an advisory lock connection'); }
    }
    client.off('error', onError);
    client.release(discard);
  }
}

export async function initPostgres(): Promise<void> {
  try {
    pool = new Pool({
      connectionString: config.DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 2000,
    });

    // 测试连接
    const client = await pool.connect();
    await client.query('SELECT NOW()');
    client.release();

    logger.info('PostgreSQL connected successfully');
  } catch (error) {
    logger.error('Failed to connect to PostgreSQL:', error);
    throw error;
  }
}

export function getPool(): Pool {
  if (!pool) {
    throw new Error('PostgreSQL pool not initialized. Call initPostgres() first.');
  }
  return pool;
}

export async function query<T = any>(
  text: string,
  params?: any[],
  connection?: PoolClient,
): Promise<T[]> {
  const client = connection ?? await getPool().connect();
  try {
    const result = await client.query(text, params);
    return result.rows.map((row) => toCamelCaseKeys(row)) as T[];
  } finally {
    if (!connection) client.release();
  }
}

export async function queryOne<T = any>(
  text: string,
  params?: any[],
  connection?: PoolClient,
): Promise<T | null> {
  const rows = await query<T>(text, params, connection);
  return rows.length > 0 ? rows[0] : null;
}

export async function transaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function closePostgres(): Promise<void> {
  await Promise.all([...lockPools.values()].map(locks => locks.end()));
  lockPools.clear();
  if (pool) {
    await pool.end();
    pool = null;
    logger.info('PostgreSQL connection closed');
  }
}

function toCamelCaseKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => toCamelCaseKeys(item));
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const input = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input)) {
      const camel = key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
      out[camel] = toCamelCaseKeys(val);
    }
    return out;
  }
  return value;
}
