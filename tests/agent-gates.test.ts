import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const { bindSignal, startRun, subject, normalizeBacktest } = require('../agents/harness/gates/candidate');
const { reviewCandidate, dispatchCandidate, loadCandidate, saveRun } = require('../agents/harness/gates/dispatch');
const { POLICY, encode, digest } = require('../agents/harness/gates/policy');
const { testEvidence, reviewBuild } = require('../agents/harness/gates/test-agent');
const { reconcileAction } = require('../agents/harness/gates/ledger');
const { generateSignal } = require('../agents/fin-chain/quant-agent/run');
const { runBacktest } = require('../agents/fin-chain/backtest-agent/run');
const { evaluateSignal, recordEvaluations } = require('../agents/fin-chain/evaluator-agent/run');
const { evaluateRisk } = require('../agents/fin-chain/risk-agent/run');
const { planLearning, learnFromHistory } = require('../agents/fin-chain/strategy-learning-agent/run');
const { requestReload } = require('../agents/harness/hooks/deploy-hook');
const { runOpen, dispatchStoredCandidate } = require('../agents/harness/trigger-engine/daily-trigger');
const { handle } = require('../agents/harness/routing-policy/routing-policy');
const { transaction } = require('../agents/harness/utils/sqlite');

let temp: string;
let store: string;
beforeEach(() => {
  const root = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(root, { recursive: true });
  temp = fs.mkdtempSync(path.join(root, 'agent-gates-'));
  store = path.join(temp, 'isolated.db');
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));
const rows = (sql: string) => transaction(store, [{ sql }])[0].rows;
const date = (delta = 0) => new Date(Date.now() + delta).toISOString();
const active = () => false;

// Test-only identities generated in memory. Workers receive public keys only.
const roles = ['commander', 'dev-commander', 'test-agent'];
const issuers = Object.fromEntries(roles.map(role => [role, generateKeyPairSync('ed25519')]));
const trust = {
  identities: Object.fromEntries(roles.map(role => [role, {
    principal: 'fixture-' + role,
    publicKey: issuers[role].publicKey.export({ format: 'pem', type: 'spki' }),
  }])),
  waivable: { dispatch: ['low_win_rate'], reload: ['lint'] },
};
function signed(payload: any, signer = payload.role) {
  const signature = sign(null, Buffer.from(encode(payload)), issuers[signer].privateKey).toString('base64');
  return { payload, signature };
}
function override(decision: any, role: string, failures: string[]) {
  return signed({
    role, actor: trust.identities[role].principal, policyVersion: POLICY,
    kind: decision.kind, key: decision.key, evidenceDigest: decision.evidenceDigest,
    failures, reason: 'fixture decision', issuedAt: date(), expiresAt: date(60000),
  });
}
const data = (symbol: string) => ({
  symbol, market: '美股', strategy_version: 'v1', direction: 'long', confidence: 0.8, timestamp: date(),
});
const metrics = { annual_return: 0.2, sharpe: 0.9, win_rate: 0.65, max_drawdown: 0.12, trade_count: 20 };
function candidate(changes = {}, scope = 'paper', symbol = 'DEMO') {
  const run = startRun('美股', scope, 'risk_on');
  const signal = bindSignal(run, data(symbol));
  const backtest = { ...subject.parse(signal), ...metrics, ...changes };
  const evaluation = evaluateSignal(backtest);
  const report = { signal, backtest, evaluation };
  saveRun(run, [report], store);
  return { run, ...report };
}

it('G01 maps only unambiguous legacy fields and preserves the measured risk inputs', () => {
  const { backtest, evaluation } = candidate();
  const { symbol, sharpe, ...rest } = backtest;
  const old = { ...rest, symbols_tested: [symbol], sharpe_ratio: sharpe };
  expect(normalizeBacktest(old)).toEqual(backtest);
  expect(evaluateSignal(old)).toEqual(evaluation);
  expect(evaluation).toMatchObject({ ...backtest, verdict: 'candidate_paper', level: 'signal' });
  expect(evaluateRisk(evaluation)).toMatchObject({ result: 'pass', eval_id: evaluation.eval_id });
  expect(normalizeBacktest({ ...old, symbols_tested: [symbol, 'B'] })).toBeNull();
  expect(normalizeBacktest({ ...old, symbol: 'B' })).toBeNull();
  expect(normalizeBacktest({ ...old, sharpe: 1 })).toBeNull();
});

// Deterministic oscillating prices let the real quant rules emit both sides.
// Each observation has a distinct, finished trading day before the run.
function history(drift = 0.0025, amplitude = 0.14, offset = 17) {
  const dates: string[] = [];
  for (let distance = 2; dates.length < 260; distance++) {
    const d = new Date(Date.now() - distance * 86400000);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.unshift(d.toISOString().slice(0, 10));
  }
  const value = (i: number) =>
    Number((100 * Math.exp(drift * i + amplitude * Math.sin((i + offset) * 2 * Math.PI / 20))).toFixed(4));
  return dates.map((day, i) => {
    const open = value(i - 1), close = value(i);
    return { date: day, open, close, high: Math.max(open, close) * 1.005,
      low: Math.min(open, close) * 0.995, volume: 1000 };
  });
}

it('G01 historical replay excludes future closes, mismatched versions and incomplete samples', () => {
  const bars = history();
  const run = startRun('A股', 'live', 'risk_on');
  const current = generateSignal('DEMO', 'A股', bars);
  const signal = bindSignal(run, { ...current, data_digest: digest(bars) });
  const result = runBacktest('DEMO', bars, signal);
  expect(normalizeBacktest(result)).toMatchObject(subject.parse(signal));
  expect(result.trade_count).toBeGreaterThan(1);
  expect(evaluateRisk(evaluateSignal(result)).result).toBe('pass');
  for (const trade of result.trades) {
    expect(trade.signal_date < trade.entry_date && trade.entry_date <= trade.exit_date).toBe(true);
    expect(trade.exit_date <= bars.at(-1)!.date).toBe(true);
    expect(trade.direction).toBe(signal.direction);
  }
  const future = { ...bars[0], date: '2099-03-05', high: 1e9, close: 1e9 };
  const replay = runBacktest('DEMO', [future, ...bars.slice().reverse()], signal);
  expect(normalizeBacktest(replay)).toEqual(normalizeBacktest(result));
  expect(replay.trades).toEqual(result.trades);
  expect(runBacktest('DEMO', bars, { ...signal, strategy_version: 'unrecognized' })).toBeNull();
  expect(runBacktest('DEMO', bars.slice(1), signal)).toBeNull();
  const short = bars.slice(-60);
  expect(runBacktest('DEMO', short, { ...signal, data_digest: digest(short) })).toBeNull();
  const stale = bars.map(b => ({ ...b, date: new Date(Date.parse(b.date) - 365 * 86400000).toISOString().slice(0, 10) }));
  expect(runBacktest('DEMO', stale, { ...signal, data_digest: digest(stale) })).toBeNull();
});

it('G01/G02 opening uses the real quant, replay, evaluator and gate for both directions and a discard', async () => {
  const notify = jest.fn(() => 'receipt');
  const series: Record<string, ReturnType<typeof history>> = {
    LONG: history(), SHORT: history(0.0025, 0.2, 5), REJECT: history(-0.005, 0.05, 0),
  };
  const future = { ...series.LONG[0], date: '2099-03-05', high: 1e9, close: 1e9 };
  const result = await runOpen('A股', {
    store, trust, notify, scope: 'live', symbols: Object.keys(series), paused: active,
    load: (symbol: string) => [future, ...series[symbol].slice().reverse()],
  });
  expect(result.outcomes).toMatchObject([
    { status: 'completed' }, { status: 'completed' }, { status: 'blocked', reason: 'discard' },
  ]);
  expect(notify.mock.calls).toEqual([
    ['signal', expect.objectContaining({ symbol: 'LONG', direction: 'long' })],
    ['signal', expect.objectContaining({ symbol: 'SHORT', direction: 'short' })],
    ['open', expect.objectContaining({ status_text: '研究' })],
  ]);
  for (const { signal, backtest } of JSON.parse(rows('SELECT evidence FROM candidate_runs')[0].evidence)) {
    expect(signal.data_digest).toBe(digest(series[signal.symbol]));
    expect(backtest.trades.every((t: any) => t.direction === signal.direction)).toBe(true);
    expect(backtest.test_period).not.toContain('2099');
  }
});

it('G02 explicit rejection and discard stay blocked even if evidence is incomplete', async () => {
  const receiver = jest.fn();
  for (const request of [candidate({}, 'paper', 'NVDA'), candidate({ sharpe: -1 })]) {
    const { verdict } = request.evaluation;
    expect(['rejected', 'discard']).toContain(verdict);
    expect(evaluateRisk({ level: 'signal', verdict })).toMatchObject({
      result: 'fail', reason: verdict, override_required: false, position_hint: null,
    });
    expect(await dispatchCandidate(request, { store, receiver, trust, paused: active }))
      .toMatchObject({ status: 'blocked', reason: verdict });
  }
  expect(receiver).not.toHaveBeenCalled();
  expect(rows('SELECT * FROM gate_actions')).toHaveLength(0);
});

it('G03 invalid measurements, expired evidence and unknown verdicts never default to pass', async () => {
  const request = candidate();
  const invalid = [
    { sharpe: undefined }, { sharpe: NaN }, { annual_return: Infinity }, { win_rate: -0.1 }, { win_rate: 55 },
    { max_drawdown: 101 }, { trade_count: 0 }, { trade_count: 1.5 }, { run_id: '' },
    { candidate_id: undefined }, { input_digest: null }, { market: 'unknown' }, { strategy_version: '' },
    { expires_at: date(-10) }, { issued_at: date(60000) }, { verdict: 'approved' }, { level: 'strategy' },
  ];
  for (const change of invalid) {
    expect(evaluateRisk({ ...request.evaluation, ...change })).toMatchObject({
      result: 'fail', override_required: false,
    });
  }
  const receiver = jest.fn();
  const fake = { ...request, evaluation: { ...request.evaluation, verdict: 'approved' } };
  expect(await dispatchCandidate(fake, { store, trust, receiver, paused: active })).toMatchObject({ status: 'blocked' });
  expect(receiver).not.toHaveBeenCalled();
});

it('G04 only exact candidate and scope can be dispatched, once, without an order', async () => {
  const receiver = jest.fn(() => 'fixture-receipt');
  const options = { store, trust, receiver, paused: active };
  const keep = candidate({ sharpe: 0.2 });
  expect(keep.evaluation.verdict).toBe('keep');
  expect((await dispatchCandidate(keep, options)).reason).toBe('research_only');
  expect((await dispatchCandidate(candidate({}, 'live'), options)).status).toBe('blocked');
  const request = candidate();
  const outcomes = await Promise.all([dispatchCandidate(request, options), dispatchCandidate(request, options)]);
  expect(outcomes.map(o => o.status).sort()).toEqual(['blocked', 'completed']);
  expect(receiver).toHaveBeenCalledTimes(1);
  expect(receiver).toHaveBeenCalledWith({ key: expect.any(String), signal: request.signal, review: expect.any(Object) });
  const live = candidate({ sharpe: 1.5, max_drawdown: 0.09 }, 'live');
  expect((await dispatchCandidate(live, options)).status).toBe('completed');
});

it('G05 independent out-of-order batches reject mismatches, failed quantification never reuses a file', async () => {
  const first = candidate();
  const second = candidate();
  const receiver = jest.fn(() => 'receipt');
  const options = { store, trust, receiver, paused: active };
  expect(loadCandidate(first.run.run_id, second.signal.candidate_id, store)).toBeNull();
  expect(() => saveRun(first.run, [], store)).toThrow();
  expect((await dispatchCandidate({ ...first, backtest: second.backtest }, options)).status).toBe('blocked');
  expect((await dispatchCandidate({ ...first, signal: { ...first.signal, confidence: 1 } }, options)).status).toBe('blocked');
  expect(receiver).not.toHaveBeenCalled();
  for (const item of [second, first]) expect((await dispatchCandidate(item, options)).status).toBe('completed');
  const notify = jest.fn();
  await expect(runOpen('美股', {
    store, notify, trust, symbols: ['DEMO'], load: () => history(),
    environment: () => ({ signal_allowed: true, market_status: 'risk_on' }),
    quantify: () => { throw new Error('quant failed'); },
  })).rejects.toThrow('quant failed');
  await expect(runOpen('美股', {
    store, notify, trust, symbols: ['DEMO'], load: () => history(), timeoutMs: 10,
    environment: () => ({ signal_allowed: true, market_status: 'risk_on' }),
    quantify: () => new Promise(() => {}),
  })).rejects.toThrow('timed out');
  expect(notify).not.toHaveBeenCalled();
  expect(rows('SELECT * FROM candidate_runs')).toHaveLength(2);
});

it('G06 only an authenticated commander may waive a listed risk on the exact immutable candidate', async () => {
  const request = candidate({ win_rate: 0.38, sharpe: 1.4, max_drawdown: 0.09 });
  const decision = reviewCandidate(request, trust);
  expect(decision.reason).toBe('low_win_rate');
  const exception = override(decision, 'commander', [decision.reason]);
  const receiver = jest.fn(() => {
    const [record] = rows('SELECT * FROM gate_decisions d JOIN gate_actions a ON d.id=a.decision_id');
    expect(JSON.parse(record.evidence)).toMatchObject({ original: decision.original, exception });
    expect(record.status).toBe('needs_review');
    return 'receipt';
  });
  const options = { store, trust, receiver, paused: active };
  for (const invalid of [undefined, { role: 'commander' }, signed(exception.payload, 'dev-commander'),
    signed({ ...exception.payload, key: 'another' }), signed({ ...exception.payload, reason: '' }),
    signed({ ...exception.payload, evidenceDigest: 'different' }), signed({ ...exception.payload, expiresAt: date(-1) })]) {
    expect((await dispatchCandidate({ ...request, exception: invalid }, options)).status).toBe('blocked');
  }
  const approved = { ...request, exception };
  expect((await dispatchCandidate(approved, { ...options, trust: {} })).status).toBe('blocked');
  expect(receiver).not.toHaveBeenCalled();
  const stored = { runId: request.run.run_id, candidateId: request.signal.candidate_id, exception };
  const runtime = { store, trust, notify: receiver, paused: active };
  expect((await dispatchStoredCandidate(stored, runtime)).status).toBe('completed');
  expect((await dispatchStoredCandidate(stored, runtime)).reason).toBe('already_claimed');
  expect(receiver).toHaveBeenCalledTimes(1);
});

it('G07 failed storage rolls back before dispatch, a lost receipt is held for manual review', async () => {
  const request = candidate();
  const receiver = jest.fn(() => { throw new Error('receipt lost'); });
  const options = { store, trust, receiver, paused: active };
  await expect(dispatchCandidate(request, { ...options, store: path.join(temp, 'absent', 'db') })).rejects.toThrow();
  await dispatchCandidate(request, { ...options, paused: () => true });
  rows("CREATE TRIGGER abort_claim BEFORE INSERT ON gate_actions BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await expect(dispatchCandidate(request, options)).rejects.toThrow();
  expect(rows('SELECT * FROM gate_decisions')).toHaveLength(1);
  expect(receiver).not.toHaveBeenCalled();
  rows('DROP TRIGGER abort_claim');
  const held = await dispatchCandidate(request, options);
  expect(held.status).toBe('needs_review');
  expect((await dispatchCandidate(request, options)).reason).toBe('already_claimed');
  expect(receiver).toHaveBeenCalledTimes(1);
  expect(rows('SELECT status,receipt FROM gate_actions')).toEqual([{ status: 'needs_review', receipt: null }]);
  const mismatched = () => ({ key: 'other', receipt: 'other-receipt' });
  expect((await reconcileAction(held.key, { store, lookup: mismatched })).status).toBe('needs_review');
  const lookup = jest.fn((key: string) => ({ key, receipt: 'received' }));
  expect((await reconcileAction(held.key, { store, lookup })).status).toBe('completed');
  expect((await reconcileAction(held.key, { store, lookup })).receipt).toBe('received');
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(receiver).toHaveBeenCalledTimes(1);
});

it('G08 learning is independent, hypotheses cannot change a current signal or override its review', async () => {
  const versions = [{ version_id: 'v1', params: { ma_short: 5, ma_long: 20 } }];
  const proposed = planLearning([{ ...metrics, score: 0, verdict: 'discard' }], [], versions);
  expect(proposed.hypotheses[0].new_params.ma_long).not.toBe(20);
  expect(versions[0].params.ma_long).toBe(20);
  expect(evaluateRisk(proposed.hypotheses[0]).result).toBe('fail');
  const notify = jest.fn(() => 'receipt');
  const learning = jest.fn(() => new Promise(() => {}));
  const output = await runOpen('美股', {
    store, notify, trust, symbols: ['DEMO', 'NVDA'], load: () => history(), learning,
    environment: () => ({ signal_allowed: true, market_status: 'risk_on' }),
    quantify: data,
    backtest: (_symbol: string, _bars: unknown[], signal: object) => ({ ...subject.parse(signal), ...metrics }),
  });
  expect(output.outcomes.map((r: any) => r.status)).toEqual(['completed', 'blocked']);
  const [evidence] = rows('SELECT evidence FROM candidate_runs');
  const [allowed, rejected] = JSON.parse(evidence.evidence);
  const confirmation = { runId: output.run.run_id, candidateId: rejected.signal.candidate_id,
    exception: { accountWarningConfirmed: true, ...allowed.evaluation } };
  expect((await dispatchStoredCandidate(confirmation, { store, trust, notify })).status).toBe('blocked');
  expect(learning).not.toHaveBeenCalled();
  expect(notify.mock.calls).toEqual([
    ['signal', expect.objectContaining({ scope: 'paper', symbol: 'DEMO' })],
    ['open', expect.objectContaining({ signals: [
      expect.objectContaining({ verdict: '仅供研究' }), expect.objectContaining({ verdict: '仅供研究' }),
    ] })],
  ]);
});

it('G08 the independent job reads the evaluator history and writes only future proposals', async () => {
  const historyFile = path.join(temp, 'history.db');
  transaction(historyFile, [
    { sql: 'CREATE TABLE evaluation_results (eval_id PRIMARY KEY, strategy_version_id, run_id, symbol, market, sharpe, win_rate, max_drawdown, annual_return, score, verdict, reasons, timestamp)' },
    { sql: 'CREATE TABLE strategy_versions (version_id, params, created_at)' },
    { sql: 'CREATE TABLE learning_actions (action_id PRIMARY KEY, base_version_id, action_type, new_params, hypothesis, confidence, created_at)' },
  ]);
  const request = candidate({ sharpe: -1 });
  recordEvaluations([request.evaluation], [], historyFile);
  const run = await runOpen('美股', {
    store, trust, notify: jest.fn(() => 'receipt'), scope: 'paper', paused: active,
    environment: () => ({ signal_allowed: true, market_status: 'risk_on' }),
    symbols: ['DEMO'], load: () => history(-0.005, 0.05, 0),
  });
  expect(run.run.run_id).not.toBe(request.run.run_id);
  const result = learnFromHistory(historyFile, store);
  expect(result.stats.total).toBe(2);
  expect(result.stats.discard).toBe(2);
  expect(result.hypotheses.length).toBeGreaterThan(0);
  expect(transaction(historyFile, [{ sql: 'SELECT action_id FROM learning_actions' }])[0].rows)
    .toHaveLength(result.hypotheses.length);
  expect(loadCandidate(request.run.run_id, request.signal.candidate_id, store)).toEqual(request);
  expect(reviewCandidate(request, trust).reason).toBe('discard');
});

const target = {
  commit: 'a'.repeat(40), buildId: 'fixture-1', artifactDigest: 'b'.repeat(64),
  environment: 'isolated', policyVersion: POLICY,
};
function report(failing: string[] = []) {
  return {
    ...target, completedAt: date(),
    checks: ['typecheck', 'build', 'lint', 'agents', 'unit', 'postgres', 'redis'].map(name => ({
      name, status: failing.includes(name) ? 'failed' : 'passed', total: 1,
      failed: failing.includes(name) ? 1 : 0, skipped: 0,
    })),
  };
}
function permit(failing: string[] = []) {
  return signed(testEvidence(report(failing), trust.identities['test-agent'].principal));
}

it('G09 dev_sync and direct reload reject missing, stale, incomplete, skipped and mismatched reports', async () => {
  const receiver = jest.fn();
  const options = { store, trust, target, receiver, paused: active };
  const good = permit();
  const { checks } = good.payload.report;
  const withReport = (change: object) => signed({ ...good.payload, report: { ...good.payload.report, ...change } });
  for (const test of [undefined, { role: 'test-agent', passed: true }, permit(['lint']),
    signed(good.payload, 'commander'), signed({ ...good.payload, expiresAt: date(-100) }),
    withReport({ commit: 'c'.repeat(40) }), withReport({ buildId: 'elsewhere' }),
    withReport({ artifactDigest: 'e'.repeat(64) }), withReport({ environment: 'another' }),
    withReport({ completedAt: date(-3601000) }), withReport({ checks: [] }), withReport({ checks: checks.slice(1) }),
    withReport({ checks: [...checks, checks[0]] }), withReport({ checks: [{ ...checks[0], total: 0 }, ...checks.slice(1)] }),
    withReport({ checks: [{ ...checks[0], failed: 1 }, ...checks.slice(1)] }),
    withReport({ checks: [{ ...checks[0], status: 'skipped', skipped: 1 }, ...checks.slice(1)] })]) {
    const request = { test, workflow: 'dev_sync' };
    expect((await handle(request, options)).status).toBe('blocked');
    expect((await requestReload(request, options)).status).toBe('blocked');
  }
  expect((await requestReload({ test: good, trust, target }, { ...options, trust: {} })).status).toBe('blocked');
  expect((await requestReload({ test: good, target }, { ...options, target: {} })).status).toBe('blocked');
  expect(receiver).not.toHaveBeenCalled();
  expect(rows('SELECT * FROM gate_actions')).toHaveLength(0);
}, 15000);

it('G10 two independent workers and a restart create four local audit entries just once', async () => {
  const artifact = path.join(temp, 'fixture.bin');
  const trustFile = path.join(temp, 'public.json');
  fs.writeFileSync(artifact, 'isolated-build');
  fs.writeFileSync(trustFile, JSON.stringify(trust));
  const artifactDigest = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
  const test = signed(testEvidence({ ...report(), artifactDigest }, trust.identities['test-agent'].principal));
  fs.writeFileSync(path.join(temp, 'permit.json'), JSON.stringify({ workflow: 'dev_sync', test }));
  const env = {
    PATH: process.env.PATH, GITHUB_SHA: target.commit, MP_BUILD_ID: target.buildId,
    MP_DEPLOY_ENVIRONMENT: target.environment, MP_MEMORY_STORE_PATH: store,
    MP_DEPLOY_ARTIFACT: artifact, MP_GATE_TRUST_FILE: trustFile,
  };
  const script = [
    'const request = JSON.parse(require("node:fs").readFileSync("permit.json", "utf8"));',
    'require(process.argv[1])[process.argv[2]](request).then(r => console.log(JSON.stringify(r)));',
  ].join('\n');
  const worker = async (viaRouter: boolean) => {
    const file = viaRouter ? require.resolve('../agents/harness/routing-policy/routing-policy') :
      require.resolve('../agents/harness/hooks/deploy-hook');
    const args = ['-e', script, file, viaRouter ? 'handle' : 'requestReload'];
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: temp, env, timeout: 10000 });
    return JSON.parse(stdout);
  };
  const outcomes = await Promise.all([worker(true), worker(false)]);
  expect(outcomes.map(o => o.status).sort()).toEqual(['blocked', 'completed']);
  expect((await worker(false)).reason).toBe('already_claimed');
  fs.appendFileSync(artifact, 'changed');
  expect((await worker(true)).reason).toBe('stale_or_mismatched_report');
  expect(rows('SELECT COUNT(DISTINCT log_id) AS n FROM audit_log')).toEqual([{ n: 4 }]);
  expect(rows('SELECT status FROM gate_actions')).toEqual([{ status: 'completed' }]);
}, 15000);

it('G11 dev-commander waiver binds the exact failed test evidence and cannot hide other failures', async () => {
  const receiver = jest.fn(() => 'receipt');
  const options = { store, trust, target, receiver, paused: active };
  const test = permit(['lint']);
  const decision = reviewBuild({ test }, target, trust);
  const exception = override(decision, 'dev-commander', ['lint']);
  const mixed = permit(['lint', 'build']);
  const mixedWaiver = override(reviewBuild({ test: mixed }, target, trust), 'dev-commander', ['build', 'lint']);
  for (const invalid of [
    { exception }, { test, exception: { role: 'dev-commander' } }, { test: mixed, exception },
    { test: mixed, exception: mixedWaiver }, { test, exception: signed(exception.payload, 'commander') },
    { test, exception: signed({ ...exception.payload, failures: [] }) },
    { test, exception: signed({ ...exception.payload, evidenceDigest: 'other' }) },
  ]) expect((await requestReload(invalid, options)).status).toBe('blocked');
  expect(receiver).not.toHaveBeenCalled();
  expect((await requestReload({ test, exception }, options)).status).toBe('completed');
  expect(receiver).toHaveBeenCalledTimes(1);
  const [record] = rows('SELECT evidence FROM gate_decisions d JOIN gate_actions a ON d.id=a.decision_id');
  expect(JSON.parse(record.evidence)).toMatchObject({ original: test, exception, failures: ['lint'] });
});

it('G12 pause, interruption and lost reload receipts cannot release a consumed permit', async () => {
  const receiver = jest.fn(() => undefined);
  const options = { store, trust, target, receiver, paused: active };
  const request = { test: permit() };
  expect((await requestReload(request, { ...options, paused: () => true })).reason).toBe('paused');
  expect(rows('SELECT * FROM gate_actions')).toHaveLength(0);
  const paused = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
  expect((await requestReload(request, { ...options, paused })).status).toBe('needs_review');
  expect((await requestReload(request, options)).reason).toBe('already_claimed');
  expect(receiver).not.toHaveBeenCalled();
  const another = { ...target, buildId: 'fixture-2' };
  const next = { test: signed(testEvidence({ ...report(), ...another }, trust.identities['test-agent'].principal)) };
  expect((await requestReload(next, { ...options, target: another })).status).toBe('needs_review');
  expect((await requestReload(next, { ...options, target: another })).reason).toBe('already_claimed');
  expect(receiver).toHaveBeenCalledTimes(1);
  expect(rows('SELECT COUNT(*) AS n FROM gate_actions WHERE receipt IS NULL')).toEqual([{ n: 2 }]);

  // The local hook writes its targets in one transaction. Interrupt target 3.
  rows('CREATE TABLE audit_log (log_id PRIMARY KEY, event_type, agent_id, input_summary, output_summary, version, operator, timestamp)');
  rows("CREATE TRIGGER fail_target BEFORE INSERT ON audit_log WHEN NEW.input_summary='risk-agent reload' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  const third = { ...target, buildId: 'fixture-3' };
  const failed = { test: signed(testEvidence({ ...report(), ...third }, trust.identities['test-agent'].principal)) };
  const runtime = { store, trust, target: third, paused: active };
  const held = await requestReload(failed, runtime);
  expect(held.status).toBe('needs_review');
  expect(rows('SELECT * FROM audit_log')).toEqual([]);
  rows('DROP TRIGGER fail_target');
  expect((await requestReload(failed, runtime)).reason).toBe('already_claimed');
  expect((await reconcileAction(held.key, { store })).status).toBe('needs_review');
  expect(rows('SELECT * FROM audit_log')).toEqual([]);
});
