# MarketPlayer 人机协作与自动化变更治理规范

本规范是 [PRINCIPLES.md](../PRINCIPLES.md)、[GOALS.md](../GOALS.md) 与 [AUTOMATION_REGISTRY.json](../AUTOMATION_REGISTRY.json) 的执行手册，确保所有自动化迭代满足 **“3 分钟可读、护栏可控、一键可回滚、长期可维护”**。

---

## 1. 变更分级矩阵（Tier 0 ～ Tier 3）

| 级别 | 范围 | AI 自治权限 | 合入方式 | 人类介入 |
|---|---|---|---|---|
| **Tier 0** 观测与实验 | `experiments/**`、`reports/**`、`docs/research/**`、`docs/proposals/**`、`docs/changelog/**` | 自由运行，禁止修改生产代码 | 不进 `main` | 仅异常告警 / 日报一行汇总 |
| **Tier 1** 低风险常规迭代 | 明确 Bug 修复、单测、数据源兜底、配置化规则表（需在任务 `allowedPaths` 内、≤12 文件、净变动 ≤400 行且未触碰热区） | 编码 + CI + 产出 `Change Card` | 归并到当日唯一批次分支 `auto/daily-YYYY-MM-DD` | 次日早报 3 分钟确认后合入 `main`（或一键回退单条） |
| **Tier 2** 结构/功能/热区变更 | 新增功能、核心策略逻辑、依赖变更（`package.json`）、跨边界改动、或**触发热区熔断的文件** | **禁止直接改代码**：先写提案/研究笔记（`docs/research/` 或 `docs/proposals/`） | 经人类 `approved` 后进入实现 | 事前 30 秒拍板 `Adopt / Adapt / Reject` |
| **Tier 3** 绝对红线 | 实盘交易执行（`src/services/broker/**`、`src/services/futu/**`、`src/services/longbridge/**`、`src/services/binance/**`、`src/services/trading/**`、`src/queues/steps/order-interact.ts`、`brokers/**`）、风控与止盈止损（`src/services/risk/**`、`src/services/sl-tp/**`）、DB 迁移（`src/db/migrations/**`）、鉴权/入口/控制面/密钥（`src/auth/**`、`src/api/auth.ts`、`src/api/server.ts`、`src/api/routes/{index,account,governance}.ts`、`src/utils/encryption.ts`、`src/mcp/**`、`src/services/feishu/**`、`agents/harness/gates/**`、`.env*`）、宪法与治理配置（`PRINCIPLES.md`、`GOALS.md`、`AGENTS.md`、`AUTOMATION_REGISTRY.json`、`agents/harness/permissions.json`） | **硬阻断**：禁止自动化直接提交或合并；飞书手机端彻底禁止直接下单 | 人工审阅 Diff + 回滚预案后显式放行 | 强人工审批 |

---

## 2. 热区熔断机制（Hotspot Circuit Breaker）

防止单个文件在自动化微补丁下无限膨胀（如 `quality-filter.ts` 10 天修改 112 次、涨至 1,693 行）：

- **频次阈值**：生产文件（`src/**`、`public/js/**`）在过去 **7 天内修改 ≥ 5 次** → 自动升级为 **Tier 2**。
- **行数预警**：生产单文件超过 **800 行** → 门禁输出预警并要求在 Change Card 说明收敛计划。
- **行数硬熔断**：生产单文件超过 **1,200 行** → 禁止 Tier 1 自动追加代码，必须先提交架构重构/数据化提案并经人类批准。

---

## 3. 强制变更说明书（Change Card）

所有进入 `auto/daily-YYYY-MM-DD` 或 `main` 的自动化提交，必须通过 `npm run gov:card` 生成一张结构化卡片（落盘于 `docs/changelog/cards/YYYY-MM-DD/<id>.json`，同步汇总到 `docs/changelog/YYYY-MM-DD.md`），必填 5 类信息：

1. **来源与动机**：`automationId` + `motivation`（触发原因与原始证据）
2. **一页人话摘要**：`summary`（说明行为或规则变化，禁止只罗列文件名）
3. **影响范围**：`subsystem`、`tier`、`files`、`linesAdded`/`linesDeleted`
4. **验证与原则引用**：`principleIds`（如 `["P1", "P2"]`）、`goalIds`（如 `["G1"]`）、`beforeAfterMetrics`（含 guardrail）、`verification`
5. **一键回滚句柄**：`rollbackCmd`（例如 `git revert <sha>`）

---

## 4. 日常与周度 CLI 工作流

```bash
# 1. 查看系统可维护性健康度（分支/worktree/热区/超大文件/自动化异常）
npm run gov:health

# 2. 对当前变更执行治理门禁检查（Tier 判定 + 热区熔断 + Change Card 校验）
npm run gov:check -- --automation auto-news-push-gate-tuning --card docs/changelog/cards/2026-12-30/<id>.json

# 3. 创建一张结构化 Change Card 并刷新当日人类可读 Changelog
npm run gov:card -- \
  --automation codex-dual-loop-review \
  --subsystem quant \
  --tier 1 \
  --summary "为港股 K 线拉取增加限流退避与公开源兜底" \
  --motivation "连续 3 次观测到 Yahoo 429 导致回归回退至合成数据" \
  --principles P1,P5 \
  --goals G1 \
  --metric "quote_success_rate: 91% -> 99% (guardrail: test_pass 100% -> 100%)" \
  --verify "npm test -- tests/market-data-fallback.test.ts"

# 4. 生成每日 3 分钟《系统进化早报》（可加 --write 落盘，--send-feishu 推送飞书）
npm run gov:digest -- --write

# 5. 生成只读的仓库与僵尸任务清理清单（不自动执行破坏性操作）
npm run gov:cleanup-plan
```

---

## 5. 可视化控制与变更中心 + 飞书手机控制面

- **电脑端控制与变更中心**：`/dashboard/changes.html`（需要管理员权限，API：`/api/governance/*`）
  - 集中展示：系统护栏 KPI、🚀 需求下发与流水线（支持同步 GitHub `mp-req` Issues 与 PR 审批合入/回滚）、🧭 本周迭代方向锁（PG `iteration_focus` 单一运行态真源）、🔴 待拍板提案与热区熔断、🟡 Change Cards 与一键复制回滚、🎛 受管定时任务启停与应急急停。
- **飞书手机控制面（零公网 IP）**：详见 [feishu-mobile-control-setup.md](./feishu-mobile-control-setup.md)
  - 通过 `@larksuiteoapi/node-sdk` 出站 WebSocket 长连接提供 `/req`、`/reqs`、`/status`、`/digest`、`/focus`、`/pause`、`/resume`、`/stop`、`/sync-issues`、`/detail` 与 HMAC 签名交互卡片，**严格禁止飞书端直接下实盘单**。
