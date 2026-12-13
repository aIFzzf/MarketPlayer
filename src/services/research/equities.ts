import axios from 'axios';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { normalizeSymbol } from '../market-data/symbol';
import { withConnection } from './warehouse';

type Market = 'us' | 'hk' | 'a';
type Bar = { day: string; open: number; high: number; low: number; close: number; volume: number; adjustment: number };
type YahooSeries = {
  meta: { symbol: string; exchangeTimezoneName: string };
  timestamp: number[];
  indicators: { quote: Record<string, number[]>[]; adjclose: { adjclose: number[] }[] };
};

export function ticker(input: string, market: Market) {
  const symbol = normalizeSymbol(input, market);
  if (market === 'us') {
    if (!/^[A-Z][A-Z0-9]*([.-][A-Z0-9]+)*\.US$/.test(symbol)) throw new Error('Invalid symbol');
    return symbol.slice(0, -3).replace(/\./g, '-');
  }
  if (market === 'hk') return symbol.slice(0, -3).padStart(4, '0') + '.HK';
  return symbol.replace(/\.SH$/, '.SS');
}

export function parseDaily(series: YahooSeries, code: string, now: number) {
  if (!series?.meta?.exchangeTimezoneName || series.meta.symbol !== code) throw new Error('Wrong instrument');
  const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: series.meta.exchangeTimezoneName });
  const today = calendar.format(now);
  const quotes = series.indicators.quote[0], adjusted = series.indicators.adjclose[0].adjclose;
  const bars: Bar[] = [];
  for (const [i, time] of series.timestamp.entries()) {
    if (!Number.isFinite(time)) throw new Error('Invalid timestamp');
    const day = calendar.format(time * 1000);
    // Even a provider's most recent daily bar can still be trading.
    if (day >= today) continue;
    const [open, high, low, close, volume] = ['open', 'high', 'low', 'close', 'volume'].map(k => quotes[k][i]);
    if (close == null && open == null) continue;
    if (![open, high, low, close, adjusted[i]].every(n => Number.isFinite(n) && n > 0) ||
        !Number.isFinite(volume) || volume < 0 || high < Math.max(open, close) || low > Math.min(open, close) ||
        (bars.length && day <= bars[bars.length - 1].day)) throw new Error('Invalid daily bar');
    if (volume > 0) bars.push({ day, open, high, low, close, volume, adjustment: adjusted[i] / close });
  }
  if (!bars.length) throw new Error('Missing daily bars');
  return bars;
}

async function download(code: string) {
  const { data } = await axios.get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(code), {
    params: { interval: '1d', range: '5y', includeAdjustedClose: true }, timeout: 15000,
    maxContentLength: 2000000, headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  return parseDaily(data?.chart?.result?.[0], code, Date.now());
}

export class EquityArchive {
  private pending = new Map<string, Promise<ReturnType<typeof this.snapshot>>>();
  constructor(private root = path.resolve(process.env.RESEARCH_DATA_DIR || 'data/research', 'equities'),
    private fetchBars = download) {}

  private snapshot(code: string, version: string) {
    return { code, version, at: Number(version.slice(0, 13)), file: path.join(this.root, code, version + '.parquet') };
  }

  async load(input: string, market: Market, version?: string, refresh = false) {
    const code = ticker(input, market);
    const dir = path.join(this.root, code);
    await mkdir(dir, { recursive: true });
    const versions = (await readdir(dir)).filter(f => /^\d{13}-[0-9a-f]{64}\.parquet$/.test(f))
      .map(f => f.slice(0, -8)).sort().reverse();
    if (version && !versions.includes(version)) throw new RangeError('找不到该标的的日线版本');
    let selected = this.snapshot(code, version || versions[0] || '');
    if (!version && (refresh || !versions.length)) {
      let task = this.pending.get(code);
      if (!task) {
        task = this.store(code, selected).finally(() => this.pending.delete(code));
        this.pending.set(code, task);
      }
      selected = await task;
      if (!versions.includes(selected.version)) versions.unshift(selected.version);
    }
    const bars = await withConnection(async db => {
      const result = await db.runAndReadAll(`SELECT day::VARCHAR AS day, open, high, low, close, volume, adjustment
        FROM read_parquet($1, hive_partitioning=false) WHERE symbol = $2 ORDER BY day`, [selected.file, code]);
      return result.getRowObjects() as unknown as Bar[];
    });
    if (!bars.length) throw new Error('No archived bars');
    return { code, version: selected.version, versions, bars };
  }

  private async store(code: string, prior: ReturnType<EquityArchive['snapshot']>) {
    const bars = await this.fetchBars(code);
    const hash = createHash('sha256').update(JSON.stringify(bars)).digest('hex');
    if (prior.version.endsWith('-' + hash)) return prior;
    const next = this.snapshot(code, Date.now() + '-' + hash);
    const temp = path.join(path.dirname(next.file), randomUUID() + '.tmp');
    try {
      await withConnection(async db => {
        const { listValue, LIST, DOUBLE, VARCHAR, BIGINT } = await import('@duckdb/node-api');
        const keys = ['open', 'high', 'low', 'close', 'volume', 'adjustment'] as const;
        const columns = keys.map((name, i) => 'unnest($' + (i + 4) + '::DOUBLE[]) AS "' + name + '"');
        await db.run(`COPY (SELECT $1::VARCHAR AS symbol, 'Yahoo Finance' AS source,
          $2::BIGINT AS archived_at, unnest($3::VARCHAR[])::DATE AS day, ${columns.join(', ')} )
          TO '${temp.replace(/'/g, "''")}' (FORMAT PARQUET, COMPRESSION ZSTD)`,
        [code, next.at, listValue(bars.map(b => b.day)), ...keys.map(k => listValue(bars.map(b => b[k])))],
        [VARCHAR, BIGINT, LIST(VARCHAR), ...keys.map(() => LIST(DOUBLE))]);
      });
      await rename(temp, next.file);
      return next;
    } finally { await rm(temp, { force: true }); }
  }
}
