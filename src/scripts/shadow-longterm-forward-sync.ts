import { randomUUID } from 'crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { parseArgs } from 'util';
import type { ForwardDailyEntry } from '../services/quant/forward-paper-ledger';
import { auditDec24TailLocalQuotes, syncForwardLedgerEntry } from '../services/quant/shadow-longterm-forward-sync';

function reportPath(output: string): string {
  const root = path.resolve('reports/shadow-longterm');
  const target = path.resolve(output);
  if (!target.startsWith(root + path.sep)) throw new Error('--out must be inside reports/shadow-longterm/');
  let parent = process.cwd();
  for (const part of path.relative(parent, path.dirname(target)).split(path.sep)) {
    parent = path.join(parent, part);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) mkdirSync(parent);
    else if (!stat.isDirectory()) throw new Error(`Unsafe --out directory or symlink: ${part}`);
  }
  const leaf = lstatSync(target, { throwIfNoEntry: false });
  if (leaf && !leaf.isFile()) throw new Error('Unsafe --out file or symlink');
  return target;
}

function writeReport(output: string, json: string): void {
  const target = reportPath(output);
  const tmp = target + '.tmp.' + randomUUID();
  const fd = openSync(tmp, 'wx');
  try {
    try {
      writeFileSync(fd, json);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const metadata = {
  schemaVersion: 1, generatedAt: new Date().toISOString(), mode: 'shadow_forward_sync',
  cronEnabled: false, liveOrdersEnabled: false, trialsSpent: 0,
};

function main(): number {
  const { values } = parseArgs({ options: {
    'audit-dec24-tail': { type: 'boolean' },
    out: { type: 'string' },
    ledger: { type: 'string', default: 'reports/long-term-track-a/forward-ledger.json' },
    entry: { type: 'string' },
    'market-date': { type: 'string' },
    apply: { type: 'boolean' },
    'allow-prod-write': { type: 'boolean' },
    'no-verify-run-hashes': { type: 'boolean' },
    'strict-dual-source': { type: 'boolean' },
  } });
  const ledgerOptions = {
    ledgerPath: values.ledger,
    verifyAnchorRunHashes: values['no-verify-run-hashes'] ? false : undefined,
  };
  // Reject unsafe destinations before any --apply side effect, and check again at write time.
  if (values.out !== undefined) {
    const target = reportPath(values.out);
    if (target === path.resolve(values.ledger) || (values.entry && target === path.resolve(values.entry))) {
      throw new Error('--out must not overwrite the ledger or entry');
    }
  }
  let result: object;
  let exitReason = 'ok';
  if (values['audit-dec24-tail']) {
    if (values.apply || values.entry !== undefined || values['market-date'] !== undefined) {
      throw new Error('--audit-dec24-tail is read-only and uses the local tail date');
    }
    const audit = auditDec24TailLocalQuotes(process.cwd(), ledgerOptions);
    result = audit;
    if (!audit.integrityOk) exitReason = 'audit_integrity_failed';
    else if (values['strict-dual-source'] && audit['5dVs3moSummary'].some(day => day.status === 'mismatch')) {
      exitReason = 'dual_source_mismatch';
    }
  } else {
    const entry: ForwardDailyEntry | undefined = values.entry === undefined
      ? undefined : JSON.parse(readFileSync(values.entry, 'utf8'));
    if (values.entry !== undefined && !entry) throw new Error('Expected a forward daily entry');
    const strictMismatch = values['strict-dual-source'] && entry?.dualSourceCheck?.status === 'mismatch';
    const sync = syncForwardLedgerEntry({
      ...ledgerOptions, entry, marketDate: values['market-date'], dryRun: !values.apply || !!strictMismatch,
      allowProductionLedgerWrite: values['allow-prod-write'],
    });
    result = sync;
    if (sync.action === 'out_of_order_reject') exitReason = sync.action;
    else if (strictMismatch) exitReason = 'dual_source_mismatch';
  }
  const json = JSON.stringify({ ...metadata, ...result, exitReason }, null, 2) + '\n';
  if (values.out !== undefined) writeReport(values.out, json);
  process.stdout.write(json);
  return exitReason === 'ok' ? 0 : exitReason === 'audit_integrity_failed' ? 1 : 2;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(JSON.stringify({ ...metadata, exitReason: 'sync_error', error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
}
