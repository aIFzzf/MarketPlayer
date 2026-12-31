import { spawn } from 'child_process';

export interface CommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

/**
 * 异步非阻塞子进程执行封装（替代 spawnSync/execFileSync，避免冻结主进程事件循环）。
 * 模块顶层零副作用，仅在被显式调用时 spawn 子进程。
 */
export function runCommandAsync(
  cmd: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (status: number | null, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const finalStderr = extraErr ? `${stderr}\n${extraErr}`.trim() : stderr.trim();
      resolve({
        ok: !timedOut && status === 0,
        status,
        stdout: stdout.trim(),
        stderr: finalStderr,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish(null, `Command timed out after ${timeoutMs}ms`);
      }, 2000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += chunk.toString('utf8');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', err => {
      finish(null, err.message);
    });

    child.on('close', code => {
      finish(code);
    });
  });
}

export interface GithubCliAdapter {
  listOpenIssues: (label: string, cwd: string) => Promise<Array<{
    number: number;
    title: string;
    body: string;
    url: string;
    author: string;
  }>>;
  commentIssue: (issueNumber: number, body: string, cwd: string) => Promise<void>;
  createPr: (params: {
    base: string;
    head: string;
    title: string;
    body: string;
    cwd: string;
  }) => Promise<{ number: number; url: string } | null>;
  viewPr: (prNumber: number, cwd: string) => Promise<{ state: string; mergeCommitSha?: string } | null>;
  mergePr: (prNumber: number, cwd: string) => Promise<{ ok: boolean; commitSha?: string; error?: string }>;
}

export function defaultGithubCliAdapter(): GithubCliAdapter {
  const runGh = (args: string[], cwd: string) =>
    runCommandAsync('gh', args, { cwd, timeoutMs: 30_000, env: process.env });

  return {
    async listOpenIssues(label, cwd) {
      const res = await runGh(
        ['issue', 'list', '--state', 'open', '--label', label, '--json', 'number,title,body,url,author'],
        cwd,
      );
      if (!res.ok || !res.stdout) return [];
      try {
        const raw = JSON.parse(res.stdout) as Array<{
          number: number;
          title: string;
          body?: string;
          url?: string;
          author?: { login?: string };
        }>;
        return raw.map(i => ({
          number: i.number,
          title: i.title,
          body: i.body ?? '',
          url: i.url ?? '',
          author: i.author?.login ?? 'github-user',
        }));
      } catch {
        return [];
      }
    },
    async commentIssue(issueNumber, body, cwd) {
      await runGh(['issue', 'comment', String(issueNumber), '--body', body], cwd);
    },
    async createPr({ base, head, title, body, cwd }) {
      const res = await runGh(['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body], cwd);
      if (!res.ok || !res.stdout) return null;
      const url = res.stdout.split(/\r?\n/).find(l => l.startsWith('http')) ?? res.stdout;
      const match = url.match(/\/pull\/(\d+)/);
      return { number: match ? Number(match[1]) : 0, url };
    },
    async viewPr(prNumber, cwd) {
      const res = await runGh(['pr', 'view', String(prNumber), '--json', 'state,mergeCommit'], cwd);
      if (!res.ok || !res.stdout) return null;
      try {
        const data = JSON.parse(res.stdout) as { state?: string; mergeCommit?: { oid?: string } };
        return { state: data.state ?? 'UNKNOWN', mergeCommitSha: data.mergeCommit?.oid };
      } catch {
        return null;
      }
    },
    async mergePr(prNumber, cwd) {
      const res = await runGh(['pr', 'merge', String(prNumber), '--squash', '--delete-branch'], cwd);
      if (!res.ok) return { ok: false, error: res.stderr || res.stdout || 'gh pr merge failed' };
      const viewed = await this.viewPr(prNumber, cwd);
      return { ok: true, commitSha: viewed?.mergeCommitSha };
    },
  };
}
