import { randomUUID } from 'crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { parseArgs } from 'util';
import {
  auditForwardLedgerReadiness, auditH15Expiry, loadVerifiedForwardRates,
} from '../services/quant/shadow-longterm-rates';

function writeReport(output: string, json: string): void {
  const root = path.resolve('reports/shadow-longterm');
  const target = path.resolve(output);
  if (!target.startsWith(root + path.sep)) throw new Error('--out must be inside reports/shadow-longterm/');

  // Validate each component before creating directories so a symlink cannot redirect writes.
  let parent = process.cwd();
  for (const segment of path.relative(parent, path.dirname(target)).split(path.sep)) {
    parent = path.join(parent, segment);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) mkdirSync(parent);
    else if (!stat.isDirectory()) throw new Error(`Unsafe --out directory: ${segment}`);
  }
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe --out symlink');
  const tmp = target + '.tmp.' + randomUUID();
  try {
    writeFileSync(tmp, json, { flag: 'wx' });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: {
    supplement: { type: 'string' },
    'supplement-format': { type: 'string', default: 'auto' },
    'supplement-sha256': { type: 'string' },
    dates: { type: 'string', default: '2026-12-24,2026-12-28,2026-12-29,2026-12-30,2026-12-31' },
    'anchor-prev-date': { type: 'string', default: '2026-12-23' },
    'market-date': { type: 'string' },
    'strict-date': { type: 'string' },
    out: { type: 'string' },
    'no-verify-run-hashes': { type: 'boolean' },
  } });
  const supplementFormat = values['supplement-format'];
  if (supplementFormat !== 'auto' && supplementFormat !== 'h15' && supplementFormat !== 'treasury_curve') {
    throw new Error('Invalid --supplement-format, expected auto, h15 or treasury_curve');
  }
  const { rows, frozenH15, supplement } = await loadVerifiedForwardRates({
    supplementPath: values.supplement, supplementFormat, expectedSupplementSha256: values['supplement-sha256'],
  });
  const h15ExpiryAudit = auditH15Expiry(rows, values.dates.split(',').map(d => d.trim()), values['anchor-prev-date']);
  const forwardLedgerReadiness = auditForwardLedgerReadiness({
    latestAvailableMarketDate: values['market-date'],
    verifyAnchorRunHashes: values['no-verify-run-hashes'] ? false : undefined,
  });
  const strictDate = values['strict-date'];
  const strictFailed = strictDate !== undefined && !h15ExpiryAudit.checks.some(c => c.date === strictDate && c.status === 'pass');
  const exitCode = !forwardLedgerReadiness.integrityOk ? 1 : strictFailed ? 2 : 0;
  const report = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), mode: 'readonly_calibration_check',
    cronEnabled: false, liveOrdersEnabled: false, trialsSpent: 0,
    frozenH15, supplement, h15ExpiryAudit, forwardLedgerReadiness,
    exitReason: exitCode === 1 ? 'ledger_integrity_failed' : strictFailed ? 'strict_date_failed' : 'ok',
  };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (values.out !== undefined) writeReport(values.out, json);
  process.stdout.write(json);
  return exitCode;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  console.error(JSON.stringify({ exitReason: 'calibration_error', error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
});
