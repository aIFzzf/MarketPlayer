const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const { digest, isCurrent } = require('./policy');

const market = z.enum(['美股', '港股', 'A股']);
const scope = z.enum(['paper', 'live']);
const subject = z.object({
  run_id: z.string().uuid(), candidate_id: z.string().uuid(),
  strategy_version: z.string().trim().min(1), market, scope,
  symbol: z.string().regex(/^[A-Z0-9.-]+$/), input_digest: z.string().regex(/^[a-f0-9]{64}$/),
  issued_at: z.string().datetime(), expires_at: z.string().datetime(),
});
const ratio = z.number().finite().min(0).max(1);
const evidence = subject.extend({
  sharpe: z.number().finite(), annual_return: z.number().finite(), win_rate: ratio,
  max_drawdown: ratio, trade_count: z.number().int().positive(),
});

function startRun(marketName, target = 'paper', status = 'unknown') {
  const now = Date.now();
  return Object.freeze({
    market: market.parse(marketName), scope: scope.parse(target), market_status: status, run_id: randomUUID(),
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + 15 * 60000).toISOString(),
  });
}

function bindSignal(run, signal) {
  if (!signal || signal.market !== run.market) throw new Error('Signal market mismatch');
  const candidate = { ...signal, ...run, candidate_id: randomUUID() };
  return { ...candidate, input_digest: digest(candidate) };
}

function matchesSignal(run, signal, result) {
  const expected = subject.safeParse(signal);
  const actual = subject.safeParse(result);
  if (!expected.success || !actual.success || !run || !isCurrent(run.issued_at, run.expires_at)) return false;
  const { input_digest, ...source } = signal;
  const created = Date.parse(signal.timestamp);
  return ['run_id', 'market', 'market_status', 'scope', 'issued_at', 'expires_at'].every(k => run[k] === signal[k]) &&
    z.string().datetime().safeParse(signal.timestamp).success &&
    created >= Date.parse(run.issued_at) && created <= Date.now() &&
    ['long', 'short'].includes(signal.direction) && ratio.safeParse(signal.confidence).success &&
    digest(source) === input_digest && digest(expected.data) === digest(actual.data);
}

function normalizeBacktest(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.symbols_tested !== undefined && (!Array.isArray(row.symbols_tested) ||
      row.symbols_tested.length !== 1 || (row.symbol !== undefined && row.symbols_tested[0] !== row.symbol))) return null;
  if (row.sharpe !== undefined && row.sharpe_ratio !== undefined && row.sharpe !== row.sharpe_ratio) return null;
  const parsed = evidence.safeParse({
    ...row, symbol: row.symbol === undefined ? row.symbols_tested?.[0] : row.symbol,
    sharpe: row.sharpe === undefined ? row.sharpe_ratio : row.sharpe,
  });
  return parsed.success ? parsed.data : null;
}

module.exports = { startRun, bindSignal, matchesSignal, subject, normalizeBacktest };
