import axios from 'axios';
import { treasuryHistory } from './treasury';

export type MacroPoint = { day: string; value: number };
const fred = ['WALCL', 'M2SL', 'WDTGAL', 'RRPONTSYD', 'CPIAUCSL', 'PCEPI', 'PAYEMS', 'UNRATE'];
const tickers: Record<string, string> = {
  DXY: 'DX-Y.NYB', GOLD: 'GC=F', WTI: 'CL=F', VIX: '^VIX', NASDAQ: '^IXIC', BTC: 'BTC-USD',
};
export const macroIds = [...fred, ...Object.keys(tickers), 'US10Y', 'US2Y'];

export function parseFred(csv: string, id: string): MacroPoint[] {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  if (header !== 'observation_date,' + id) throw new Error('Unexpected FRED response');
  const points = new Map<string, number>();
  for (const line of lines) {
    const [day, raw] = line.split(',');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day || !/^-?\d+(?:\.\d+)?$/.test(raw)) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) points.set(day, value);
  }
  const rows: MacroPoint[] = [];
  for (const day of [...points.keys()].sort()) {
    let value = points.get(day)!;
    // Convert Fed balance sheet and TGA from millions to billions of USD.
    if (id === 'WALCL' || id === 'WDTGAL') value /= 1000;
    if (['CPIAUCSL', 'PCEPI', 'PAYEMS'].includes(id)) {
      const previous = new Date(day);
      previous.setUTCMonth(previous.getUTCMonth() - (id === 'PAYEMS' ? 1 : 12));
      const base = points.get(previous.toISOString().slice(0, 10));
      if (!base) continue;
      value = id === 'PAYEMS' ? value - base : (value / base - 1) * 100;
    }
    rows.push({ day, value });
  }
  return rows.slice(-1350);
}

async function read(id: string, forceRefresh = false): Promise<Pick<Result, 'rows' | 'stale'>> {
  if (id === 'US10Y' || id === 'US2Y') {
    const term = id === 'US10Y' ? '10Y' : '2Y';
    const { rows, unavailable } = await treasuryHistory(forceRefresh);
    const values = rows.filter(row => Number.isFinite(row.rates[term])).map(row => ({ day: row.day, value: row.rates[term] }));
    return { rows: values, stale: unavailable.length > 0 };
  }
  if (fred.includes(id)) {
    const response = await fetch('https://fred.stlouisfed.org/graph/fredgraph.csv?id=' + id,
      { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('FRED unavailable');
    return { rows: parseFred(await response.text(), id), stale: false };
  }
  const { data } = await axios.get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(tickers[id]),
    { params: { range: '5y', interval: '1d' }, timeout: 12000, maxContentLength: 2000000, headers: { 'User-Agent': 'Mozilla/5.0' } });
  const series = data?.chart?.result?.[0];
  const closes = series?.indicators?.quote?.[0]?.close;
  const days = new Map<string, number>();
  const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: series?.meta?.exchangeTimezoneName || 'UTC' });
  series?.timestamp?.forEach((time: number, i: number) => {
    if (Number.isFinite(time) && Number.isFinite(closes?.[i])) days.set(calendar.format(time * 1000), closes[i]);
  });
  return { stale: false, rows: [...days].map(([day, value]) => ({ day, value })).sort((a, b) => a.day.localeCompare(b.day)) };
}

type Result = { rows: MacroPoint[]; fetchedAt: number; stale: boolean };
const MACRO_CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, Result>();
const loading = new Map<string, Promise<Result>>();
export async function macroHistory(id: string, forceRefresh = false): Promise<Result> {
  if (!macroIds.includes(id)) throw new Error('Unknown indicator');
  const prior = cache.get(id);
  if (!forceRefresh && prior && Date.now() - prior.fetchedAt < MACRO_CACHE_TTL_MS) return prior;
  const pending = loading.get(id);
  if (!forceRefresh && pending) return pending;
  const task = read(id, forceRefresh).then(({ rows, stale }) => {
    if (!rows.length) throw new Error('No observations');
    const result = { rows, fetchedAt: Date.now(), stale };
    if (!stale) cache.set(id, result);
    return result;
  }).catch(error => {
    if (prior) return { ...prior, stale: true };
    throw error;
  }).finally(() => loading.delete(id));
  loading.set(id, task);
  return task;
}
