import cron from 'node-cron';
import { config } from '../../config';
import { query } from '../../db/postgres';
import { Signal } from '../../models/signal';
import { logger } from '../../utils/logger';
import { candlesticks, fiveMinuteBars } from '../market-data/public-fallback';
import type { Candlestick } from '../market-data/types';

const calendars = { us: '^GSPC', hk: '^HSI', a: '000001.SS' };
const zones = { us: 'America/New_York', hk: 'Asia/Hong_Kong', a: 'Asia/Shanghai', btc: 'UTC' };
type Sample = Pick<Signal, 'id' | 'market' | 'symbol' | 'createdAt' | 'direction' | 'research'>;
type Point = { horizon: string; observedAt: Date; price: number; signedReturnPct: number };

export function evaluateSignal(signal: Sample, minutes: Candlestick[], daily: Candlestick[],
  calendar: Candlestick[], now: Date): Point[] {
  const base = signal.research?.referencePrice;
  if (!base || !Number.isFinite(base) || base <= 0) return [];
  const start = +signal.createdAt / 1000;
  const points: Point[] = [];
  const add = (horizon: string, bar: Candlestick | undefined, price?: number) => {
    if (!bar || !price || !Number.isFinite(price) || price <= 0 || bar.timestamp * 1000 > +now) return;
    points.push({ horizon, observedAt: new Date(bar.timestamp * 1000), price,
      signedReturnPct: (price / base - 1) * (signal.direction === 'long' ? 100 : -100) });
  };
  // First available opening print within five minutes of each wall-clock target.
  for (const [label, seconds] of [['15m', 900], ['1h', 3600]] as const) {
    const target = start + seconds;
    const bar = minutes.find(row => row.timestamp >= target && row.timestamp < target + 300);
    add(label, bar, bar?.open);
  }
  // Exchange index dates define sessions independently of a suspended instrument.
  // Wait for a subsequent local date so an in-progress daily bar cannot be scored.
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: zones[signal.market] });
  const day = (seconds: number) => formatter.format(seconds * 1000);
  const today = formatter.format(now);
  const origin = day(start);
  const sessions = signal.market === 'btc'
    ? Array.from({ length: 5 }, (_, i) => day(start + (i + 1) * 86400))
    : [...new Set(calendar.map(row => day(row.timestamp)).filter(date => date > origin))].sort();
  const byDay = new Map(daily.map(bar => [day(bar.timestamp), bar]));
  for (const n of [1, 3, 5]) {
    const date = sessions[n - 1];
    if (!date || date >= today) continue;
    const bar = byDay.get(date);
    add(n + 'd', bar, bar?.close);
  }
  return points;
}

// Intraday bars describe the path, not a fill. Exclude the partial starting bar
// and anything after the target. Daily targets include their final session.
export function pathMetrics(signal: Sample, point: Point, bars: Candlestick[]) {
  const start = +signal.createdAt / 1000;
  const end = +point.observedAt / 1000;
  const base = signal.research?.referencePrice;
  const prices = bars.filter(bar => bar.timestamp >= start && bar.timestamp + 300 <= end + (point.horizon.endsWith('d') ? 300 : 0))
    .flatMap(bar => [bar.high, bar.low]).filter(price => Number.isFinite(price) && price > 0);
  if (!base || !prices.length) return [null, null];
  const changes = prices.map(price => (price / base - 1) * (signal.direction === 'long' ? 100 : -100));
  return [Math.max(0, point.signedReturnPct, ...changes), Math.min(0, point.signedReturnPct, ...changes)];
}

export async function trackSignals(): Promise<void> {
  // All generated signals are eligible, regardless of delivery or execution status.
  const due = await query<Sample>(`WITH due AS (
    SELECT id FROM signals WHERE evaluate_after <= NOW()
    ORDER BY evaluate_after LIMIT 20 FOR UPDATE SKIP LOCKED
  ) UPDATE signals s SET evaluate_after = CASE
    WHEN s.created_at < NOW() - INTERVAL '30 days' THEN NULL
    WHEN s.created_at < NOW() - INTERVAL '2 days' THEN NOW() + INTERVAL '6 hours'
    ELSE NOW() + INTERVAL '15 minutes' END
  FROM due WHERE s.id = due.id RETURNING s.*`);
  for (const signal of due) {
    try {
      const now = new Date();
      const { symbol, market, research } = signal;
      if (!research) continue;
      const start = +signal.createdAt / 1000;
      const minutes = await fiveMinuteBars(symbol, market);
      if (!research.referencePrice) {
        // Only a fully closed pre-signal bar may supply a missing reference.
        const prior = minutes.filter(b => b.timestamp + 300 <= start && b.timestamp + 900 >= start).at(-1);
        if (!prior || prior.close <= 0) continue;
        const [saved] = await query<{ research: NonNullable<Signal['research']> }>(`
          UPDATE signals SET research = research || jsonb_build_object('referencePrice', $2::float8,
            'quoteAt', $3::bigint, 'backfilled', true)
          WHERE id = $1 AND NOT (research ? 'referencePrice') RETURNING research`,
        [signal.id, prior.close, prior.timestamp + 300]);
        if (!saved) continue;
        signal.research = saved.research;
      }
      const [daily, calendar] = +now - +signal.createdAt < 86400000 ? [[], []] : await Promise.all([
        candlesticks(symbol, market, '1d'),
        market === 'btc' ? Promise.resolve([]) : candlesticks(calendars[market], 'index', '1d'),
      ]);
      const benchmark = market === 'btc' ? [] : await fiveMinuteBars(calendars[market], 'index').catch(() => []);
      const prior = benchmark.filter(b => b.timestamp + 300 <= start && b.timestamp + 900 >= start).at(-1);
      const comparisons = prior && prior.close > 0 ? evaluateSignal({
        ...signal, research: { ...research, referencePrice: prior.close },
      }, benchmark, calendar, calendar, now) : [];
      for (const point of evaluateSignal(signal, minutes, daily, calendar, now)) {
        const comparison = comparisons.find(row => row.horizon === point.horizon);
        const isDaily = point.horizon.endsWith('d');
        const dailyPath = isDaily ? daily.filter(b => b.timestamp >= start && b.timestamp <= +point.observedAt / 1000) : [];
        const [best, worst] = pathMetrics(signal, point, minutes.concat(dailyPath));

        await query(`INSERT INTO signal_outcomes(signal_id,horizon,observed_at,observed_price,signed_return_pct,
          benchmark_return_pct,favorable_pct,adverse_pct)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (signal_id,horizon) DO NOTHING`,
        [signal.id, point.horizon, point.observedAt, point.price, point.signedReturnPct, comparison?.signedReturnPct ?? null, best, worst]);
      }
      await query(`UPDATE signals SET evaluate_after = NULL WHERE id = $1
        AND (SELECT count(*) FROM signal_outcomes WHERE signal_id = $1) = 5`, [signal.id]);
    } catch { logger.warn(`Signal evaluation deferred for ${signal.id}`); }
  }
}

let pending: Promise<void> | undefined;
export function startSignalTracking(): cron.ScheduledTask | undefined {
  if (config.COLD_START_MODE) return;
  return cron.schedule('*/5 * * * *', () => {
    if (pending) return;
    pending = trackSignals().catch(error => { logger.error('Signal evaluation failed', error); })
      .finally(() => { pending = undefined; });
  });
}

export async function drainSignalTracking(): Promise<void> { await pending; }
