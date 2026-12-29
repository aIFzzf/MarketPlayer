import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

const { assembleArtifact, summarize, requiredSuites, requireEnvironment } = require('../scripts/verify-phase1.cjs');
const project = path.resolve(__dirname, '..');

function results() {
  const testResults = (requiredSuites as string[]).map(name => ({
    name: path.join(project, name), status: 'passed', assertionResults: [{ status: 'passed' }],
  }));
  return { success: true, testResults, numPassedTests: testResults.length, numTotalTests: testResults.length };
}

it('Q06 refuses missing services before starting the build', () => {
  expect(() => requireEnvironment({ MP_TEST_POSTGRES_URL: 'db' })).toThrow('MP_TEST_REDIS_SOCKET');
  expect(() => requireEnvironment({ MP_TEST_REDIS_SOCKET: 'socket' })).toThrow('MP_TEST_POSTGRES_URL');
  expect(() => execFileSync(process.execPath, ['scripts/verify-phase1.cjs'], {
    cwd: project,
    env: {
      ...process.env,
      MP_TEST_POSTGRES_URL: process.env.MP_TEST_POSTGRES_URL || 'postgres://test',
      MP_TEST_REDIS_SOCKET: '',
    },
    stdio: 'pipe',
  })).toThrow('MP_TEST_REDIS_SOCKET');
});

it('Q06 counts only actual passing assertions in all four required test groups', () => {
  const ok = results();
  expect(summarize(ok, []).map((c: {name: string}) => c.name)).toEqual(['agents','unit','postgres','redis']);
  expect(() => summarize({}, [])).toThrow();
  expect(() => summarize({ ...ok, numTotalTests: 100 }, [])).toThrow('Inconsistent');
  expect(() => summarize(ok, ['tests/new-feature.test.ts'])).toThrow('Missing suites');
  for (const suite of ok.testResults) {
    const shortened = ok.testResults.filter(s => s !== suite);
    expect(() => summarize({ ...ok, testResults: shortened }, [])).toThrow('Missing suites');
    for (const assertions of [[], [{ status: 'failed' }], [{ status: 'pending' }], [{ status: 'todo' }]]) {
      const incomplete = [...shortened, { ...suite, assertionResults: assertions }];
      expect(() => summarize({ ...ok, testResults: incomplete }, [])).toThrow('Invalid suite');
    }
  }
});

describe('Q04/Q06 release archive', () => {
  let fixture: string;
  let archive: string;
  const entry = 'agents/harness/trigger-engine/daily-trigger.js';
  const resources = [
    'package.json', 'package-lock.json', 'config/system.config.js', 'config/strategy-config.json', entry,
    'agents/harness/permissions.json', 'agents/harness/utils/sqlite.py', 'public/trade.html',
    'prompts/analyze_news.md', 'scripts/akshare_service.py', 'agents/strategy-backtester/vectorized/main.py',
  ];
  const outputs = {
    'dist/index.js': 'exports.bootstrap = () => {};',
    'dist/db/migrations/runner.js': 'exports.runMigrations = () => {};',
    'dist/mcp/server.js': 'exports.startMCPServer = () => {};',
    'dist/services/research/lab.py': 'pass',
  };
  const source = (file: string) => file.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts');
  const history = ['agents/fin-chain/risk-agent/output.json', 'agents/harness/routing-policy/state.json',
    'agents/fin-chain/risk-agent/alerts.json', 'data/cache/sample.json', 'memory-store.db'];
  const tracked = [...resources, ...Object.keys(outputs).map(source), ...history];
  function write(file: string, text: string) {
    const target = path.join(fixture, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  beforeEach(() => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-release-test-'));
    archive = path.join(fixture, 'release.tar.gz');
    for (const file of [...resources, ...history]) write(file, '{}');
    for (const [file, js] of Object.entries(outputs)) {
      write(file, js);
      write(source(file), js);
    }
    const build = ['mkdir -p dist/db/migrations dist/mcp dist/services/research',
      ...Object.keys(outputs).map(file => 'cp ' + source(file) + ' ' + file)].join(' && ');
    write('package.json', JSON.stringify({ name: 'release-fixture', scripts: { build } }));
    write(entry, "require('../../../config/system.config.js');");
  });
  afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

  it('includes tested outputs and tracked runtime assets only, even with stale dist and ignored inputs', () => {
    write('dist/retired.js', 'throw Error("old");');
    write('public/ignored.js', 'local data');
    write('config/local.json', 'local config');
    write('src/ignored.ts', 'ignored source');
    const expected = [...resources, ...Object.keys(outputs)].sort();
    expect(assembleArtifact(fixture, tracked, archive)).toEqual(expected);
    const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
    expect(members.sort()).toEqual(expected);
    expect(fs.readFileSync(path.join(fixture, 'dist/retired.js'), 'utf8')).toContain('old');
  });

  it('does not publish a stale tested file or silently load missing configuration from the checkout', () => {
    write('dist/index.js', 'exports.bootstrap = null;');
    expect(() => assembleArtifact(fixture, tracked, archive)).toThrow('Build output differs');
    write('dist/index.js', outputs['dist/index.js']);
    const incomplete = tracked.filter(file => file !== 'config/system.config.js');
    expect(() => assembleArtifact(fixture, incomplete, archive)).toThrow(/Cannot find module .*system\.config/);
    const missingHelper = tracked.filter(file => !file.endsWith('/sqlite.py'));
    expect(() => assembleArtifact(fixture, missingHelper, archive)).toThrow('Missing runtime helper: agents/harness/utils/sqlite.py');
    expect(fs.existsSync(archive)).toBe(false);
  });

  it('blocks a side effect while importing the extracted Node entrypoints', () => {
    write(entry, 'setInterval(() => {}, 1000);');
    expect(() => assembleArtifact(fixture, tracked, archive)).toThrow('Import side effect: setInterval');
    expect(fs.existsSync(archive)).toBe(false);
  });
});
