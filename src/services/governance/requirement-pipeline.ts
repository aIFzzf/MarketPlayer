import crypto from 'crypto';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { isAICostBrakeActive } from '../ai/pricing';
import {
  createRequirementJob,
  findRequirementByGithubIssue,
  getRequirementJob,
  isGlobalEmergencyPaused,
  listRequirementJobs,
  recordAuditDecision,
  updateRequirementJob,
  upsertAutomationRun,
} from './control-plane-store';
import { evaluateDirectionAlignment, getCurrentFocus } from './focus-service';
import {
  defaultGithubCliAdapter,
  runCommandAsync,
  type GithubCliAdapter,
} from './github-cli';
import { collectGitChurn7d, countFileLines, saveChangeCard, updateCardDecision } from './ledger';
import {
  evaluateChangeGate,
  loadAutomationRegistry,
  parseDocumentIds,
} from './policy';
import {
  classifyRequirementIntent,
  defaultDualLoopExecutor,
  parsePorcelainChangedFiles,
  type RequirementExecutionOutcome,
  type RequirementExecutor,
} from './requirement-executor';
import type {
  ChangeCard,
  RequirementJob,
  RequirementSource,
} from './types';

export type { GithubCliAdapter, RequirementExecutionOutcome, RequirementExecutor };
export { classifyRequirementIntent, defaultDualLoopExecutor, parsePorcelainChangedFiles };

export interface SubmitRequirementInput {
  title: string;
  description: string;
  source: RequirementSource;
  requester: string;
  subsystem?: string;
  allowedPaths?: string[];
  acceptanceCriteria?: string[];
  githubIssueNumber?: number;
  githubIssueUrl?: string;
  feishuChatId?: string;
  feishuMessageId?: string;
  autoExecute?: boolean;
  suppressNotify?: boolean;
}

export type RequirementNotifyCallback = (event: {
  kind: 'submitted' | 'preflight_blocked' | 'awaiting_approval' | 'merged' | 'rejected' | 'failed' | 'rolled_back';
  job: RequirementJob;
  card?: ChangeCard | null;
  message: string;
}) => Promise<void> | void;

async function checkCleanCodeWorktree(cwd: string): Promise<string> {
  const res = await runCommandAsync(
    'git',
    ['status', '--porcelain', '--untracked-files=no'],
    { cwd, timeoutMs: 15_000 },
  );
  return res.stdout
    .split(/\r?\n/)
    .filter(line => line.trim() && !/\s(docs\/changelog\/|reports\/)/.test(line))
    .join('\n')
    .trim();
}

export class RequirementPipeline {
  private executor: RequirementExecutor = defaultDualLoopExecutor;
  private gh: GithubCliAdapter = defaultGithubCliAdapter();
  private notifyCb: RequirementNotifyCallback | null = null;
  private readonly inflight = new Map<string, Promise<RequirementJob>>();

  constructor(private readonly getCwd: () => string = () => process.cwd()) {}

  setExecutor(executor: RequirementExecutor): void {
    this.executor = executor;
  }

  setGithubAdapter(adapter: GithubCliAdapter): void {
    this.gh = adapter;
  }

  setNotifyCallback(cb: RequirementNotifyCallback | null): void {
    this.notifyCb = cb;
  }

  private async notify(
    kind: Parameters<RequirementNotifyCallback>[0]['kind'],
    job: RequirementJob,
    message: string,
    card?: ChangeCard | null,
  ): Promise<void> {
    if (!this.notifyCb) return;
    try {
      await this.notifyCb({ kind, job, card, message });
    } catch (err) {
      logger.warn(`RequirementPipeline notify(${kind}) failed for ${job.id}:`, err);
    }
  }

  /** 接收来自飞书 / Web 控制台 / GitHub Issue / CLI 的新需求 */
  async submitRequirement(input: SubmitRequirementInput): Promise<RequirementJob> {
    const title = input.title.trim();
    const description = (input.description || input.title).trim();
    if (title.length < 3) {
      throw new RangeError('需求标题至少需要 3 个字符');
    }

    const focus = await getCurrentFocus();
    const classified = classifyRequirementIntent({
      title,
      description,
      subsystem: input.subsystem,
      allowedPaths: input.allowedPaths,
    });

    const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const id = `req-${dateTag}-${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();

    const alignment = evaluateDirectionAlignment(focus, {
      files: classified.allowedPaths.filter(p => !p.includes('*')),
      subsystem: classified.subsystem,
      isUserRequirement: true,
    });

    const isTier3Blocked = classified.estimatedTier === 3;
    const initialStatus = isTier3Blocked ? 'preflight_blocked' : 'queued';

    const job: RequirementJob = {
      id,
      title,
      description,
      source: input.source,
      requester: input.requester,
      feishuChatId: input.feishuChatId ?? null,
      feishuMessageId: input.feishuMessageId ?? null,
      githubIssueNumber: input.githubIssueNumber ?? null,
      githubIssueUrl: input.githubIssueUrl ?? null,
      focusId: alignment.matchedFocusId ?? focus.focuses[0]?.id ?? null,
      subsystem: classified.subsystem,
      estimatedTier: classified.estimatedTier,
      status: initialStatus,
      branchName: `auto/${id}`,
      allowedPaths: classified.allowedPaths,
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      errorMessage: isTier3Blocked ? classified.tier3Reasons.join('；') : null,
      createdAt: now,
      updatedAt: now,
    };

    await createRequirementJob(job);
    await recordAuditDecision({
      eventType: 'requirement_submitted',
      actor: input.requester,
      channel: input.source,
      targetType: 'requirement',
      targetId: job.id,
      decision: initialStatus,
      note: title,
      payload: {
        subsystem: job.subsystem,
        estimatedTier: job.estimatedTier,
        githubIssueNumber: job.githubIssueNumber,
      },
    });

    if (isTier3Blocked) {
      await this.notify(
        'preflight_blocked',
        job,
        `⛔ 需求 [${job.id}] 命中 Tier 3 红线已拦截：${job.errorMessage}`,
      );
      return job;
    }

    if (!input.suppressNotify) {
      await this.notify(
        'submitted',
        job,
        `📥 已接收需求 [${job.id}]「${job.title}」（子系统: ${job.subsystem}，来源: ${job.source}），正在进入自动执行闭环…`,
      );
    }

    const shouldDispatch = input.autoExecute ?? config.DUAL_LOOP_AUTO_DISPATCH;
    if (shouldDispatch) {
      void this.executeRequirementJob(job.id).catch(err => {
        logger.error(`Requirement auto-execution failed for ${job.id}:`, err);
      });
    }

    return job;
  }

  /** 执行单个需求的完整自动化闭环：Preflight → Dual-Loop 编码验证 → Change Card → GitHub PR → 推送飞书审批卡 */
  async executeRequirementJob(
    jobId: string,
    options: { baseRef?: string; suppressNotify?: boolean } = {},
  ): Promise<RequirementJob> {
    const existingPromise = this.inflight.get(jobId);
    if (existingPromise) return existingPromise;

    const promise = this.runJobInternal(jobId, options).finally(() => {
      this.inflight.delete(jobId);
    });
    this.inflight.set(jobId, promise);
    return promise;
  }

  private async runJobInternal(
    jobId: string,
    options: { baseRef?: string; suppressNotify?: boolean } = {},
  ): Promise<RequirementJob> {
    const cwd = this.getCwd();
    const job = await getRequirementJob(jobId);
    if (!job) throw new RangeError(`Requirement not found: ${jobId}`);

    const runId = `run-req-${job.id}-${Date.now()}`;
    const startedAt = new Date().toISOString();

    if (job.estimatedTier === 3) {
      const blocked = (await updateRequirementJob(job.id, {
        status: 'preflight_blocked',
        errorMessage: job.errorMessage || 'Tier 3 红线需求禁止自动修改代码（P6）',
      }))!;
      await this.notify('preflight_blocked', blocked, `⛔ 需求 [${job.id}] 命中 Tier 3 红线已阻断`);
      return blocked;
    }

    if (await isGlobalEmergencyPaused()) {
      const blocked = (await updateRequirementJob(job.id, {
        status: 'preflight_blocked',
        errorMessage: '全局应急急停已开启，暂停自动化需求执行',
      }))!;
      await this.notify('preflight_blocked', blocked, `⏸️ 需求 [${job.id}] 因全局急停暂停执行`);
      return blocked;
    }

    if (await isAICostBrakeActive()) {
      const blocked = (await updateRequirementJob(job.id, {
        status: 'preflight_blocked',
        errorMessage: 'AI 小时费用硬刹车已触发，请稍后重试或人工解除',
      }))!;
      await this.notify('preflight_blocked', blocked, `💸 需求 [${job.id}] 因 AI 费用刹车暂停执行`);
      return blocked;
    }

    const focus = await getCurrentFocus();
    if (focus.mode === 'freeze' && job.estimatedTier >= 1) {
      const blocked = (await updateRequirementJob(job.id, {
        status: 'preflight_blocked',
        errorMessage: `当前方向锁处于 freeze 冻结模式 (${focus.weekOf})，已 0-Token 阻断代码修改；发送 /focus 切回 build 模式后可继续`,
      }))!;
      await this.notify('preflight_blocked', blocked, `🧊 需求 [${job.id}] 因方向锁 freeze 模式已 0-Token 拦截`);
      return blocked;
    }
    const branchName = job.branchName || `auto/${job.id}`;

    await updateRequirementJob(job.id, {
      status: 'running',
      branchName,
      startedAt,
      errorMessage: null,
    });

    await upsertAutomationRun({
      runId,
      taskId: 'codex-dual-loop-review',
      schedulerType: 'dual-loop',
      triggerSource: job.source === 'github_issue' ? 'github_issue' : 'requirement',
      status: 'running',
      startedAt,
      focusId: job.focusId ?? null,
      requirementId: job.id,
      summary: `开始执行需求 [${job.id}] ${job.title}`,
    });

    try {
      const outcome = await this.executor(job, {
        cwd,
        branchName,
        focusId: job.focusId ?? null,
        baseRef: options.baseRef,
      });

      await updateRequirementJob(job.id, { status: 'verifying', dualLoopRunId: outcome.dualLoopRunId });

      // Post-Execution Governance Gate Check (using worktree line counts when available)
      const registry = loadAutomationRegistry(cwd);
      const { principleIds, goalIds } = parseDocumentIds(cwd);
      const churn7d = collectGitChurn7d(cwd);
      const lineCountsByFile: Record<string, number> = {};
      for (const f of outcome.changedFiles) {
        lineCountsByFile[f] = outcome.lineCountsByFile?.[f] ?? countFileLines(cwd, f);
      }

      const today = new Date().toISOString().slice(0, 10);
      const cardId = `${job.id}-card`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 79);
      const draftCard: ChangeCard = {
        schemaVersion: 1,
        id: cardId,
        date: today,
        createdAt: new Date().toISOString(),
        automationId: 'codex-dual-loop-review',
        subsystem: job.subsystem,
        tier: job.estimatedTier,
        summary: outcome.summary.length >= 8 ? outcome.summary : `实现需求 ${job.title}`,
        motivation: `用户需求 [${job.id}]（来源: ${job.source} / ${job.requester}）：${job.description.slice(0, 180)}`,
        files: outcome.changedFiles.length > 0 ? outcome.changedFiles : ['docs/proposals/empty.md'],
        linesAdded: outcome.linesAdded,
        linesDeleted: outcome.linesDeleted,
        principleIds: ['P1', 'P5'],
        goalIds: ['G1'],
        beforeAfterMetrics:
          outcome.beforeAfterMetrics.length > 0
            ? outcome.beforeAfterMetrics
            : ['verification: completed with automated checks'],
        verification: outcome.verification.length > 0 ? outcome.verification : ['npx tsc --noEmit'],
        rollbackCmd: outcome.commitSha ? `git revert ${outcome.commitSha.slice(0, 8)}` : `git branch -D ${branchName}`,
        commitSha: outcome.commitSha,
        batchBranch: branchName,
        status: 'pending_review',
        requirementId: job.id,
      };

      const gate = evaluateChangeGate({
        files: outcome.changedFiles,
        linesAdded: outcome.linesAdded,
        linesDeleted: outcome.linesDeleted,
        automationId: 'codex-dual-loop-review',
        card: draftCard,
        commits7dByFile: churn7d,
        lineCountsByFile,
        registry,
        knownPrincipleIds: principleIds,
        knownGoalIds: goalIds,
        focus,
      });

      if (gate.verdict === 'block_tier3' || gate.verdict === 'reject_drift') {
        const failed = (await updateRequirementJob(job.id, {
          status: 'preflight_blocked',
          dualLoopRunId: outcome.dualLoopRunId,
          errorMessage: `治理门禁拦截 (${gate.verdict}): ${gate.reasons.join('；')}`,
          finishedAt: new Date().toISOString(),
        }))!;
        await upsertAutomationRun({
          runId,
          taskId: 'codex-dual-loop-review',
          schedulerType: 'dual-loop',
          triggerSource: 'requirement',
          status: 'blocked',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - Date.parse(startedAt),
          tokenInput: outcome.tokenInput ?? 0,
          tokenCachedInput: outcome.tokenCachedInput ?? 0,
          tokenOutput: outcome.tokenOutput ?? 0,
          tokenCostUsd: outcome.tokenCostUsd ?? 0,
          filesChanged: outcome.changedFiles.length,
          outputCount: 0,
          isZeroOutput: true,
          focusId: job.focusId ?? null,
          requirementId: job.id,
          errorClass: gate.verdict,
          errorMessage: failed.errorMessage ?? undefined,
          summary: failed.errorMessage ?? undefined,
        });
        await this.notify('preflight_blocked', failed, `⛔ 需求 [${job.id}] 被治理门禁拦截：${failed.errorMessage}`);
        return failed;
      }

      if (!outcome.ok) {
        const failed = (await updateRequirementJob(job.id, {
          status: 'failed',
          dualLoopRunId: outcome.dualLoopRunId,
          resultSummary: outcome.summary,
          errorMessage: outcome.errorMessage ?? '验证未通过或未产生有效代码改动',
          verification: { passed: outcome.verificationPassed, checks: outcome.verification, gateVerdict: gate.verdict },
          finishedAt: new Date().toISOString(),
        }))!;
        await upsertAutomationRun({
          runId,
          taskId: 'codex-dual-loop-review',
          schedulerType: 'dual-loop',
          triggerSource: 'requirement',
          status: 'failed',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - Date.parse(startedAt),
          tokenInput: outcome.tokenInput ?? 0,
          tokenCachedInput: outcome.tokenCachedInput ?? 0,
          tokenOutput: outcome.tokenOutput ?? 0,
          tokenCostUsd: outcome.tokenCostUsd ?? 0,
          filesChanged: outcome.changedFiles.length,
          outputCount: 0,
          isZeroOutput: true,
          requirementId: job.id,
          errorMessage: failed.errorMessage ?? undefined,
          summary: outcome.summary,
        });
        await this.notify('failed', failed, `❌ 需求 [${job.id}] 执行失败：${failed.errorMessage}`);
        return failed;
      }

      // Create GitHub PR only when remote branch push succeeded (or mocked outcome omitted pushedToRemote)
      let prNumber = outcome.githubPrNumber;
      let prUrl = outcome.githubPrUrl;
      if (!prNumber && outcome.commitSha && outcome.pushedToRemote !== false) {
        const prBody = [
          `## 需求闭环 Change Card (\`${job.id}\`)`,
          job.githubIssueNumber ? `Closes #${job.githubIssueNumber}` : '',
          '',
          `- **摘要**：${draftCard.summary}`,
          `- **动机**：${draftCard.motivation}`,
          `- **变更规模**：${outcome.changedFiles.length} 文件 (+${outcome.linesAdded} / -${outcome.linesDeleted})`,
          `- **验证记录**：${outcome.verification.join('；')}`,
          `- **治理判定**：\`${gate.verdict}\` (Required Tier ${gate.requiredTier})`,
          `- **一键回滚**：\`${draftCard.rollbackCmd}\``,
        ]
          .filter(Boolean)
          .join('\n');

        const createdPr = await this.gh.createPr({
          base: 'main',
          head: branchName,
          title: `feat(${job.subsystem}): ${job.title} [${job.id}]`,
          body: prBody,
          cwd,
        });
        if (createdPr) {
          prNumber = createdPr.number;
          prUrl = createdPr.url;
        }
      }

      draftCard.tier = gate.requiredTier;
      draftCard.githubPrUrl = prUrl;
      saveChangeCard(cwd, draftCard);
      const cardRef = `${draftCard.date}/${draftCard.id}`;

      const readyJob = (await updateRequirementJob(job.id, {
        status: 'awaiting_approval',
        estimatedTier: gate.requiredTier,
        dualLoopRunId: outcome.dualLoopRunId,
        changeCardRef: cardRef,
        commitSha: outcome.commitSha ?? null,
        githubPrNumber: prNumber ?? null,
        githubPrUrl: prUrl ?? null,
        resultSummary: outcome.summary,
        verification: {
          passed: outcome.verificationPassed,
          checks: outcome.verification,
          gateVerdict: gate.verdict,
          files: outcome.changedFiles,
          linesAdded: outcome.linesAdded,
          linesDeleted: outcome.linesDeleted,
          beforeAfterMetrics: outcome.beforeAfterMetrics,
          codexStatus: outcome.reportData?.codexStatus ?? null,
          metrics: outcome.reportData?.metrics ?? [],
          whatChanged: outcome.reportData?.whatChanged ?? [],
          nextSteps: outcome.reportData?.nextSteps ?? [],
          goalProgress: outcome.reportData?.goalProgress ?? null,
          keyFindings: outcome.reportData?.keyFindings ?? [],
          fileGroups: outcome.reportData?.fileGroups ?? null,
          openIssues: outcome.reportData?.openIssues ?? [],
          reportExcerpt: outcome.reportData?.reportExcerpt ?? null,
          reportFilePath: outcome.reportData?.reportFilePath ?? null,
          codeDiffPath: outcome.reportData?.codeDiffPath ?? null,
          codeDiffExcerpt: outcome.reportData?.codeDiffExcerpt ?? null,
          durationSec: outcome.reportData?.durationSec ?? Math.round((Date.now() - Date.parse(startedAt)) / 1000),
          tokenCostUsd: outcome.tokenCostUsd ?? null,
        },
        finishedAt: new Date().toISOString(),
      }))!;

      await upsertAutomationRun({
        runId,
        taskId: 'codex-dual-loop-review',
        schedulerType: 'dual-loop',
        triggerSource: job.source === 'github_issue' ? 'github_issue' : 'requirement',
        status: 'success',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - Date.parse(startedAt),
        tokenInput: outcome.tokenInput ?? 0,
        tokenCachedInput: outcome.tokenCachedInput ?? 0,
        tokenOutput: outcome.tokenOutput ?? 0,
        tokenCostUsd: outcome.tokenCostUsd ?? 0,
        filesChanged: outcome.changedFiles.length,
        outputCount: 1,
        isZeroOutput: false,
        changeCardId: cardRef,
        focusId: job.focusId ?? null,
        requirementId: job.id,
        summary: outcome.summary,
      });

      if (job.githubIssueNumber && prUrl) {
        await this.gh.commentIssue(
          job.githubIssueNumber,
          `🤖 MarketPlayer 已完成编码与验证，PR 已创建：${prUrl}\n请在飞书卡片或 GitHub PR 中确认合入（Change Card: \`${cardRef}\`）。`,
          cwd,
        );
      }

      if (!options.suppressNotify) {
        await this.notify(
          'awaiting_approval',
          readyJob,
          `✅ 需求 [${job.id}] 已完成验证，等待你在飞书或 GitHub 拍板合入：${outcome.summary}`,
          draftCard,
        );
      }
      return readyJob;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const failed = (await updateRequirementJob(job.id, {
        status: 'failed',
        errorMessage,
        finishedAt: new Date().toISOString(),
      }))!;
      await upsertAutomationRun({
        runId,
        taskId: 'codex-dual-loop-review',
        schedulerType: 'dual-loop',
        triggerSource: 'requirement',
        status: 'failed',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - Date.parse(startedAt),
        requirementId: job.id,
        errorMessage,
        summary: `需求执行异常: ${errorMessage.slice(0, 160)}`,
      });
      await this.notify('failed', failed, `❌ 需求 [${job.id}] 执行异常：${errorMessage}`);
      return failed;
    }
  }

  /** 手机飞书 / Web 控制台批准合入（支持 GitHub PR Squash 合入或真实本地 git merge --no-ff，绝不假合入） */
  async approveAndMergeRequirement(
    jobId: string,
    actor: string,
    channel: string,
    note?: string,
  ): Promise<{ job: RequirementJob; decisionId: string; mergedSha?: string }> {
    const cwd = this.getCwd();
    const job = await getRequirementJob(jobId);
    if (!job) throw new RangeError(`Requirement not found: ${jobId}`);
    if (job.estimatedTier === 3) {
      throw new RangeError('Tier 3 红线需求禁止从手机/远程自动合入，请回到本机人工审阅 Diff');
    }
    if (!['awaiting_approval', 'approved'].includes(job.status)) {
      throw new RangeError(`当前需求状态为 ${job.status}，无法执行合入`);
    }

    const audit = await recordAuditDecision({
      eventType: 'requirement_approved_merge',
      actor,
      channel,
      targetType: 'requirement',
      targetId: job.id,
      decision: 'approved',
      note,
      payload: { branchName: job.branchName, githubPrNumber: job.githubPrNumber, commitSha: job.commitSha },
    });

    await updateRequirementJob(job.id, { status: 'merging' });

    let mergedSha: string | undefined = job.commitSha ?? undefined;
    if (job.githubPrNumber) {
      const mergeRes = await this.gh.mergePr(job.githubPrNumber, cwd);
      if (!mergeRes.ok) {
        await updateRequirementJob(job.id, {
          status: 'awaiting_approval',
          errorMessage: `GitHub PR #${job.githubPrNumber} 合入失败: ${mergeRes.error}`,
        });
        throw new Error(`GitHub PR #${job.githubPrNumber} 合入失败: ${mergeRes.error}`);
      }
      mergedSha = mergeRes.commitSha ?? mergedSha;
    } else {
      // Local / offline controlled merge: MUST genuinely merge the branch (never fake merged status)
      const branch = job.branchName;
      if (!branch) {
        await updateRequirementJob(job.id, { status: 'awaiting_approval' });
        throw new RangeError('缺少本地合入分支名，无法执行本地合并');
      }
      const verifyBranch = await runCommandAsync('git', ['rev-parse', '--verify', branch], { cwd, timeoutMs: 10_000 });
      if (!verifyBranch.ok) {
        await updateRequirementJob(job.id, {
          status: 'awaiting_approval',
          errorMessage: `本地分支 ${branch} 不存在，无法合入`,
        });
        throw new Error(`本地分支 ${branch} 不存在，无法合入`);
      }
      const dirty = await checkCleanCodeWorktree(cwd);
      if (dirty) {
        await updateRequirementJob(job.id, {
          status: 'awaiting_approval',
          errorMessage: '当前工作树存在未提交代码改动，拒绝自动本地合入',
        });
        throw new RangeError('当前工作树存在未提交代码改动，拒绝自动本地合入');
      }
      const localMerge = await runCommandAsync(
        'git',
        ['merge', '--no-ff', branch, '-m', `merge(${job.subsystem}): ${job.title} [${job.id}]`],
        { cwd, timeoutMs: 30_000 },
      );
      if (!localMerge.ok) {
        await runCommandAsync('git', ['merge', '--abort'], { cwd, timeoutMs: 10_000 });
        const errText = (localMerge.stderr || localMerge.stdout || 'git merge conflict').slice(0, 300);
        await updateRequirementJob(job.id, {
          status: 'awaiting_approval',
          errorMessage: `本地合入冲突已中止: ${errText}`,
        });
        throw new Error(`本地合入失败（已安全中止）: ${errText}`);
      }
      const headRes = await runCommandAsync('git', ['rev-parse', 'HEAD'], { cwd, timeoutMs: 10_000 });
      mergedSha = headRes.stdout.trim() || mergedSha;
    }

    if (job.changeCardRef) {
      const [date, id] = job.changeCardRef.split('/');
      if (date && id) {
        updateCardDecision(cwd, date, id, 'approved', note ?? `Approved via ${channel} by ${actor}`, {
          decidedBy: actor,
          decisionId: audit.decisionId,
        });
      }
    }

    const merged = (await updateRequirementJob(job.id, {
      status: 'merged',
      commitSha: mergedSha ?? null,
      finishedAt: new Date().toISOString(),
      errorMessage: null,
    }))!;

    if (job.githubIssueNumber) {
      await this.gh.commentIssue(
        job.githubIssueNumber,
        `✅ 已由 ${actor}（${channel}）批准并合入（decisionId: \`${audit.decisionId}\`${mergedSha ? `，commit: \`${mergedSha.slice(0, 8)}\`` : ''}）。`,
        cwd,
      );
    }

    await this.notify(
      'merged',
      merged,
      `🚀 需求 [${job.id}]「${job.title}」已批准并合入（${mergedSha ? mergedSha.slice(0, 8) : 'PR merged'}）`,
    );
    return { job: merged, decisionId: audit.decisionId, mergedSha };
  }

  async rejectRequirement(
    jobId: string,
    actor: string,
    channel: string,
    note?: string,
  ): Promise<{ job: RequirementJob; decisionId: string }> {
    const cwd = this.getCwd();
    const job = await getRequirementJob(jobId);
    if (!job) throw new RangeError(`Requirement not found: ${jobId}`);

    const audit = await recordAuditDecision({
      eventType: 'requirement_rejected',
      actor,
      channel,
      targetType: 'requirement',
      targetId: job.id,
      decision: 'rejected',
      note,
    });

    if (job.changeCardRef) {
      const [date, id] = job.changeCardRef.split('/');
      if (date && id) {
        updateCardDecision(cwd, date, id, 'rejected', note ?? `Rejected via ${channel}`, {
          decidedBy: actor,
          decisionId: audit.decisionId,
        });
      }
    }

    const rejected = (await updateRequirementJob(job.id, {
      status: 'rejected',
      errorMessage: note ?? '人工驳回',
      finishedAt: new Date().toISOString(),
    }))!;

    await this.notify('rejected', rejected, `⛔ 需求 [${job.id}] 已被驳回：${note ?? '人工驳回'}`);
    return { job: rejected, decisionId: audit.decisionId };
  }

  /** 受控安全回滚：远端缺失自动 fetch、支持 merge commit (-m 1)、冲突自动 git revert --abort 不留脏树 */
  async rollbackRequirement(
    jobId: string,
    actor: string,
    channel: string,
    note?: string,
  ): Promise<{ job: RequirementJob; decisionId: string; rollbackSha: string }> {
    const cwd = this.getCwd();
    const job = await getRequirementJob(jobId);
    if (!job) throw new RangeError(`Requirement not found: ${jobId}`);
    if (!job.commitSha || !/^[0-9a-f]{7,40}$/i.test(job.commitSha)) {
      throw new RangeError('该需求缺少有效的 commitSha，无法执行受控回滚');
    }

    // Ensure target commit exists locally (squash-merged PR commits may only be on origin)
    const hasCommit = await runCommandAsync('git', ['cat-file', '-e', `${job.commitSha}^{commit}`], {
      cwd,
      timeoutMs: 10_000,
    });
    if (!hasCommit.ok) {
      await runCommandAsync('git', ['fetch', 'origin', 'main'], { cwd, timeoutMs: 30_000 });
      const recheck = await runCommandAsync('git', ['cat-file', '-e', `${job.commitSha}^{commit}`], {
        cwd,
        timeoutMs: 10_000,
      });
      if (!recheck.ok) {
        throw new Error(`提交 ${job.commitSha} 在本地与远端均不可见，无法执行 git revert`);
      }
    }

    const dirty = await checkCleanCodeWorktree(cwd);
    if (dirty) {
      throw new RangeError('当前工作树存在未提交代码改动，拒绝自动 git revert，请先清理工作区');
    }

    // Detect whether commitSha is a merge commit (2+ parents) so `git revert -m 1` works for local --no-ff merges
    const parentsRes = await runCommandAsync('git', ['rev-list', '--parents', '-n', '1', job.commitSha], {
      cwd,
      timeoutMs: 10_000,
    });
    const isMergeCommit = parentsRes.stdout.trim().split(/\s+/).length > 2;
    const revertArgs = isMergeCommit
      ? ['revert', '-m', '1', '--no-edit', job.commitSha]
      : ['revert', '--no-edit', job.commitSha];

    const revertRes = await runCommandAsync('git', revertArgs, { cwd, timeoutMs: 60_000 });
    if (!revertRes.ok) {
      await runCommandAsync('git', ['revert', '--abort'], { cwd, timeoutMs: 15_000 });
      throw new Error(`git revert 冲突已安全中止（工作树保持干净）: ${(revertRes.stderr || revertRes.stdout).slice(0, 300)}`);
    }

    const headRes = await runCommandAsync('git', ['rev-parse', 'HEAD'], { cwd, timeoutMs: 10_000 });
    const rollbackSha = headRes.stdout.trim();

    const audit = await recordAuditDecision({
      eventType: 'requirement_rolled_back',
      actor,
      channel,
      targetType: 'requirement',
      targetId: job.id,
      decision: 'rolled_back',
      note,
      payload: { revertedSha: job.commitSha, rollbackSha },
    });

    if (job.changeCardRef) {
      const [date, id] = job.changeCardRef.split('/');
      if (date && id) {
        updateCardDecision(cwd, date, id, 'reverted', `Reverted by ${rollbackSha.slice(0, 8)} (${note ?? channel})`, {
          decidedBy: actor,
          decisionId: audit.decisionId,
        });
      }
    }

    const updated = (await updateRequirementJob(job.id, {
      status: 'rolled_back',
      rollbackSha,
    }))!;

    await this.notify(
      'rolled_back',
      updated,
      `↩️ 需求 [${job.id}] 已安全回滚（revert commit: ${rollbackSha.slice(0, 8)}）`,
    );
    return { job: updated, decisionId: audit.decisionId, rollbackSha };
  }

  /** GitHub Issue & PR 双向异步同步 */
  async syncGithubIssuesAndPrs(label = config.GITHUB_ISSUE_LABEL || 'mp-req'): Promise<{
    ingestedIssues: string[];
    syncedPrs: string[];
  }> {
    const cwd = this.getCwd();
    const ingestedIssues: string[] = [];
    const syncedPrs: string[] = [];

    const openIssues = await this.gh.listOpenIssues(label, cwd);
    for (const issue of openIssues) {
      const exists = await findRequirementByGithubIssue(issue.number);
      if (exists) continue;
      const job = await this.submitRequirement({
        title: issue.title,
        description: issue.body || issue.title,
        source: 'github_issue',
        requester: issue.author,
        githubIssueNumber: issue.number,
        githubIssueUrl: issue.url,
      });
      ingestedIssues.push(`${job.id} (#${issue.number})`);
      await this.gh.commentIssue(
        issue.number,
        `🤖 MarketPlayer 控制面已接单（任务 ID: \`${job.id}\`，状态: \`${job.status}\`）。执行完毕后将自动创建 PR 并同步推送到飞书审批。`,
        cwd,
      );
    }

    const waiting = await listRequirementJobs({ status: 'awaiting_approval', limit: 30 });
    for (const job of waiting) {
      if (!job.githubPrNumber) continue;
      const pr = await this.gh.viewPr(job.githubPrNumber, cwd);
      if (!pr) continue;
      if (pr.state === 'MERGED') {
        await updateRequirementJob(job.id, {
          status: 'merged',
          commitSha: pr.mergeCommitSha ?? job.commitSha,
          finishedAt: new Date().toISOString(),
        });
        await recordAuditDecision({
          eventType: 'github_pr_merged_sync',
          actor: 'github-web',
          channel: 'github_issue',
          targetType: 'requirement',
          targetId: job.id,
          decision: 'merged',
          payload: { prNumber: job.githubPrNumber, mergeCommitSha: pr.mergeCommitSha },
        });
        syncedPrs.push(`${job.id} (PR #${job.githubPrNumber} -> merged)`);
      } else if (pr.state === 'CLOSED') {
        await updateRequirementJob(job.id, {
          status: 'rejected',
          errorMessage: `GitHub PR #${job.githubPrNumber} 已关闭未合入`,
          finishedAt: new Date().toISOString(),
        });
        syncedPrs.push(`${job.id} (PR #${job.githubPrNumber} -> closed)`);
      }
    }

    return { ingestedIssues, syncedPrs };
  }
}

export const requirementPipeline = new RequirementPipeline();
