import axios from 'axios';

export interface TreasuryRow { day: string; rates: Record<string, number> }

// Treasury's numeric CSV uses quoted column labels. The set of maturities varies by year.
export function parseTreasury(csv: string, year: number): TreasuryRow[] {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const columns = header.split(',').map(cell => cell.trim().replace(/^"|"$/g, ''));
  const dateColumn = columns.indexOf('Date');
  const terms = ['3M', '6M', '1Y', '2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'];
  const indices = terms.map(term => columns.indexOf(term.replace('M', ' Mo').replace('Y', ' Yr')));
  if (dateColumn < 0 || !columns.includes('2 Yr') || !columns.includes('10 Yr')) throw new Error('Missing Treasury columns');
  const rows = new Map<string, TreasuryRow>();
  for (const line of lines) {
    const cells = line.split(',');
    if (cells.length !== columns.length) continue;
    const clean = (i: number) => cells[i]?.trim().replace(/^"|"$/g, '') ?? '';
    const date = clean(dateColumn);
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date);
    if (!match || Number(match[3]) !== year) continue;
    const rates: Record<string, number> = {};
    indices.forEach((index, i) => {
      const value = clean(index);
      if (/^-?\d{1,2}(\.\d{1,2})?$/.test(value)) rates[terms[i]] = Number(value);
    });
    if (Object.keys(rates).length < 2) continue;
    const day = year + '-' + match[1] + '-' + match[2];
    if (!Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) continue;
    rows.set(day, { day, rates });
  }
  if (!rows.size) throw new Error('No paired Treasury observations');
  return [...rows.values()].sort((a, b) => a.day.localeCompare(b.day));
}

const CURRENT_YEAR_CACHE_TTL_MS = 10 * 60 * 1000;
const PAST_YEAR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map<number, { rows: TreasuryRow[]; expires: number }>();
const pending = new Map<number, Promise<TreasuryRow[]>>();
async function annual(year: number, forceRefresh = false) {
  const isCurrentYear = year === new Date().getUTCFullYear();
  const saved = cache.get(year);
  if ((!forceRefresh || !isCurrentYear) && saved && saved.expires > Date.now()) return saved.rows;
  const active = pending.get(year);
  if (!forceRefresh && active) return active;
  const url = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/' +
    year + '/all?type=daily_treasury_yield_curve&field_tdr_date_value=' + year + '&page&_format=csv';
  const download = () => axios.get<string>(url, { responseType: 'text', timeout: 10000, maxContentLength: 1000000 })
    .then(({ data }) => parseTreasury(data, year));
  const request = download().catch(error => {
    if (!isCurrentYear) throw error;
    return download();
  }).then(rows => {
      cache.set(year, { rows, expires: Date.now() + (isCurrentYear ? CURRENT_YEAR_CACHE_TTL_MS : PAST_YEAR_CACHE_TTL_MS) });
      return rows;
    }).finally(() => pending.delete(year));
  pending.set(year, request);
  return request;
}

export async function treasuryHistory(forceRefresh = false) {
  const year = new Date().getUTCFullYear();
  const years = Array.from({ length: 6 }, (_, i) => year - 5 + i);
  const results = await Promise.allSettled(years.map(y => annual(y, forceRefresh)));
  const unavailable: number[] = [];
  const rows = results.flatMap((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    unavailable.push(years[i]);
    return cache.get(years[i])?.rows ?? [];
  });
  return { rows, unavailable };
}
