/** Run from the repository root with node -r ts-node/register src/scripts/shadow-longterm-value-universe.ts. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { buildReadinessReport } from '../services/quant/shadow-longterm-value-universe';

export const REPORT_PATH = 'reports/shadow-longterm/value-universe-readiness-20261228.json';

export function reportBytes(report: ReturnType<typeof buildReadinessReport>) {
  return Buffer.from(JSON.stringify(report, null, 2) + '\n', 'utf8');
}

export function publishReport(bytes: Buffer, path = REPORT_PATH) {
  if (path !== REPORT_PATH) throw new Error('Unsafe report path');
  for (const dir of ['reports', 'reports/shadow-longterm']) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe report directory');
  }
  // Atomic exclusive creation at the only permitted pathname. Never truncate an existing artifact.
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe report target');
    const existing = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const current = fstatSync(existing);
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1) throw new Error('Report changed');
      if (!readFileSync(existing).equals(bytes)) throw new Error('Refusing to replace different report bytes');
      return 'identical';
    } finally { closeSync(existing); }
  }
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return 'created';
}

if (require.main === module) {
  if (process.argv.length !== 2) throw new Error('This offline inventory accepts no arguments');
  const report = buildReadinessReport();
  const bytes = reportBytes(report);
  const result = publishReport(bytes);
  console.log(JSON.stringify({ output: REPORT_PATH, result, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), inputs: Object.keys(report.inputsSha256).length,
    ...report.summary, trialsSpent: report.trialsSpent, readyForHistoricalBacktest: report.readyForHistoricalBacktest }));
}
