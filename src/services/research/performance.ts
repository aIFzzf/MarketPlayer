import { query } from '../../db/postgres';

const roles = ['均线', '动量', '正方', '反方', '主席'];
const zones = { us: 'America/New_York', hk: 'Asia/Hong_Kong', a: 'Asia/Shanghai' };
type Market = keyof typeof zones;
type Input = {
  params: { market: Market };
  code: string; trend: number; momentum: number; verdict: string;
  regime?: string; reviews?: { role: string; direction?: number }[];
};
type Sample = {
  id: string; createdAt: Date;
  report: Input & { forward?: ReturnType<typeof freeze> };
  outcome: { from: string; to: string; change: number } | null;
};

const calendars = new Map<Market, Intl.DateTimeFormat>();
export function localDay(date: Date, market: Market) {
  if (!calendars.has(market)) calendars.set(market, new Intl.DateTimeFormat('sv-SE', { timeZone: zones[market] }));
  return calendars.get(market)!.format(date);
}

export function samples(owner: string) {
  return query<Sample>(`SELECT id, created_at, outcome,
    jsonb_build_object('params',report->'params','code',report->'code','trend',report->'trend',
      'momentum',report->'momentum','verdict',report->'verdict','regime',report->'regime',
      'reviews',report->'reviews','forward',report->'forward') AS report
    FROM research_committee WHERE user_id=$1 ORDER BY created_at DESC, id DESC LIMIT 500`, [owner]);
}

// First report per instrument and exchange date wins, even if a later duplicate was reviewed first.
function unique(rows: Sample[]) {
  const map = new Map<string, Sample>();
  for (const row of rows) {
    const market = row.report.params.market;
    const key = [market, row.report.code, localDay(row.createdAt, market)].join('/');
    const prev = map.get(key);
    if (!prev || row.createdAt < prev.createdAt || (+prev.createdAt === +row.createdAt && row.id < prev.id)) map.set(key, row);
  }
  return [...map.values()];
}

function votes(r: Input) {
  return [r.trend, r.momentum, ...roles.slice(2).map(role => r.reviews?.find(v => v.role === role)?.direction ?? 0)];
}

function scores(rows: Sample[]) {
  const stats = roles.map(role => ({ role, hits: 0, count: 0 }));
  for (const row of rows) {
    const change = row.outcome?.change;
    if (!change || !Number.isFinite(change)) continue;
    votes(row.report).forEach((v, i) => {
      if (Math.abs(v) !== 1) return;
      stats[i].count++;
      if (v === Math.sign(change)) stats[i].hits++;
    });
  }
  return stats.map(s => ({ ...s, rate: s.count ? s.hits / s.count : null,
    strength: s.count < 10 ? 0.5 : (s.hits + 5) / (s.count + 10) }));
}

// Only completed outcomes visible before saving the report can influence this snapshot.
export function freeze(input: Input, history: Sample[], now = new Date()) {
  const market = input.params.market;
  const today = localDay(now, market);
  const prior = unique(history.filter(r => r.createdAt < now && r.report.params.market === market))
    .filter(r => r.outcome && r.outcome.to < today);
  const matching = prior.filter(r => input.regime && input.regime !== '未知' && r.report.regime === input.regime);
  const scoped = matching.length >= 10;
  const stats = scores(scoped ? matching : prior);
  const directions = votes(input);
  const total = stats.reduce((sum, s, i) => sum + (directions[i] ? s.strength : 0), 0);
  const weights = stats.map((s, i) => ({ ...s, direction: directions[i],
    weight: directions[i] && total ? s.strength / total : 0 }));
  const score = weights.reduce((sum, s) => sum + s.direction * s.weight, 0);
  const direction = Math.abs(score) < 1e-10 ? 0 : Math.sign(score);
  return { version: 'forward-v1', scope: scoped ? '同市场同利差环境' : '同市场', weights, direction,
    long: input.verdict === '可继续研究' && direction > 0, feeBps: 3, slipBps: 5 };
}

export function paperNet(f: ReturnType<typeof freeze>, change: number) {
  if (!f.long) return 0;
  const fee = f.feeBps / 10000, slip = f.slipBps / 10000;
  return ((1 + change / 100) * (1 - slip) * (1 - fee) / ((1 + slip) * (1 + fee)) - 1) * 100;
}

export function performance(rows: Sample[]) {
  const all = unique(rows);
  const groups = new Map<string, Sample[]>([['全部', all]]);
  for (const r of all) {
    const key = { us: '美股', hk: '港股', a: 'A 股' }[r.report.params.market] + ' · ' + (r.report.regime || '未知');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  return [...groups].map(([label, set]) => {
    const ledger = set.map(row => {
      const { code, forward: f, params } = row.report;
      const o = row.outcome;
      const net = o && f ? paperNet(f, o.change) : null;
      return { id: row.id, code, day: localDay(row.createdAt, params.market), from: o?.from, to: o?.to,
        change: o?.change ?? null, long: f?.long ?? null, direction: f?.direction ?? null, net };
    });
    const done = ledger.filter(l => l.net !== null);
    const active = done.filter(l => l.direction && l.change);
    return { label, stats: scores(set), ledger, completed: set.filter(r => r.outcome).length,
      duplicates: label === '全部' ? rows.length - all.length : 0,
      forward: { count: done.length, longs: done.filter(l => l.long).length,
        mean: done.length ? done.reduce((s, l) => s + l.net!, 0) / done.length : null,
        hits: active.filter(l => l.direction === Math.sign(l.change!)).length, scored: active.length } };
  });
}
