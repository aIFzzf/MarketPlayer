const { Pool } = require('pg');

let pool;
function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL 未配置');
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

async function insert(table, data) {
  const keys = Object.keys(data);
  const placeholders = keys.map((_, i) => '$' + (i + 1));
  await getPool().query(
    'INSERT INTO ' + table + ' (' + keys.join(', ') + ') VALUES (' +
      placeholders.join(', ') + ') ON CONFLICT (id) DO NOTHING', Object.values(data),
  );
}

async function query(sql, params = []) {
  return (await getPool().query(sql, params)).rows;
}

async function close() {
  const current = pool;
  pool = undefined;
  if (current) await current.end();
}

// Keep the legacy query/end surface without creating any pools at import.
const lazyPool = { query: (...args) => getPool().query(...args), end: close };
module.exports = { insert, query, pool: lazyPool, close };
