import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { matchesGlob, normalizeRepoPath } from './policy';
import {
  getActiveIterationFocus,
  recordAuditDecision,
  saveIterationFocus,
} from './control-plane-store';
import type { FocusItem, FocusMode, IterationFocus, NonGoalRule } from './types';

export function currentIsoWeekLabel(now = new Date()): string {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((date.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function buildDefaultIterationFocus(now = new Date()): IterationFocus {
  return {
    weekOf: currentIsoWeekLabel(now),
    mode: 'build',
    focuses: [
      {
        id: 'F1-control-plane',
        title: '统一控制面、飞书汇报与需求自动闭环稳定运行',
        weight: 50,
        subsystems: ['governance', 'reporting', 'feishu', 'dual-loop'],
        goalIds: ['G1', 'G4'],
      },
      {
        id: 'F2-core-trading-quant',
        title: '核心交易/模拟盘/量化主航道迭代（禁止无序正则内卷）',
        weight: 35,
        subsystems: ['trading', 'quant', 'market-data'],
        goalIds: ['G1', 'G3'],
      },
      {
        id: 'F3-hotspot-convergence',
        title: '热区文件结构收敛与规则数据化',
        weight: 15,
        subsystems: ['news'],
        goalIds: ['G2'],
      },
    ],
    nonGoals: [
      {
        pattern: 'src/services/news/quality-filter.ts',
        description: '禁止对 quality-filter.ts 追加散装单条标题正则微补丁（仅允许 Tier 2 规则数据化拆分）',
      },
      {
        pattern: 'public/js/news-quality-filter.js',
        description: '禁止对前端 news-quality-filter.js 散装追加正则补丁',
      },
    ],
    weeklyBudgetUsd: 25,
    dailyBatchLimit: 1,
    notes: '默认首版方向锁：先止血稳住控制面与飞书闭环，再以需求驱动核心主航道迭代。',
    updatedBy: 'system-default',
    sourceChannel: 'system',
    createdAt: now.toISOString(),
  };
}

/** 获取当前唯一运行时方向锁（PG 真源，无记录时回退默认基线） */
export async function getCurrentFocus(): Promise<IterationFocus> {
  const existing = await getActiveIterationFocus();
  if (existing) return existing;
  return buildDefaultIterationFocus();
}

/** 更新运行时方向锁（写入 PG + 记录审计 + 导出 gitignored 只读 JSON 快照供 CLI/Dual-Loop 离线兜底） */
export async function updateCurrentFocus(
  input: {
    weekOf?: string;
    mode: FocusMode;
    focuses: FocusItem[];
    nonGoals?: NonGoalRule[];
    weeklyBudgetUsd?: number;
    dailyBatchLimit?: number;
    notes?: string;
    updatedBy: string;
    sourceChannel: string;
  },
  cwd = process.cwd(),
): Promise<IterationFocus> {
  if (!Array.isArray(input.focuses) || input.focuses.length === 0 || input.focuses.length > 3) {
    throw new RangeError('Iteration focus must declare between 1 and 3 active focuses.');
  }
  const normalizedFocuses = input.focuses.map((item, idx) => ({
    id: item.id?.trim() || `F${idx + 1}`,
    title: item.title.trim(),
    weight: Math.max(1, Math.min(100, Math.round(Number(item.weight) || Math.floor(100 / input.focuses.length)))),
    subsystems: (item.subsystems ?? []).map(s => s.trim()).filter(Boolean),
    goalIds: (item.goalIds ?? []).map(g => g.trim()).filter(Boolean),
  }));

  const saved = await saveIterationFocus({
    weekOf: input.weekOf?.trim() || currentIsoWeekLabel(),
    mode: input.mode,
    focuses: normalizedFocuses,
    nonGoals: input.nonGoals ?? [],
    weeklyBudgetUsd: Math.max(1, Number(input.weeklyBudgetUsd ?? 25)),
    dailyBatchLimit: Math.max(1, Math.round(Number(input.dailyBatchLimit ?? 1))),
    notes: input.notes?.trim() || undefined,
    updatedBy: input.updatedBy,
    sourceChannel: input.sourceChannel,
  });

  await recordAuditDecision({
    eventType: 'focus_updated',
    actor: input.updatedBy,
    channel: input.sourceChannel,
    targetType: 'iteration_focus',
    targetId: saved.weekOf,
    decision: saved.mode,
    note: saved.notes ?? normalizedFocuses.map(f => `${f.id}:${f.title}`).join('; '),
    payload: { focuses: normalizedFocuses, nonGoals: saved.nonGoals },
  });

  // Export read-only gitignored snapshot for offline scripts / dual-loop fallback
  try {
    const snapPath = path.join(cwd, 'reports', 'control-plane', 'current-focus.json');
    mkdirSync(path.dirname(snapPath), { recursive: true });
    writeFileSync(snapPath, JSON.stringify(saved, null, 2) + '\n', 'utf8');
  } catch {
    // Non-fatal in read-only environments
  }

  return saved;
}

export interface DriftEvaluation {
  aligned: boolean;
  matchedFocusId: string | null;
  blockedByFreeze: boolean;
  nonGoalViolations: Array<{ file: string; rule: string }>;
  reason: string;
}

/** 校验一组改动文件与子系统是否对齐当前方向锁，是否命中 nonGoals 禁区 */
export function evaluateDirectionAlignment(
  focus: IterationFocus,
  params: { files?: string[]; subsystem?: string; isUserRequirement?: boolean },
): DriftEvaluation {
  const files = (params.files ?? []).map(normalizeRepoPath).filter(Boolean);
  if (focus.mode === 'freeze' && files.length > 0 && !params.isUserRequirement) {
    return {
      aligned: false,
      matchedFocusId: null,
      blockedByFreeze: true,
      nonGoalViolations: [],
      reason: `当前方向锁处于 freeze（冻结）模式，禁止自动化代码改动（${focus.weekOf}）`,
    };
  }

  const nonGoalViolations: Array<{ file: string; rule: string }> = [];
  for (const file of files) {
    for (const rule of focus.nonGoals) {
      if (rule.pattern && matchesGlob(file, rule.pattern)) {
        nonGoalViolations.push({ file, rule: rule.description });
      }
    }
  }
  if (nonGoalViolations.length > 0) {
    return {
      aligned: false,
      matchedFocusId: null,
      blockedByFreeze: false,
      nonGoalViolations,
      reason: `命中本周禁止清单（nonGoals）：${nonGoalViolations.map(v => `${v.file} (${v.rule})`).join('；')}`,
    };
  }

  const sub = (params.subsystem ?? '').trim().toLowerCase();
  const matched = sub
    ? focus.focuses.find(f => f.subsystems.some(s => s.toLowerCase() === sub))
    : focus.focuses[0];

  if (matched) {
    return {
      aligned: true,
      matchedFocusId: matched.id,
      blockedByFreeze: false,
      nonGoalViolations: [],
      reason: `对齐当前方向 ${matched.id}（${matched.title}）`,
    };
  }

  if (params.isUserRequirement) {
    return {
      aligned: true,
      matchedFocusId: focus.focuses[0]?.id ?? null,
      blockedByFreeze: false,
      nonGoalViolations: [],
      reason: '用户主动下发的需求，视为定向授权执行',
    };
  }

  return {
    aligned: false,
    matchedFocusId: null,
    blockedByFreeze: false,
    nonGoalViolations: [],
    reason: `子系统 "${params.subsystem || 'unknown'}" 未列入本周活跃 Focus（${focus.focuses.map(f => f.id).join(', ')}）`,
  };
}

/** 解析飞书自然语言 `/focus ...` 文本为结构化方向预览 */
export function parseNaturalLanguageFocus(rawText: string, base: IterationFocus): {
  mode: FocusMode;
  focuses: FocusItem[];
  nonGoals: NonGoalRule[];
  notes: string;
} {
  const cleaned = rawText.replace(/^\/focus\s*/i, '').trim();
  let mode: FocusMode = base.mode;
  if (/冻结|freeze|暂停全部代码|只观察/i.test(cleaned)) mode = 'freeze';
  else if (/稳盘|stabilize|只修\s*bug|止血/i.test(cleaned)) mode = 'stabilize';
  else if (/开发|build|迭代|恢复/i.test(cleaned)) mode = 'build';

  const subsystems: string[] = [];
  if (/交易|实盘|风控|订单|模拟盘/i.test(cleaned)) subsystems.push('trading', 'quant');
  if (/量化|回测|策略/i.test(cleaned)) subsystems.push('quant');
  if (/新闻|资讯|过滤/i.test(cleaned)) subsystems.push('news');
  if (/飞书|手机|治理|汇报|控制|需求/i.test(cleaned)) subsystems.push('governance', 'feishu', 'reporting');
  if (subsystems.length === 0) subsystems.push('governance', 'quant', 'trading');

  const uniqueSubsystems = [...new Set(subsystems)];
  const nonGoals = [...base.nonGoals];
  if (/别碰新闻|停.*新闻|禁.*正则/i.test(cleaned)) {
    if (!nonGoals.some(n => n.pattern === 'src/services/news/quality-filter.ts')) {
      nonGoals.push({
        pattern: 'src/services/news/quality-filter.ts',
        description: '用户指令禁止修改新闻质量过滤正则',
      });
    }
  }

  return {
    mode,
    focuses: [
      {
        id: 'F1-user-focus',
        title: cleaned.slice(0, 120) || base.focuses[0]?.title || '主航道迭代',
        weight: 100,
        subsystems: uniqueSubsystems,
        goalIds: ['G1'],
      },
    ],
    nonGoals,
    notes: `飞书/指令设定：${cleaned}`,
  };
}
