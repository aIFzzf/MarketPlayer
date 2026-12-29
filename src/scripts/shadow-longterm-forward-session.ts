/** Offline only. Run with npx ts-node src/scripts/shadow-longterm-forward-session.ts */
import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildForwardSession } from '../services/quant/shadow-longterm-forward-session';

export const reportPath = 'reports/shadow-longterm/forward-session-20261228.json';

/** Publish with an exclusive hard link so a concurrent writer can never be overwritten. */
export function publishSessionReport(bytes: Buffer, output = reportPath, root = process.cwd()) {
  const target = path.resolve(root, reportPath);
  if (output !== reportPath && output !== target) throw new Error('Only --out ' + reportPath + ' is allowed');
  for (const dir of [path.join(root, 'reports'), path.dirname(target)]) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe report directory or symlink: ' + dir);
  }
  function identical() {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile()) throw new Error('Unsafe report file or symlink');
    if (!readFileSync(target).equals(bytes)) throw new Error('Existing session report differs. Refusing to replace it.');
    return true;
  }
  if (identical()) return 'unchanged';
  const tmp = target + '.tmp.' + randomUUID();
  const fd = openSync(tmp, 'wx');
  try {
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && identical()) return 'unchanged';
      throw error;
    }
    return 'created';
  } finally {
    unlinkSync(tmp);
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  const report = await buildForwardSession();
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  publishSessionReport(bytes, values.out);
  process.stdout.write(bytes);
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
