'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { checkAgents, checkMigrations } = require('./check-manifests.cjs');
const { testEvidence } = require('../agents/harness/gates/test-agent');
const { POLICY } = require('../agents/harness/gates/policy');

const root = path.resolve(__dirname, '..');
const requiredSuites = [
  'tests/agent-entrypoints.test.ts', 'tests/agent-gates.test.ts', 'tests/migrations.test.ts',
  'tests/pre-market-db.test.ts', 'tests/exit-db.test.ts', 'tests/orders-db.test.ts',
  'tests/order-poll-db.test.ts', 'tests/order-migration-db.test.ts', 'tests/preview-store.test.ts', 'tests/trade-ui.test.ts',
];
function requireEnvironment(env) {
  for (const name of ['MP_TEST_POSTGRES_URL', 'MP_TEST_REDIS_SOCKET']) {
    if (!env[name]?.trim()) throw new Error(`${name} is required for phase 1 verification`);
  }
}

function passed(name, total) {
  if (!Number.isSafeInteger(total) || total < 1) throw new Error(`Missing or empty check: ${name}`);
  return { name, status: 'passed', total, failed: 0, skipped: 0 };
}

// Only complete results count. A suite can "pass" when an integration test or
// its entire describe block is skipped, even with --ci.
function summarize(jest, tracked, project = root) {
  if (!jest?.success || !jest.testResults?.length || jest.numFailedTestSuites || jest.numPendingTestSuites ||
      jest.numFailedTests || jest.numTodoTests || jest.numPendingTests) throw new Error('Incomplete Jest run');
  const expected = new Set([...requiredSuites, ...tracked.filter(f => /^(tests|src)\/.*\.(spec|test)\.ts$/.test(f))]);
  const counts = { agents: 0, unit: 0, postgres: 0, redis: 0 };
  const seen = new Set();
  for (const suite of jest.testResults) {
    const file = path.relative(project, suite.name).split(path.sep).join('/');
    if (seen.has(file) || suite.status !== 'passed' || !suite.assertionResults.length ||
        !suite.assertionResults.every(test => test.status === 'passed')) throw new Error(`Invalid suite: ${file}`);
    seen.add(file);
    expected.delete(file);
    const key = file === 'tests/preview-store.test.ts' ? 'redis'
      : file.endsWith('-db.test.ts') || file === 'tests/migrations.test.ts' ? 'postgres'
      : file.startsWith('tests/agent-') ? 'agents' : 'unit';
    counts[key] += suite.assertionResults.length;
  }
  if (expected.size) throw new Error(`Missing suites: ${[...expected].join(', ')}`);
  if (jest.numTotalTests !== jest.numPassedTests || jest.numPassedTests !== Object.values(counts).reduce((a,b) => a+b, 0)) {
    throw new Error('Inconsistent Jest totals');
  }
  return Object.entries(counts).map(([group, count]) => passed(group, count));
}

// Deliberately exclude Agent snapshots, routing state, alerts, caches, user
// data and local configuration. npm dependencies are installed from the lock.
const assets = [
  /^package(?:-lock)?\.json$/,
  /^config\/(?:system\.config\.js|strategy-config\.json)$/,
  /^public\/.*\.(?:html|css|[cm]?js|svg|png|woff2?)$/,
  /^prompts\/[^/]+\.md$/,
  /^electron\/(?:main\.js|splash\.html)$/,
  /^agents\/.*\.(?:[cm]?js|ts|py)$/,
  /^agents\/harness\/permissions\.json$/,
  /^scripts\/akshare_service\.py$/,
];

function regularFiles(dir) {
  return readdirSync(dir, { recursive: true }).filter(file => {
    const stat = lstatSync(path.join(dir, file));
    if (!stat.isDirectory() && !stat.isFile()) throw new Error('Unexpected release entry: ' + file);
    return stat.isFile();
  }).sort();
}

// Runs in a clean Node subprocess. Load the real package dependencies, replacing
// only constructors that normally open queues, log files or client timers.
function checkImports() {
  const { EventEmitter } = require('node:events');
  const Module = require('node:module');
  const fs = require('node:fs');
  const net = require('node:net');
  const cp = require('node:child_process');
  const deny = name => () => { throw new Error('Import side effect: ' + name); };
  for (const key of ['spawn', 'spawnSync', 'fork', 'exec', 'execSync', 'execFile', 'execFileSync']) cp[key] = deny(key);
  for (const key of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'createWriteStream']) fs[key] = deny(key);
  for (const key of ['setTimeout', 'setInterval', 'fetch']) global[key] = deny(key);
  net.Socket.prototype.connect = deny('connect');
  net.Server.prototype.listen = deny('listen');
  process.exit = deny('exit');
  const load = Module._load;
  Module._load = function (request, ...args) {
    const mod = load.call(this, request, ...args);
    if (request === 'discord.js') return { ...mod, Client: EventEmitter };
    if (request === 'bullmq') return { ...mod, Queue: EventEmitter, Worker: EventEmitter };
    if (request === 'winston') return { ...mod, transports: { ...mod.transports, File: mod.transports.Console } };
    return mod;
  };
  for (const file of process.argv.slice(1)) require('./' + file);
  // These helpers are opened lazily. Verify their paths without starting them.
  for (const file of ['agents/harness/utils/sqlite.py', 'agents/strategy-backtester/vectorized/main.py',
    'dist/services/research/lab.py', 'scripts/akshare_service.py']) {
    if (!fs.existsSync(file)) throw new Error('Missing runtime helper: ' + file);
  }
  if (typeof require('./dist/index.js').bootstrap !== 'function' ||
      typeof require('./dist/mcp/server.js').startMCPServer !== 'function' ||
      typeof require('./dist/db/migrations/runner.js').runMigrations !== 'function') throw new Error('Missing runtime exports');
}

function assembleArtifact(project, tracked, artifact) {
  const temp = mkdtempSync(path.join(path.dirname(artifact), '.mp-release-'));
  const build = path.join(temp, 'build');
  const unpacked = path.join(temp, 'unpacked');
  const archive = path.join(temp, 'candidate.tar.gz');
  const dependencies = path.join(project, 'node_modules');
  try {
    const resources = tracked.filter(file => assets.some(pattern => pattern.test(file)));
    const sources = tracked.filter(file => file === 'tsconfig.json' || file.startsWith('src/'));
    for (const file of [...resources, ...sources]) {
      const input = path.join(project, file);
      if (!lstatSync(input).isFile()) throw new Error('Expected regular tracked file: ' + file);
      const output = path.join(build, file);
      mkdirSync(path.dirname(output), { recursive: true });
      copyFileSync(input, output);
    }

    // A second build from tracked source alone is independent of ignored inputs
    // and prior dist files. Compare its output with what the tests actually saw.
    symlinkSync(dependencies, path.join(build, 'node_modules'), 'dir');
    execFileSync('npm', ['run', '--silent', 'build'], {
      cwd: build, env: { PATH: process.env.PATH, NODE_ENV: 'test' }, stdio: 'inherit',
    });
    const emitted = regularFiles(path.join(build, 'dist')).map(file => 'dist/' + file);
    const files = [...resources, ...emitted].sort();
    for (const file of files) {
      const tested = path.join(project, file);
      if (!lstatSync(tested).isFile() || !readFileSync(tested).equals(readFileSync(path.join(build, file)))) {
        throw new Error('Build output differs from tested file: ' + file);
      }
    }
    execFileSync('tar', ['-czf', archive, '--null', '-T', '-'], {
      cwd: build, input: [...files, ''].join('\0'), env: { PATH: process.env.PATH, COPYFILE_DISABLE: '1' },
    });
    mkdirSync(unpacked);
    execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
    if (JSON.stringify(regularFiles(unpacked)) !== JSON.stringify(files)) throw new Error('Release file list mismatch');
    for (const file of files) {
      if (!readFileSync(path.join(build, file)).equals(readFileSync(path.join(unpacked, file)))) {
        throw new Error('Unpacked file mismatch: ' + file);
      }
    }
    const entries = resources.filter(file => /^agents\/.*\.[cm]?js$/.test(file));
    if (!entries.length) throw new Error('No Agent entrypoints in release');
    execFileSync(process.execPath, ['-e', '(' + checkImports.toString() + ')()', ...entries], {
      cwd: unpacked, timeout: 30000, stdio: 'pipe',
      env: {
        NODE_PATH: dependencies, NODE_ENV: 'test', LOG_LEVEL: 'error',
        DATABASE_URL: 'postgresql://localhost:1/fixture', REDIS_URL: 'redis://localhost:1',
        DISCORD_BOT_TOKEN: 'fixture', DISCORD_CLIENT_ID: 'fixture', JWT_SECRET: '0'.repeat(32),
        ENCRYPTION_IV: '0'.repeat(32), ENCRYPTION_KEY: '0'.repeat(64),
      },
    });
    renameSync(archive, artifact);
    return files;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trimEnd();
function verify(env = process.env) {
  requireEnvironment(env);
  const commit = git('rev-parse', 'HEAD');
  if (env.GITHUB_SHA && env.GITHUB_SHA !== commit) throw new Error('Checkout does not match this CI job');
  const clean = () => {
    if (git('status', '--porcelain', '--untracked-files=normal')) throw new Error('Verification requires a clean checkout');
  };
  clean();
  const dir = env.MP_VERIFY_DIR ? path.resolve(env.MP_VERIFY_DIR) : mkdtempSync(path.join(tmpdir(), 'mp-verification-'));
  mkdirSync(dir, { recursive: true });
  const reportFile = path.join(dir, 'phase1.json');
  rmSync(reportFile, { force: true });
  const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
  const run = (tool, args) => execFileSync(tool, args, { cwd: root, stdio: 'inherit', env: {
    ...env, NODE_ENV: 'test', DATABASE_URL: env.MP_TEST_POSTGRES_URL,
  } });
  run(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit']);
  run('npm', ['run', 'build']);
  const migrations = checkMigrations(root);
  const agents = checkAgents(root);
  console.log(`Verified ${agents.length} Agent scripts and ${migrations.length} migrations on ${process.version}`);
  run('npm', ['run', 'lint']);
  const file = path.join(dir, 'jest.json');
  rmSync(file, { force: true });
  let checks;
  try {
    run(process.execPath, [require.resolve('jest/bin/jest'), '--runInBand', '--ci', '--silent', '--no-verbose',
      '--json', '--outputFile', file]);
    checks = summarize(JSON.parse(readFileSync(file, 'utf8')), tracked);
  } finally {
    rmSync(file, { force: true });
  }
  clean();
  if (git('rev-parse', 'HEAD') !== commit) throw new Error('Checkout changed during verification');
  const artifact = path.join(dir, 'marketplayer.tar.gz');
  const files = assembleArtifact(root, tracked, artifact);
  clean();
  if (git('rev-parse', 'HEAD') !== commit) throw new Error('Checkout changed during packaging');
  console.log(`Verified ${files.length} unpacked release files and imported Node entrypoints`);
  const report = {
    commit, buildId: env.MP_BUILD_ID || env.GITHUB_RUN_ID || `local-${Date.now()}`,
    artifactDigest: createHash('sha256').update(readFileSync(artifact)).digest('hex'),
    environment: env.MP_DEPLOY_ENVIRONMENT || 'verification', policyVersion: POLICY, completedAt: new Date().toISOString(),
    checks: [passed('typecheck', 1), passed('build', 1), passed('lint', 1),
      passed('agent-syntax', agents.length), passed('migrations', migrations.length), ...checks],
  };
  // Validation is shared with test-agent. No trusted signing key is present in a PR job.
  testEvidence(report, 'ci');
  writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(`Unsigned verification report: ${reportFile}`);
  return report;
}

module.exports = { requiredSuites, requireEnvironment, summarize, assembleArtifact };
if (require.main === module) verify();
