'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

function gitFiles(root, dir) {
  return execFileSync('git', ['ls-files', '-z', '--', dir], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean);
}

function checkAgents(root, files = gitFiles(root, 'agents/')) {
  const scripts = files.filter(file => /^agents\/.*\.[cm]?js$/i.test(file));
  if (!scripts.length) throw new Error('No tracked Agent scripts found');
  const failures = [];
  for (const file of scripts) {
    const result = spawnSync(process.execPath, ['--check', file], { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) failures.push(`${file}\n${result.error || result.stderr || result.stdout}`);
  }
  if (failures.length) throw new Error(failures.join('\n'));
  return scripts;
}

// Read the two literal lists without importing app config, connecting to a
// database, or running code from the compiled artifact under inspection.
function readManifest(filename) {
  const ts = require('typescript');
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest);
  const lists = [];
  function visit(node) {
    let value;
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'migrationFiles') value = node.initializer;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.left.getText(source) === 'exports.migrationFiles') value = node.right;
    if (value && ts.isAsExpression(value)) value = value.expression;
    if (value && ts.isArrayLiteralExpression(value) && value.elements.every(ts.isStringLiteral)) {
      lists.push(value.elements.map(item => item.text));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (lists.length !== 1 || !lists[0].length || source.parseDiagnostics.length) {
    throw new Error(`Invalid migrationFiles manifest in ${filename}`);
  }
  return lists[0];
}

function checkMigrations(root, files = gitFiles(root, 'src/db/migrations/')) {
  const source = path.join(root, 'src/db/migrations');
  const dist = path.join(root, 'dist/db/migrations');
  const sqlFiles = dir => readdirSync(dir, { recursive: true }).filter(file => /\.sql$/i.test(file)).sort();
  const tracked = files.filter(file => /^src\/db\/migrations\/.*\.sql$/i.test(file))
    .map(file => file.slice('src/db/migrations/'.length)).sort();
  if (!tracked.length) throw new Error('No tracked SQL migrations found');
  for (const [i, file] of tracked.entries()) {
    if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(file) || Number.parseInt(file, 10) !== i + 1) {
      throw new Error(`Missing, duplicate or invalid migration number at ${file}, expected ${i + 1}`);
    }
  }
  for (const [name, list] of [
    ['source SQL', sqlFiles(source)], ['source manifest', readManifest(path.join(source, 'runner.ts'))],
    ['dist SQL', sqlFiles(dist)], ['dist manifest', readManifest(path.join(dist, 'runner.js'))],
  ]) {
    const index = Array.from({ length: Math.max(tracked.length, list.length) }, (_, i) => i)
      .find(i => tracked[i] !== list[i]);
    if (index !== undefined) {
      throw new Error(`${name} mismatch at ${index + 1}: Git ${tracked[index] || '(none)'}, found ${list[index] || '(none)'}`);
    }
  }
  return tracked.map(file => {
    const sql = readFileSync(path.join(source, file));
    if (!sql.toString().trim() || !sql.equals(readFileSync(path.join(dist, file)))) {
      throw new Error(`Empty or stale migration SQL: ${file}`);
    }
    return `${createHash('sha256').update(sql).digest('hex')}  ${file}`;
  });
}

module.exports = { checkAgents, checkMigrations };
if (require.main === module) {
  const checks = new Map([['--agents', checkAgents], ['--migrations', checkMigrations]]);
  const flags = process.argv.length > 2 ? new Set(process.argv.slice(2)) : checks.keys();
  for (const flag of flags) {
    try {
      if (!checks.has(flag)) throw new Error(`Unknown option ${flag}`);
      const items = checks.get(flag)(path.resolve(__dirname, '..'));
      console.log(`${items.join('\n')}\n${flag} passed (${items.length}, Node ${process.version})`);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
