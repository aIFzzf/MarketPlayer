# AGENTS.md - Agent Team Structure v2.1

## 三层结构

```
commander（总指挥）
├── Harness Engine
│   ├── trigger-engine
│   ├── routing-policy
│   └── evaluator-agent
├── strategy-learning-agent  # 从dev团队独立，跨团队共享
│   - 基于evaluator评分和memory-store历史进行策略演化
│   - 提出hypothesis，驱动下一轮backtest
│   - 不参与当前候选信号的最终审批
│   - 学习链异步运行，不阻塞执行链
├── dev-commander
│   ├── app-agent
│   ├── pm-agent
│   ├── dev-agent
│   ├── test-agent（blocking gate）
│   │   - 角色：开发侧质量门禁
│   │   - 未通过不得触发deploy-hook
│   │   - override由dev-commander批准
│   ├── ops-agent
│   └── dev-learning-agent
└── fin-commander
    ├── 情报层
    │   ├── data-agent
    │   ├── strategy-agent
    │   └── market-agent
    ├── 研究层
    │   ├── quant-agent
    │   └── value-agent
    ├── 验证层
    │   ├── backtest-agent
    │   └── risk-agent（blocking gate）
    │       - 角色：硬闸门
    │       - 未通过不得进入调度层
    │       - override由commander批准
    └── 调度层
        └── fin-commander
```

## Agent 职责说明

### Harness Engine

- **trigger-engine**: 定时/事件触发入口
- **routing-policy**: 路由决策，四条链路独立调度
- **evaluator-agent**: 策略评估评分

### strategy-learning-agent

- 基于 evaluator 评分和 memory-store 历史进行策略演化
- 提出 hypothesis，驱动下一轮 backtest
- 不参与当前候选信号的最终审批
- 学习链异步运行，不阻塞执行链

### dev-commander

- **app-agent**: 技术开发 + 竞品分析 + GitHub开源框架调研
- **pm-agent**: 任务排期 + 进度跟踪
- **dev-agent**: 开发 + 修复 Bug
- **test-agent**: 自动化测试 + 验收 (blocking gate)
- **ops-agent**: 运维 + 监控
- **dev-learning-agent**: 工程侧学习（不参与策略学习）

### fin-commander

#### 情报层
- **data-agent**: 数据收集 + 清洗
- **strategy-agent**: 金融策略收集 + 策略研究 + TradingView 等平台调研
- **market-agent**: 综合分析 + 实时提醒

#### 研究层
- **quant-agent**: 短中线量化策略
- **value-agent**: 长线价值研究

#### 验证层
- **backtest-agent**: 回测验证
- **risk-agent**: 风控审核 (blocking gate)
  - 硬闸门，未通过不得进入调度层
  - override 必须由 commander 批准并写入 memory-store

#### 调度层
- **fin-commander**: 任务分发 + 结果汇总

## Agent Index

| agent_id | label | 层级 | 上级 | blocking_gate |
|---------|-------|------|------|---------------|
| commander | commander | L0 | 用户 | - |
| trigger-engine | harness/trigger | L1 | commander | - |
| routing-policy | harness/routing | L1 | commander | - |
| evaluator-agent | harness/evaluator | L1 | commander | - |
| strategy-learning-agent | shared/strategy-learning | L1 | commander | - |
| fin-commander | fin/commander | L2 | commander | - |
| dev-commander | dev/commander | L2 | commander | - |
| data-agent | fin/intel/data | L3 | fin-commander | - |
| strategy-agent | fin/intel/strategy | L3 | fin-commander | - |
| market-agent | fin/intel/market | L3 | fin-commander | - |
| quant-agent | fin/research/quant | L3 | fin-commander | - |
| value-agent | fin/research/value | L3 | fin-commander | - |
| backtest-agent | fin/verify/backtest | L3 | fin-commander | - |
| risk-agent | fin/verify/risk | L3 | fin-commander | ✅ |
| pm-agent | dev/coord/pm | L3 | dev-commander | - |
| app-agent | dev/exec/app | L3 | dev-commander | - |
| dev-agent | dev/exec/dev | L3 | dev-commander | - |
| test-agent | dev/support/test | L3 | dev-commander | ✅ |
| ops-agent | dev/support/ops | L3 | dev-commander | - |
| dev-learning-agent | dev/support/learning | L3 | dev-commander | - |

## Blocking Gate

共 2 个 blocking gate：
- **risk-agent**: 金融硬闸门，override 需 commander 批准
- **test-agent**: 开发质量门禁，override 需 dev-commander 批准

## 人机协作与治理宪法（Single Source of Truth）

所有 Agent（含 Codex / Antigravity / OpenClaw / 应用内定时任务）在发起任何代码改动前，必须遵守以下唯一权威文件（只引用不复制）：

- **决策宪法**：[PRINCIPLES.md](./PRINCIPLES.md)（`P1`–`P6`，冲突时靠前者优先；仅人类可修改）
- **目标与护栏**：[GOALS.md](./GOALS.md)（`G1`–`G4` 及子系统可维护性护栏）
- **自动化总表**：[AUTOMATION_REGISTRY.json](./AUTOMATION_REGISTRY.json)（未登记任务禁止自动写仓）
- **人机协作手册**：[docs/human-machine-collaboration.md](./docs/human-machine-collaboration.md)（Tier 0–3 权限、热区熔断、Change Card、`auto/daily-YYYY-MM-DD` 日批次与早报机制）

任何自动化代码提交前必须通过 `npm run gov:check` 校验，并为变更生成结构化 `Change Card`（`npm run gov:card`）。

---

## 开发顺序

1. Phase 1: Multi-Agent 执行链跑通 ✅
2. Phase 2: 学习迭代闭环 + routing-policy + 状态机 ✅
3. Phase 3: 权限模型 + 审计 + 异常升级 + 人机协作治理闭环

---

## 双模型审核闭环（Helium → GPT-6.3-Astra）

- 总控与审核端：Antigravity（Gemini Helium）；执行端：`codex` CLI（`gpt-6.3-astra`，强制覆盖为 `workspace-write` / `read-only`）。
- 操作入口与完整协议：见 [`.agents/skills/gpt-review-loop/SKILL.md`](.agents/skills/gpt-review-loop/SKILL.md) 与 `scripts/dual-loop/cli.mjs`。
- 全量操作留痕：双写至 `reports/dual-loop/runs/<runId>/` 与 `memory-store.db`（`audit_log` / `agent_logs` / `state_transitions`），可在 MarketPlayer `/dashboard/dual-loop.html` 查看。
- **GitHub 提交硬门禁**：GPT 严禁直接 `git commit` 或 `git push`；只有 Helium 完成原始证据核验并记录 `verdict=approved` + 文件指纹校验通过后，才能通过 `node scripts/dual-loop/cli.mjs commit` 提交与推送。

---

更新时间: 2026-12-30
