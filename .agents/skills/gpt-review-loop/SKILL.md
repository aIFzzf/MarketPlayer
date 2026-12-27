---
name: gpt-review-loop
description: Autonomous dual-model review loop where Gemini Helium (Antigravity) orchestrates and audits GPT-6.3-Astra (Codex CLI) to reach a user's overall goal, records every GPT action in MarketPlayer (reports/dual-loop + memory-store.db + /dashboard/dual-loop.html), and blocks all GitHub commits/pushes until Helium approves the verified file fingerprint.
---

# Gemini Helium ↔ GPT-6.3-Astra 自主审核闭环协议

当用户给出一个**总目标**并要求你（Gemini Helium）驱动 GPT 执行测试/修改、审核问题、持续优化并在确认 OK 后再提交 GitHub 时，必须严格按本协议执行。

## 1. 启动闭环

先明确可验证的验收标准（`--criteria`）和允许改动范围（`--allowed-path`），初始化运行记录：

```bash
node scripts/dual-loop/cli.mjs init \
  --goal "<用户的总目标>" \
  --criteria "<可验证验收标准1>" \
  --criteria "<可验证验收标准2>" \
  --allowed-path "<目录或文件>" \
  --sandbox workspace-write \
  --max-rounds 5
```

记录返回的 `runId`。默认使用 `gpt-6.3-astra`、`xhigh`、`workspace-write`（显式覆盖本机 `~/.codex/config.toml` 的 `danger-full-access`）。

- 纯分析/审计/核验轮次使用 `--sandbox read-only`。
- 本命令需要访问 `~/.codex` 登录态和联网调用 OpenAI，如在受限沙盒下报错，仅对 `node scripts/dual-loop/cli.mjs run-round ...` 单独申请放行。

## 2. 下发执行轮次

每轮明确写清：要跑的命令、必须输出的原始证据文件（CSV/JSON/日志）、禁止事项（禁止 `git commit` / `git push` / 改动无关脏文件 / 绕过 `risk-agent` 或 `test-agent`）：

```bash
node scripts/dual-loop/cli.mjs run-round \
  --run-id <runId> \
  --task "<本轮任务单>" \
  --timeout-sec 1800
```

- 同一问题的连续修复自动 `codex exec resume <codexSessionId>` 保持上下文。
- **上下文防污染**：如果发现 GPT 陷入错误假设或切换研究方向，先执行 `node scripts/dual-loop/cli.mjs reset-session --run-id <runId> --reason "..."`，下一轮自动开新会话并喂精简 handoff。

## 3. 证据驱动审核（严禁只看 GPT 总结）

每轮完成后，**Gemini Helium 必须亲自核验**：
1. `run-round` 输出的 `policyViolation`（若 `violated: true`，立刻停止闭环并向用户汇报，不得 `approved`）。
2. `rounds/round-NN/diff.patch` 与 `changedFiles`（确认没乱动无关文件）。
3. `events.jsonl` / `events.ndjson` 中的关键命令及退出码（确认没有跳过或掩盖失败）。
4. GPT 声称的所有关键指标对应的**原始 CSV/JSON/日志**（口径、滑点、结算、样本内外区间、边界条件）。

## 4. 写入 Helium 审核结论

- **未达标、继续优化**：
```bash
node scripts/dual-loop/cli.mjs review \
  --run-id <runId> \
  --verdict continue \
  --analysis "<根因分析>" \
  --issues "<问题1>" \
  --next-step "<下一步具体测试或修复指令>" \
  --evidence "<已核验的原始文件路径>"
```
然后回到步骤 2，直到达标或触发停机条件。

- **全部验收通过（放行 GitHub 提交）**：
```bash
node scripts/dual-loop/cli.mjs review \
  --run-id <runId> \
  --verdict approved \
  --analysis "<全部验收通过的证据总结>" \
  --evidence "<已核验文件1,文件2>" \
  --files "<准备提交的精确文件列表,逗号分隔>" \
  --verification-passed
```

- **硬停机（不得擅自绕过）**：
  - 达到 `maxRounds`（默认 5）或连续 2 轮无显著收益 → 停机汇报当前最佳结果与瓶颈；
  - 触发 `policy_violation` → 停机汇报；
  - 涉及实盘准入、风控 override（`risk-agent`）、测试门禁 override（`test-agent`）或冻结策略变更（例如 `HG/H1`）→ 标记 `--verdict blocked` 并请用户拍板。

## 5. 审核 OK 后才能提交 GitHub

**绝对禁止**直接跳过 `cli.mjs commit` 执行 `git commit` / `git push`：

```bash
node scripts/dual-loop/cli.mjs commit \
  --run-id <runId> \
  --message "<commit message>" \
  --files "<与 review --files 完全一致的文件列表>" \
  --verify "<提交前复核测试命令>" \
  --push
```

该命令会再次校验 `status === approved`、`reviewer === gemini-helium`、`verificationPassed === true`、文件 SHA-256 指纹未改动、以及 `--verify` 退出码为 0，然后把 commit SHA 与 push 结果同步写入 `events.ndjson` 和 `memory-store.db`。

## 6. 审计可见性

所有 GPT 操作、命令退出码、文件变更、Helium 审核与 Git 门禁事件均自动落盘并展示于：
- MarketPlayer 页面：`/dashboard/dual-loop.html`
- MarketPlayer API：`/api/dual-loop/runs`
- 本地 SQLite：`memory-store.db`（`audit_log`、`agent_logs`、`state_transitions`）
- 原始证据目录：`reports/dual-loop/runs/<runId>/`（已加入 `.gitignore`，不污染 GitHub）
