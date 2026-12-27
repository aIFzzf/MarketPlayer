# Dual-Loop Orchestrator (Gemini Helium → GPT-6.3-Astra Codex)

让 **Antigravity (Gemini Helium)** 作为审核与总控端，通过本机 `codex exec` / `codex exec resume` 驱动 **GPT-6.3-Astra** 执行开发与测试，并将每一步操作完整记录到：

1. `reports/dual-loop/runs/<runId>/`（`run.json`、`events.ndjson`、每轮 `task.md` / `events.jsonl` / `result.json` / `diff.patch` / `review.json`）
2. `memory-store.db`（复用 MarketPlayer 现有的 `audit_log`、`agent_logs`、`state_transitions` 表）
3. MarketPlayer Web 页面：`/dashboard/dual-loop.html`（接口：`/api/dual-loop/runs`）

## 核心安全约束

- 本机 `~/.codex/config.toml` 默认是 `sandbox_mode = "danger-full-access"`，本脚本**显式覆盖**为 `workspace-write`（或 `read-only`）。
- 每轮执行前/后快照 `HEAD`、分支、上游远端 HEAD 与文件状态；一旦检测到 GPT 提交、推远端、切分支、或执行危险 git 命令，立刻标记为 `policy_violation` 并拦截闭环。
- `commit` 子命令是**唯一**允许提交 GitHub 的入口，强制校验：
  1. `status === "approved"` 且 `latestReview.reviewer === "gemini-helium"`
  2. `latestReview.verificationPassed === true`
  3. `--files` 与审核通过的文件清单完全一致，且 SHA-256 指纹未变化
  4. 可选 `--verify "<cmd>"` 退出码为 0

## 常用命令

```bash
# 1. 创建任务
node scripts/dual-loop/cli.mjs init \
  --goal "你的总目标" \
  --criteria "验收条件 1" \
  --criteria "验收条件 2" \
  --allowed-path "src/services/quant/" \
  --max-rounds 5

# 2. 执行一轮 GPT 测试/修改（首轮建会话，后续自动 resume）
node scripts/dual-loop/cli.mjs run-round \
  --run-id <runId> \
  --task "本轮具体执行指令与证据要求"

# 3. 记录 Helium 审核结论
node scripts/dual-loop/cli.mjs review \
  --run-id <runId> \
  --verdict continue \
  --analysis "根因分析" \
  --issues "发现的问题" \
  --next-step "下一步要求"

# 4. 全部验证通过后放行（需显式文件列表与 --verification-passed）
node scripts/dual-loop/cli.mjs review \
  --run-id <runId> \
  --verdict approved \
  --analysis "全部原始证据核验通过" \
  --files "path/to/a.ts,path/to/b.ts" \
  --verification-passed

# 5. 仅在 approved 且指纹未变时提交（加 --push 才会推到 GitHub）
node scripts/dual-loop/cli.mjs commit \
  --run-id <runId> \
  --message "feat: ..." \
  --files "path/to/a.ts,path/to/b.ts" \
  --verify "npm test -- tests/..." \
  --push
```
