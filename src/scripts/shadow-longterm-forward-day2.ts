/** node -r ts-node/register/transpile-only src/scripts/shadow-longterm-forward-day2.ts */
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { buildForwardDay2 } from '../services/quant/shadow-longterm-forward-day2';

export const reportPath = 'reports/shadow-longterm/forward-session-20261229.json';

/** Publish once, or verify the existing evidence byte for byte. */
export function publishDay2Report(bytes: Buffer) {
  for (const dir of ['reports', 'reports/shadow-longterm']) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe report directory or symlink: ' + dir);
  }
  const existing = lstatSync(reportPath, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw new Error('Unsafe report file or symlink');
    if (!readFileSync(reportPath).equals(bytes)) throw new Error('Existing Day-2 report differs');
    return 'unchanged';
  }
  writeFileSync(reportPath, bytes, { flag: 'wx' });
  return 'created';
}

async function main() {
  if (process.argv.length !== 2) throw new Error('This Day-2 replay accepts no arguments');
  const report = await buildForwardDay2();
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  publishDay2Report(bytes);
  process.stdout.write(bytes);
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
