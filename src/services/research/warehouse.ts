import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { macroHistory, macroIds, MacroPoint } from '../market-data/macro';

const sources: Record<string, string> = {
  US10Y: 'US Treasury 10Y (%)', US2Y: 'US Treasury 2Y (%)',
  WALCL: 'FRED WALCL / 1000', WDTGAL: 'FRED WDTGAL / 1000',
  CPIAUCSL: 'FRED CPIAUCSL YoY (%)', PCEPI: 'FRED PCEPI YoY (%)', PAYEMS: 'FRED PAYEMS MoM change (thousands)',
  RRPONTSYD: 'FRED RRPONTSYD', M2SL: 'FRED M2SL', UNRATE: 'FRED UNRATE',
  DXY: 'Yahoo DX-Y.NYB', NASDAQ: 'Yahoo ^IXIC', BTC: 'Yahoo BTC-USD', VIX: 'Yahoo ^VIX',
  GOLD: 'Yahoo GC=F', WTI: 'Yahoo CL=F',
};
type Version = { id: string; at: number; hash: string; file: string };
type Summary = { at: number; added: string[]; unchanged: string[]; failed: string[] };
type Series = { source: string; at: number; fetchedAt: number; rows: MacroPoint[] };

export function validDay(day: string) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}

// No database process, writable SQL endpoint or persistent database lock.
export async function withConnection<T>(action: (db: DuckDBConnection) => Promise<T>) {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const instance = await DuckDBInstance.create(':memory:', { threads: '2', memory_limit: '128MB' });
  try {
    const db = await instance.connect();
    try { return await action(db); } finally { db.closeSync(); }
  } finally { instance.closeSync(); }
}

export class ResearchWarehouse {
  private pending?: Promise<Summary>;
  constructor(private root = path.resolve(process.env.RESEARCH_DATA_DIR || 'data/research'),
    private fetchSeries = macroHistory, private clock = Date.now) {}

  private async versions(): Promise<Version[]> {
    await mkdir(this.root, { recursive: true });
    const versions: Version[] = [];
    for (const file of await readdir(this.root)) {
      const match = /^([A-Z0-9]+)-(\d{13})-([0-9a-f]{64})\.parquet$/.exec(file);
      if (!match || !macroIds.includes(match[1])) continue;
      versions.push({ id: match[1], at: Number(match[2]), hash: match[3], file: path.join(this.root, file) });
    }
    return versions.sort((a, b) => b.at - a.at);
  }

  sync() {
    if (!this.pending) this.pending = this.write().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async write() {
    const inputs = await Promise.allSettled(macroIds.map(id => this.fetchSeries(id)));
    const versions = await this.versions();
    const at = this.clock();
    const summary: Summary = { at, added: [], unchanged: [], failed: [] };
    const { listValue, LIST, DOUBLE, VARCHAR, BIGINT } = await import('@duckdb/node-api');
    await withConnection(async db => {
      for (const [i, input] of inputs.entries()) {
        const id = macroIds[i];
        if (input.status === 'rejected' || input.value.stale) { summary.failed.push(id); continue; }
        const { rows, fetchedAt } = input.value;
        const prior = versions.find(v => v.id === id);
        if (!rows.length || !sources[id] || !Number.isFinite(fetchedAt) || rows.some(({ day, value }, j) =>
          !validDay(day) || !Number.isFinite(value) || (j > 0 && rows[j - 1].day >= day))) {
          summary.failed.push(id); continue;
        }
        const hash = createHash('sha256').update(JSON.stringify([sources[id], rows])).digest('hex');
        if (prior?.hash === hash) { summary.unchanged.push(id); continue; }
        if (prior && prior.at >= at) { summary.failed.push(id); continue; }
        const temp = path.join(this.root, randomUUID() + '.tmp');
        try {
          await db.run(`COPY (SELECT $1::VARCHAR AS indicator, $2::VARCHAR AS source,
            $3::BIGINT AS fetched_at, $4::BIGINT AS archived_at,
            unnest($5::VARCHAR[])::DATE AS day, unnest($6::DOUBLE[]) AS value)
            TO '${temp.replace(/'/g, "''")}' (FORMAT PARQUET, COMPRESSION ZSTD)`,
          [id, sources[id], fetchedAt, at, listValue(rows.map(r => r.day)), listValue(rows.map(r => r.value))],
          [VARCHAR, VARCHAR, BIGINT, BIGINT, LIST(VARCHAR), LIST(DOUBLE)]);
          await rename(temp, path.join(this.root, id + '-' + at + '-' + hash + '.parquet'));
          summary.added.push(id);
        } finally { await rm(temp, { force: true }); }
      }
    });
    return summary;
  }

  async read(asOf = Number.MAX_SAFE_INTEGER, from = '0001-01-01', to = '9999-12-31') {
    if (!Number.isSafeInteger(asOf) || asOf < 0 || !validDay(from) || !validDay(to) || from > to) {
      throw new RangeError('Invalid research window');
    }
    const versions = await this.versions();
    const snapshots = [...new Set(versions.map(v => v.at))];
    const selected = macroIds.map(id => versions.find(v => v.id === id && v.at <= asOf));
    const files = selected.flatMap(v => v ? [v.file] : []);
    const data: Record<string, Series> = {};
    if (files.length) await withConnection(async db => {
      const { listValue } = await import('@duckdb/node-api');
      const result = await db.runAndReadAll(`SELECT indicator, source, fetched_at, archived_at,
        day::VARCHAR AS day, value FROM read_parquet($1, hive_partitioning=false)
        WHERE day BETWEEN $2::DATE AND $3::DATE ORDER BY indicator, day`, [listValue(files), from, to]);
      for (const row of result.getRowObjects()) {
        const id = String(row.indicator);
        if (!macroIds.includes(id)) continue;
        data[id] ??= { source: String(row.source), at: Number(row.archived_at), fetchedAt: Number(row.fetched_at), rows: [] };
        data[id].rows.push({ day: String(row.day), value: Number(row.value) });
      }
    });
    return { snapshots, data };
  }
}
