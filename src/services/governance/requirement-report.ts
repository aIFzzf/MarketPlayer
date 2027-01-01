import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { estimateModelCostUsd } from '../ai/pricing';

export interface RequirementMetricItem {
  name: string;
  value: string;
  note?: string;
}

export interface RequirementCodeChangeItem {
  file: string;
  action: string;
  detail: string;
}

export interface RequirementNextStepItem {
  title: string;
  rationale: string;
  prompt: string;
}

export interface RequirementGoalProgress {
  achieved: boolean;
  improved: boolean;
  bestMetricSummary: string;
  reason: string;
}

export interface RequirementFileGroups {
  prod: string[];
  experiments: string[];
  tests: string[];
  reports: string[];
  other: string[];
  hiddenNoiseCount: number;
}

export interface RequirementReportData {
  headline: string;
  codexStatus: 'done' | 'partial' | 'blocked' | 'needs_decision' | null;
  metrics: RequirementMetricItem[];
  beforeAfterMetrics: string[];
  whatChanged: RequirementCodeChangeItem[];
  nextSteps: RequirementNextStepItem[];
  goalProgress: RequirementGoalProgress | null;
  keyFindings: string[];
  fileGroups: RequirementFileGroups;
  openIssues: string[];
  verificationHighlights: string[];
  reportExcerpt: string;
  reportFilePath: string | null;
  codeDiffPath: string | null;
  codeDiffExcerpt: string;
  durationSec?: number;
  tokenInput?: number;
  tokenCachedInput?: number;
  tokenOutput?: number;
  tokenCostUsd?: number;
  linesAdded: number;
  linesDeleted: number;
}

const NOISE_FILE_RE = /\.(sha256|log|csv|patch)$/i;
const NOISE_BASENAMES = new Set(['inputs.json', 'executions.json', 'protocol.json']);
const CODE_FILE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|html|css|sql|sh)$/i;

/** 将变动文件按人类可读类别分组，过滤哈希/日志/原始 CSV 噪音避免刷屏 */
export function classifyChangedFilesForReport(files: string[]): RequirementFileGroups {
  const prod: string[] = [];
  const experiments: string[] = [];
  const tests: string[] = [];
  const reports: string[] = [];
  const other: string[] = [];
  let hiddenNoiseCount = 0;

  for (const raw of files) {
    const f = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const base = path.basename(f).toLowerCase();
    if (NOISE_FILE_RE.test(f) || (f.startsWith('reports/') && NOISE_BASENAMES.has(base))) {
      hiddenNoiseCount++;
      continue;
    }
    if (f.startsWith('tests/') || /\.test\.(ts|tsx|js|mjs|cjs)$/i.test(f) || /^test_.*\.py$/i.test(base)) {
      tests.push(f);
    } else if (f.startsWith('src/') || f.startsWith('public/') || f.startsWith('electron/')) {
      prod.push(f);
    } else if (f.startsWith('experiments/')) {
      experiments.push(f);
    } else if (f.startsWith('reports/') || f.startsWith('docs/')) {
      reports.push(f);
    } else {
      other.push(f);
    }
  }

  return { prod, experiments, tests, reports, other, hiddenNoiseCount };
}

function splitPipeRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(cell => cell.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitPipeRow(trimmed);
  return cells.length >= 2 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

/** 将标准 Markdown（含管道表格与 # 标题）转换为飞书手机端易读的 lark_md */
export function formatMarkdownForFeishu(markdown: string, maxChars = 3200): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inCodeFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      if (trimmed) out.push(`\`${trimmed.slice(0, 140)}\``);
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
      const headers = splitPipeRow(trimmed);
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].trim().includes('|') && !lines[i + 1].trim().startsWith('#')) {
        i += 1;
        const cells = splitPipeRow(lines[i]);
        if (cells.length === 0 || cells.every(c => !c)) continue;
        const rowTitle = cells[0] || '项';
        const pairs: string[] = [];
        for (let c = 1; c < Math.min(headers.length, cells.length); c++) {
          if (headers[c] && cells[c]) {
            pairs.push(`${headers[c]} ${cells[c]}`);
          }
        }
        out.push(`- **${rowTitle}**：${pairs.join(' ｜ ')}`);
      }
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      out.push(`**${headingMatch[1].trim()}**`);
      continue;
    }

    const cleaned = line.replace(/\[([^\]]+)\]\((?!https?:\/\/)[^)]+\)/g, '$1');
    out.push(cleaned);
  }

  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars).trimEnd()}\n\n…（报告较长已截断，完整版见电脑端文件）`;
}

/** 从 Markdown 报告正文提取：首段结论 + 前 1 张核心数据表的手机端可读摘要行 */
export function extractHighlightsFromReportMarkdown(markdown: string): {
  leadParagraph: string | null;
  tableMetricLines: string[];
} {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let leadParagraph: string | null = null;
  const tableMetricLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed.startsWith('|')) {
      if (
        tableMetricLines.length === 0 &&
        trimmed.includes('|') &&
        i + 1 < lines.length &&
        isMarkdownTableSeparator(lines[i + 1])
      ) {
        const headers = splitPipeRow(trimmed);
        i += 1;
        while (i + 1 < lines.length && lines[i + 1].trim().includes('|') && tableMetricLines.length < 5) {
          i += 1;
          const cells = splitPipeRow(lines[i]);
          if (cells.length < 2) continue;
          const pairs: string[] = [];
          for (let c = 1; c < Math.min(headers.length, cells.length, 5); c++) {
            if (headers[c] && cells[c]) pairs.push(`${headers[c]} ${cells[c]}`);
          }
          tableMetricLines.push(`${cells[0]}：${pairs.join(' ｜ ')}`);
        }
      }
      continue;
    }

    if (/^\d{4}-\d{2}-\d{2}\s*·/.test(trimmed)) continue;

    if (!leadParagraph && trimmed.length >= 16) {
      leadParagraph = trimmed.replace(/\*\*/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').slice(0, 320);
    }
  }

  return { leadParagraph, tableMetricLines };
}

/** 为新增或修改的代码文件构造可读代码片段预览（排除海量 CSV/JSON/哈希数据文件） */
export function buildCodeDiffSnapshot(params: {
  worktreePath: string;
  changedFiles: string[];
  untrackedFiles: string[];
  gitDiffText: string;
  lineCountsByFile: Record<string, number>;
  maxFullBytes?: number;
  maxExcerptChars?: number;
}): { fullDiff: string; excerpt: string } {
  const maxFull = params.maxFullBytes ?? 64_000;
  const maxExcerpt = params.maxExcerptChars ?? 2200;
  const untrackedSet = new Set(params.untrackedFiles);
  const codeFiles = params.changedFiles.filter(f => CODE_FILE_RE.test(f));

  const sections: string[] = [];
  if (params.gitDiffText.trim()) {
    sections.push('=== 修改文件 Git Diff ===', params.gitDiffText.trim());
  }

  for (const rel of codeFiles) {
    if (!untrackedSet.has(rel)) continue;
    const abs = path.join(params.worktreePath, rel);
    if (!existsSync(abs)) continue;
    try {
      const content = readFileSync(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      const preview = lines.slice(0, 60).join('\n');
      const truncatedNote = lines.length > 60 ? `\n// ... (共 ${lines.length} 行，其余见仓库分支)` : '';
      sections.push(`=== 新增代码 ${rel} (+${params.lineCountsByFile[rel] ?? lines.length} 行) ===`, preview + truncatedNote);
    } catch {
      // ignore unreadable file
    }
  }

  if (sections.length === 0) {
    const nonNoise = params.changedFiles.filter(f => !NOISE_FILE_RE.test(f));
    sections.push(
      '=== 变更文件清单 ===',
      ...nonNoise.slice(0, 12).map(f => `${untrackedSet.has(f) ? '[新增]' : '[修改]'} ${f} (${params.lineCountsByFile[f] ?? 0} 行)`),
    );
  }

  const fullDiff = sections.join('\n\n').slice(0, maxFull);
  const excerpt = fullDiff.length <= maxExcerpt
    ? fullDiff
    : `${fullDiff.slice(0, maxExcerpt).trimEnd()}\n...（完整代码 Diff 可在电脑控制台查看）`;
  return { fullDiff, excerpt };
}

function safeReadJson<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface DualLoopStructuredResult {
  status?: 'done' | 'partial' | 'blocked' | 'needs_decision';
  summary?: string;
  what_changed?: Array<{ file?: string; action?: string; detail?: string }>;
  commands_run?: Array<{ command?: string; exit_code?: number; purpose?: string }>;
  files_modified?: string[];
  artifacts?: string[];
  metrics?: Array<{ name?: string; value?: string; note?: string }>;
  open_issues?: string[];
  next_steps?: Array<{ title?: string; rationale?: string; prompt?: string }>;
  goal_progress?: { achieved?: boolean; improved?: boolean; best_metric_summary?: string; reason?: string };
  verification?: string;
}

interface DualLoopRunJson {
  model?: string;
  rounds?: Array<{
    durationMs?: number;
    usage?: {
      input_tokens?: number;
      cached_input_tokens?: number;
      output_tokens?: number;
    };
    structuredResult?: DualLoopStructuredResult | null;
  }>;
}

function deriveFallbackWhatChanged(
  changedFiles: string[],
  untrackedFiles: string[],
  lineCountsByFile: Record<string, number>,
): RequirementCodeChangeItem[] {
  const untrackedSet = new Set(untrackedFiles);
  const meaningful = changedFiles.filter(f => !NOISE_FILE_RE.test(f) && !(f.startsWith('reports/') && NOISE_BASENAMES.has(path.basename(f).toLowerCase())));
  return meaningful.slice(0, 8).map(file => ({
    file,
    action: untrackedSet.has(file) ? '新增' : '修改',
    detail: `${lineCountsByFile[file] ? `${lineCountsByFile[file]} 行` : '已更新'}`,
  }));
}

function deriveFallbackNextSteps(
  jobTitle: string,
  openIssues: string[],
): RequirementNextStepItem[] {
  if (openIssues.length === 0) return [];
  return openIssues.slice(0, 2).map((issue, idx) => ({
    title: idx === 0 ? '针对首要问题继续优化' : '验证备选改进方案',
    rationale: issue.slice(0, 140),
    prompt: `基于上一轮需求「${jobTitle}」的发现继续迭代，重点解决：${issue}\n要求：给出明确的前后对比数据、关键代码改动清单与下一轮建议。`,
  }));
}

/**
 * 在 worktree 清理前完整收集 Codex 结构化结果、实验 README/change-card 指标、真实代码 Diff、
 * 改动明细与下一步推荐步骤，并将完整报告和代码 Diff 持久化至 hostCwd/reports/control-plane/requirement-reports/。
 */
export function harvestWorktreeReport(params: {
  worktreePath: string;
  hostCwd: string;
  jobId: string;
  jobTitle: string;
  runId: string;
  changedFiles: string[];
  untrackedFiles?: string[];
  lineCountsByFile?: Record<string, number>;
  gitDiffText?: string;
  linesAdded: number;
  linesDeleted: number;
  tscPassed: boolean;
}): RequirementReportData {
  const {
    worktreePath,
    hostCwd,
    jobId,
    jobTitle,
    runId,
    changedFiles,
    untrackedFiles = [],
    lineCountsByFile = {},
    gitDiffText = '',
    linesAdded,
    linesDeleted,
    tscPassed,
  } = params;

  const runDir = path.join(worktreePath, 'reports', 'dual-loop', 'runs', runId);
  const runJson = safeReadJson<DualLoopRunJson>(path.join(runDir, 'run.json'));
  const latestRound = runJson?.rounds?.[runJson.rounds.length - 1];
  let structured = latestRound?.structuredResult ?? null;
  if (!structured) {
    structured = safeReadJson<DualLoopStructuredResult>(
      path.join(runDir, 'rounds', 'round-01', 'result.json'),
    );
  }
  if (!structured) {
    const lastMsgPath = path.join(runDir, 'rounds', 'round-01', 'last-message.txt');
    if (existsSync(lastMsgPath)) {
      try {
        structured = JSON.parse(readFileSync(lastMsgPath, 'utf8').trim()) as DualLoopStructuredResult;
      } catch {
        // non-JSON fallback
      }
    }
  }

  const usage = latestRound?.usage;
  const tokenInput = Number(usage?.input_tokens ?? 0);
  const tokenCachedInput = Number(usage?.cached_input_tokens ?? 0);
  const tokenOutput = Number(usage?.output_tokens ?? 0);
  const tokenCostUsd = tokenInput + tokenOutput > 0
    ? estimateModelCostUsd({
        model: runJson?.model || 'gpt-6.3-astra',
        inputTokens: tokenInput,
        cachedInputTokens: tokenCachedInput,
        outputTokens: tokenOutput,
      })
    : undefined;
  const durationSec = latestRound?.durationMs ? Math.round(latestRound.durationMs / 1000) : undefined;

  const codexCardPath = changedFiles.find(f => /(?:^|\/)change-card\.json$/i.test(f));
  const codexCard = codexCardPath
    ? safeReadJson<{
        summary?: string;
        motivation?: string;
        beforeAfterMetrics?: string[];
        verification?: string[];
      }>(path.join(worktreePath, codexCardPath))
    : null;

  const reportMdRel =
    changedFiles.find(f => /^reports\/.*\/README\.md$/i.test(f)) ??
    changedFiles.find(f => /^docs\/proposals\/.*\.md$/i.test(f)) ??
    changedFiles.find(f => /\.md$/i.test(f));
  let rawReportMd = '';
  if (reportMdRel) {
    try {
      rawReportMd = readFileSync(path.join(worktreePath, reportMdRel), 'utf8').trim();
    } catch {
      rawReportMd = '';
    }
  }
  const mdHighlights = rawReportMd ? extractHighlightsFromReportMarkdown(rawReportMd) : { leadParagraph: null, tableMetricLines: [] };

  const headline =
    mdHighlights.leadParagraph ||
    (structured?.summary?.trim() ? structured.summary.trim().slice(0, 360) : '') ||
    (codexCard?.summary?.trim() ? codexCard.summary.trim().slice(0, 360) : '') ||
    (changedFiles.length > 0
      ? `已完成「${jobTitle}」，改动 ${changedFiles.length} 个文件 (+${linesAdded}/-${linesDeleted})`
      : '本轮未产生代码改动，请检查需求描述或查看运行日志');

  const metrics: RequirementMetricItem[] = [];
  if (Array.isArray(structured?.metrics)) {
    for (const m of structured.metrics) {
      if (m?.name && m?.value) {
        metrics.push({
          name: String(m.name).trim(),
          value: String(m.value).trim(),
          note: m.note ? String(m.note).trim() : undefined,
        });
      }
    }
  }
  const beforeAfterMetrics: string[] = [];
  if (Array.isArray(codexCard?.beforeAfterMetrics)) {
    for (const line of codexCard.beforeAfterMetrics) {
      if (typeof line === 'string' && line.trim()) beforeAfterMetrics.push(line.trim());
    }
  }
  for (const m of metrics) {
    const formatted = `${m.name}: ${m.value}${m.note ? `（${m.note}）` : ''}`;
    if (!beforeAfterMetrics.some(existing => existing.includes(m.value))) {
      beforeAfterMetrics.push(formatted);
    }
  }
  if (beforeAfterMetrics.length === 0 && mdHighlights.tableMetricLines.length > 0) {
    beforeAfterMetrics.push(...mdHighlights.tableMetricLines);
  }
  if (beforeAfterMetrics.length === 0) {
    beforeAfterMetrics.push(`变更规模: ${changedFiles.length} 文件 (+${linesAdded}/-${linesDeleted})，tsc=${tscPassed ? 'PASS' : 'FAIL'}`);
  }

  const whatChanged: RequirementCodeChangeItem[] = Array.isArray(structured?.what_changed) && structured.what_changed.length > 0
    ? structured.what_changed
        .filter(item => item?.file && item?.detail)
        .map(item => ({
          file: String(item.file).trim(),
          action: String(item.action || '修改').trim(),
          detail: String(item.detail).trim().slice(0, 180),
        }))
        .slice(0, 8)
    : deriveFallbackWhatChanged(changedFiles, untrackedFiles, lineCountsByFile);

  const openIssues: string[] = Array.isArray(structured?.open_issues)
    ? structured.open_issues.map(s => String(s).trim()).filter(Boolean).slice(0, 5)
    : [];

  const nextSteps: RequirementNextStepItem[] = Array.isArray(structured?.next_steps) && structured.next_steps.length > 0
    ? structured.next_steps
        .filter(s => s?.title && s?.prompt)
        .map(s => ({
          title: String(s.title).trim().slice(0, 32),
          rationale: String(s.rationale || '').trim().slice(0, 160),
          prompt: String(s.prompt).trim().slice(0, 600),
        }))
        .slice(0, 3)
    : deriveFallbackNextSteps(jobTitle, openIssues);

  const rawGoalProgress = structured?.goal_progress;
  const goalProgress: RequirementGoalProgress | null = rawGoalProgress
    ? {
        achieved: Boolean(rawGoalProgress.achieved),
        improved: Boolean(rawGoalProgress.improved),
        bestMetricSummary: String(rawGoalProgress.best_metric_summary || '').trim().slice(0, 200),
        reason: String(rawGoalProgress.reason || '').trim().slice(0, 260),
      }
    : null;

  const keyFindings: string[] = [];
  if (structured?.summary?.trim() && structured.summary.trim() !== headline) {
    keyFindings.push(structured.summary.trim().slice(0, 260));
  }
  if (mdHighlights.tableMetricLines.length > 0) {
    for (const line of mdHighlights.tableMetricLines.slice(0, 3)) {
      keyFindings.push(line);
    }
  }

  const verificationHighlights: string[] = [`TypeScript 类型检查 (tsc): ${tscPassed ? '通过' : '失败'}`];
  if (Array.isArray(structured?.commands_run)) {
    const passedTests = structured.commands_run.filter(
      c => c.exit_code === 0 && /jest|pytest|verify\.py|run\.ts|npm test/i.test(String(c.command ?? '')),
    );
    for (const cmd of passedTests.slice(0, 3)) {
      verificationHighlights.push(`${cmd.purpose || cmd.command}: 通过`);
    }
  } else if (structured?.verification?.trim()) {
    verificationHighlights.push(structured.verification.trim().slice(0, 180));
  }

  const fileGroups = classifyChangedFilesForReport(changedFiles);
  const diffSnap = buildCodeDiffSnapshot({
    worktreePath,
    changedFiles,
    untrackedFiles,
    gitDiffText,
    lineCountsByFile,
  });

  // Persist full report + real code diff on host BEFORE worktree cleanup
  const fullMarkdownParts: string[] = [
    `# 迭代报告 · ${jobTitle}`,
    '',
    `- 需求 ID: \`${jobId}\``,
    `- 状态判定: \`${structured?.status ?? 'done'}\``,
    durationSec !== undefined ? `- 耗时: ${Math.max(1, Math.round(durationSec / 60))} 分钟 (${durationSec}s)` : '',
    tokenCostUsd !== undefined ? `- AI 估算成本: $${tokenCostUsd.toFixed(2)}` : '',
    '',
    '## 一、结果结论',
    headline,
    '',
  ].filter(Boolean);

  if (beforeAfterMetrics.length > 0) {
    fullMarkdownParts.push('## 二、关键数据对比', ...beforeAfterMetrics.map(m => `- ${m}`), '');
  }
  if (whatChanged.length > 0) {
    fullMarkdownParts.push(
      '## 三、本轮做了什么 & 改了什么代码',
      ...whatChanged.map(c => `- [${c.action}] \`${c.file}\`：${c.detail}`),
      '',
    );
  }
  if (nextSteps.length > 0) {
    fullMarkdownParts.push(
      '## 四、推荐下一步',
      ...nextSteps.map((s, idx) => `${idx + 1}. **${s.title}**：${s.rationale}`),
      '',
    );
  }
  if (rawReportMd) {
    fullMarkdownParts.push('## 五、原始详细实验/分析报告', rawReportMd, '');
  }
  const fullMarkdown = fullMarkdownParts.join('\n').trim();

  let reportFilePath: string | null = null;
  let codeDiffPath: string | null = null;
  try {
    const reportsOutDir = path.join(hostCwd, 'reports', 'control-plane', 'requirement-reports');
    mkdirSync(reportsOutDir, { recursive: true });
    reportFilePath = path.join(reportsOutDir, `${jobId}.md`);
    writeFileSync(reportFilePath, fullMarkdown + '\n', 'utf8');
    codeDiffPath = path.join(reportsOutDir, `${jobId}.diff`);
    writeFileSync(codeDiffPath, diffSnap.fullDiff + '\n', 'utf8');
  } catch {
    reportFilePath = null;
    codeDiffPath = null;
  }

  return {
    headline,
    codexStatus: structured?.status ?? null,
    metrics: metrics.slice(0, 8),
    beforeAfterMetrics: beforeAfterMetrics.slice(0, 8),
    whatChanged,
    nextSteps,
    goalProgress,
    keyFindings: keyFindings.slice(0, 5),
    fileGroups,
    openIssues,
    verificationHighlights,
    reportExcerpt: formatMarkdownForFeishu(rawReportMd || fullMarkdown, 2800),
    reportFilePath,
    codeDiffPath,
    codeDiffExcerpt: diffSnap.excerpt,
    durationSec,
    tokenInput: tokenInput || undefined,
    tokenCachedInput: tokenCachedInput || undefined,
    tokenOutput: tokenOutput || undefined,
    tokenCostUsd,
    linesAdded,
    linesDeleted,
  };
}
