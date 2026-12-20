import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const { route, workflows } = require('../agents/harness/routing-policy/routing-policy');
const legacy = require('../agents/fin-chain/routing-policy/routing-policy');
const { validateTransition } = require('../agents/harness/state-machine');
const { transaction } = require('../agents/harness/utils/sqlite');
const root = path.resolve(__dirname, '..');
const scripts = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'agents/*.js'],
  { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean).map(name => path.join(root, name));

let temp: string;
let store: string;
beforeEach(() => {
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  temp = fs.mkdtempSync(path.join(root, 'tmp/agent-smoke-'));
  store = path.join(temp, 'test.db');
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

it('Q01 checks every managed JS entrypoint and rejects an invalid control', () => {
  expect(scripts).toContain(path.join(root, 'agents/harness/state-machine.js'));
  for (const file of scripts) execFileSync(process.execPath, ['--check', file], { cwd: temp });
  const control = path.join(temp, 'invalid.js');
  fs.writeFileSync(control, 'function malformed( {');
  expect(() => execFileSync(process.execPath, ['--check', control], { cwd: temp, stdio: 'pipe' })).toThrow();
}, 30000);

it('Q02 importing Agent modules cannot start processes, schedules, storage or notifications', () => {
  const smoke = [
    "const fs = require('node:fs'); const cp = require('node:child_process');",
    "const unexpected = what => () => { throw new Error('Import side effect: ' + what); };",
    "for (const k of ['writeFileSync','appendFileSync','mkdirSync','createWriteStream']) fs[k] = unexpected(k);",
    "for (const k of ['spawn','spawnSync','fork','exec','execSync','execFile','execFileSync']) cp[k] = unexpected(k);",
    "for (const k of ['setTimeout','setInterval','fetch']) global[k] = unexpected(k);",
    "require('node:net').Socket.prototype.connect = unexpected('network');",
    "process.exit = unexpected('exit');",
    "const load = require('node:module')._load;",
    "require('node:module')._load = function(name, ...args) {",
    "  if (name === 'pg') return { Pool: class { constructor() { throw Error('database'); } } };",
    "  if (name === process.env.MISSING_DEP) throw Error('Missing dependency ' + name);",
    "  return load.call(this, name, ...args);",
    "};",
    "for (const file of process.argv.slice(1)) require(file);",
  ].join('\n');
  const env = { PATH: process.env.PATH, MP_MEMORY_STORE_PATH: store };
  expect(execFileSync(process.execPath, ['-e', smoke, ...scripts], { cwd: temp, env, timeout: 8000, encoding: 'utf8' })).toBe('');
  expect(fs.readdirSync(temp)).toEqual([]);
  expect(validateTransition('signal', 'risk_review_pending', 'approved')).toEqual({ valid: true });
  expect(validateTransition('signal', 'risk_review_pending', 'notified').valid).toBe(false);
  expect(() => execFileSync(process.execPath, ['-e', smoke, path.join(root, 'agents/harness/trigger-engine/daily-trigger.js')],
    { cwd: temp, env: { ...env, MISSING_DEP: 'zod' }, stdio: 'pipe' })).toThrow('Missing dependency zod');
});

it('Q03 neither router claims a missing, unknown or explicitly disabled workflow', () => {
  for (const router of [route, legacy.route]) {
    for (const workflow of [undefined, '', 'unknown', 'toString']) {
      expect(router({ workflow }, { store })).toMatchObject({ decision: 'reject', reason: 'unknown_workflow' });
    }
    for (const workflow of ['scan_portfolio', 'weekly_value']) {
      expect(router({ workflow }, { store })).toMatchObject({ decision: 'disabled' });
    }
  }
  expect(fs.existsSync(store)).toBe(false);
  expect(require('../agents/harness/trigger-engine/scan-portfolio').main().decision).toBe('disabled');
  expect(require('../agents/harness/trigger-engine/weekly-review').main().decision).toBe('disabled');
});

it('Q03 routers share prerequisites, preserve hourly/daily windows, and never grant execution', () => {
  const now = new Date('2031-04-07T12:00:00Z');
  const run = { workflow: 'short_line', market: '美股' };
  expect(Object.keys(workflows)).toContain('scan_events');
  for (const router of [route, legacy.route]) {
    const planned = router(run, { store, now });
    expect(planned).toMatchObject({ decision: 'pending_gate', gate: 'risk-agent', blocking: true });
    expect(planned.chain).not.toContain('fin-commander');
    expect(router(run, { store, now }).decision).toBe('skip');
    expect(router({ workflow: 'dev_sync' }, { store }).decision).toBe('pending_gate');
    expect(router({ workflow: 'learning' }, { store, now }).execution).toBe('async');
    expect(router({ workflow: 'long_value' }, { store, now }).researchOnly).toBe(true);
  }
  const hour = new Date(now.getTime() + 3600000);
  expect(route(run, { store, now: hour }).decision).toBe('pending_gate');
  expect(legacy.route(run, { store, now: hour }).decision).toBe('skip');
  expect(transaction(store, [{ sql: 'SELECT COUNT(*) AS n FROM workflow_claims' }])[0].rows[0].n).toBe(7);
});
