/** node -r ts-node/register/transpile-only src/scripts/shadow-longterm-forward-calibration.ts */
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { buildForwardCalibration } from '../services/quant/shadow-longterm-forward-calibration';

export const reportPath = 'reports/shadow-longterm/forward-calibration-20261229.json';

/** Fixed destination, no staging files, no replacement of existing evidence. */
export function publishCalibrationReport(bytes: Buffer) {
  for (const dir of ['reports', 'reports/shadow-longterm']) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe report directory or symlink: ' + dir);
  }
  const existing = lstatSync(reportPath, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw new Error('Unsafe report file or symlink');
    if (!readFileSync(reportPath).equals(bytes)) throw new Error('Existing calibration report differs');
    return 'unchanged';
  }
  writeFileSync(reportPath, bytes, { flag: 'wx' });
  return 'created';
}

async function main() {
  if (process.argv.length !== 2) throw new Error('This calibration accepts no arguments');
  const report = await buildForwardCalibration();
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  publishCalibrationReport(bytes);
  process.stdout.write(bytes);
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
