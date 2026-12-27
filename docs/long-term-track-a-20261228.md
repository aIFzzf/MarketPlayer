# 美股长线 Track A 实施与核验报告（2026-12-28）

- **状态**：已完成实现、历史对账、单测与类型检查；**未启用 cron、未接入实盘、未改动冻结策略 `HG` / `H1` 信号逻辑**。
- **冻结原则**：严格锁定 `HG` 与 `H1` 原有入场/出场/仓位规则；严禁在 `2007–2026` 上新增 `H33+` 或调参。
- **主配置档位（已拍板平衡档）**：**`20% SPY（含息总回报） + 80% H1 + 低摩擦现金扫单（Rf − 35bp）`**，并列保留 `HG` / `H1` 的 `0%` 现金纯策略账本做对照。
- **主评估口径（废除零利率夏普 > 1.5 硬闸门）**：统一输出 **扣滞后 3 月期美债超额夏普（Excess Sharpe）**、**净年化（含扫单与 0% 现金两列）**、**收盘最大回撤（Max Close DD）**。

---

## 一、变更文件清单

| 类型 | 文件路径 | 说明 |
|---|---|---|
| 新增 | [cash-sweep.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/cash-sweep.ts) | 解耦的低摩擦现金扫单账本（`CashSweepLedger`、`applyCashSweepOverlay`、`loadH15RatesForDates`、`reconstructIdleCashFromRun`），日复利 `max(0, Rf - spreadBps/100)`，不阻塞股票买单、不收股票 5bp+$5+5bp 滑点、无 T+3/T+2/T+1 锁定期 |
| 新增 | [balanced-portfolio.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/balanced-portfolio.ts) | 平衡档模板（`BALANCED_TEMPLATE`：`20% SPY + 80% H1 + Rf-35bp`）、严格月末与 ±5% 容差带再平衡引擎、统一报告与 `Rf - 0/-35/-50bp` 敏感性分析 |
| 新增 | [forward-paper-ledger.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/forward-paper-ledger.ts) | `2026-12-28` 前瞻纸面双账本脚手架（`paper_record_only`，强制 `cronEnabled: false`、`liveOrdersEnabled: false`），隔离记录 `HG`、`H1`、`balanced-20spy-80h1` 信号/模拟成交/费用/分红/扫单利息与双源行情校验占位 |
| 新增 | [long-term-track-a-report.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/scripts/long-term-track-a-report.ts) | 离线对账脚本：读取 HTV `HG`（`20261227-235719`）、`H1`（`20261227-235831`）、`benchmark-daily.csv`、`h15-3m-20261217.csv`，生成对账 JSON/CSV 并首次播种 `forward-ledger.json` |
| 修改 | [momentum-replacement.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/momentum-replacement.ts) | 显式弃用/隔离 `allowSwitch` 旧语义（导出 `ALLOW_SWITCH_LEGACY_DEPRECATED = true`、`withinSeatVolatilityBudget`、`assertFrozenBaselineNoSwitch`），保持 `H30` 与既有单测 100% 向后兼容 |
| 修改 | [weekly-momentum.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/weekly-momentum.ts) | `MomentumRules` 新增可选 `lowFrictionCashSweep?: { spreadBps: number }`（与旧 SHV `cashSweep?: boolean` 严格互斥，避免重复计息） |
| 修改 | [weekly-momentum-replay.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/weekly-momentum-replay.ts) | 接入可选只读叠加的 `lowFrictionCashSweep`（输出 `cashSweepCurve` / `cashSweepLedger` / `dailyCash`，不写入交易现金池，保证 `equityCurve`/`trades`/`signals` **零漂移**）；标注并核验 `planFunds` 释放失败分支 |
| 新增 | [long-term-track-a.test.ts](file:///Users/zhengzefeng/Person/MarketPlayer/tests/long-term-track-a.test.ts) | 9 项全面单测（冻结基线校验、`allowSwitch` 弃用、`cashSweep` 零漂移与复利敏感性、`planFunds` 释放失败回归测试、平衡档月末/容差带再平衡数学、统一报告口径、前瞻账本原子持久化与防篡改） |
| 产物 | [reconciliation-20261228.json](file:///Users/zhengzefeng/Person/MarketPlayer/reports/long-term-track-a/reconciliation-20261228.json) / [.csv](file:///Users/zhengzefeng/Person/MarketPlayer/reports/long-term-track-a/reconciliation-20261228.csv) | 4 窗口对账结果、敏感性表、再平衡费用敏感性 |
| 产物 | [forward-ledger.json](file:///Users/zhengzefeng/Person/MarketPlayer/reports/long-term-track-a/forward-ledger.json) | 自 `2026-12-24` 锚点播种的纯记录型前瞻账本（`entries: []`，等待 `2026-12-28` 首日收盘） |

---

## 二、`planFunds` 缺陷归因与 `allowSwitch` 隔离说明

### 1. `planFunds` 归因（HTU → HTV 差异核验）

- 早期审查报告 [long-term-strategy-review-20261227.md](file:///Users/zhengzefeng/Person/MarketPlayer/docs/long-term-strategy-review-20261227.md)（针对中断的 `HTU` 批次）指出：`weekly-momentum-replay.ts` 中 `planFunds` 曾无条件执行 `for (const item of fundBuys) item.action = 'skipped_cash'; fundBuys = []; return;`，即使 `releaseFunds` 一股未卖也会误杀当月防守 ETF 买入。
- 核查当前仓库代码（`HTV` 修订后，第 950–961 行）：该修复**已在 `HTV` 批次合入**，即仅当 `if (released)` 为真时才跳过 `fundBuys`（避免同一天同时卖/买防守基金）；当 `released === false`（例如风险预算拒绝替换）时，保留 `fundBuys` 并调用 `remainingAfterOrders(holdings.cash + proceeds, stockOrderCosts)` 重新核算剩余可用现金。
- **对 `HG` / `H1` 的影响**：`0.00pp`（两者均未启用 `releaseFunds` / `marginalRelease` / `leaderRelease`，已由 `assertFrozenBaselineNoSwitch` 断言锁死）。
- **对 `H30` 的影响（参考 `HT-Review.md`）**：全期 79 笔资金申请中仅 11 笔通过波动风险预算并成交，其余 68 笔未释放防守基金且保留可执行月度 ETF 买入；`H30` 全期超额夏普为 `0.877`（vs `H23` `0.913`），未改善收益，继续保持冻结归档。
- **回归验证**：`tests/long-term-track-a.test.ts` 新增专门用例——持有 `IEF.US` 时遇到高波动股 `AAA.US` 触发 `releaseFunds` 并被波动预算拒绝（`替换通过 === 0`），验证 `IEF.US` 未被释放且当月 `GLD.US` **成功 `entered` 而非被误杀为 `skipped_cash`**。

### 2. `allowSwitch` 弃用与隔离

- 旧版 `HTU`（`H18/H20`）的 3 参数 `allowSwitch(stockReturn, fundReturn, friction)` 拿过去 63 日已实现涨幅与 ~0.2% 摩擦比较，放行率 100%（25/25、27/27），属于无效空操作（no-op）。
- 当前 `HTV` 的 4 参数签名比较 `orderWeight * stockVol <= seatWeight * marketVol`（`H30` 放行 11/79）。
- Track A 在 [momentum-replacement.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/momentum-replacement.ts) 中：
  - 导出 `ALLOW_SWITCH_LEGACY_DEPRECATED = true`；
  - 将逻辑抽出为语义清晰的 `withinSeatVolatilityBudget(...)`；
  - 给 `allowSwitch` 加上 `@deprecated` JSDoc 隔离说明（仅兼容已归档 `H30` 与既有 `tests/ht-replacement.test.ts`）；
  - 导出 `assertFrozenBaselineNoSwitch(...)` 防止冻结基线 `HG`/`H1` 误开替换规则。

---

## 三、历史对账结果（vs `docs/long-term-next-step-plan-20261228.md`）

> 闲置现金均值重建误差：`HG` **28.36%**（`cash-utilization.csv` 为 28.34%，偏差 +0.02pp；计划文档引用 28.07%，偏差 +0.29pp）；`H1` **25.98%**（`cash-utilization.csv` 为 25.97%，偏差 +0.01pp；计划文档引用 25.67%，偏差 +0.31pp）。GPT-6.3-Astra 核验确认差异仅来自 2 笔并购应收递延（`HG`: `AGN-OLD.US`/`WYE.US`；`H1`: `WYE.US`/`TWC.US`，各 5 个在途交易日），按 `payable` 递延后与 `cash-utilization.csv` 误差为 **< 2e−13 pp**。所有重叠收益/回撤指标与计划文档对齐至 **≤ 0.0115pp**，夏普指标对齐至 **≤ 0.0017**（远低于 0.3pp 目标）。

### 1. 全期 `2007–2026`（2007-01-03 至 2026-12-24，5,027 个交易日）

| 策略 | 净年化 | 计划文档参考 | 最大回撤 | 年化波动 | 扣美债夏普 | 零利率夏普 | 误差 |
|---|---:|---:|---:|---:|---:|---:|---:|
| `SPY` 含息基准 | 10.61% | 10.61% | 55.09% | 19.54% | 0.531 | 0.615 | **0.00pp** |
| `60/40` 含息基准 | 7.93% | 7.93% | 32.53% | 10.98% | 0.602 | 0.751 | **0.00pp** |
| `HG`（0% 现金） | 9.04% | 9.04% | 12.03% | 8.55% | 0.865 | 1.057 | **0.00pp** |
| `HG` + 扫单（Rf−35bp） | 9.35% | 9.35% | 11.95% | 8.40% | 0.912 | 1.108 | **0.00pp** |
| `H1`（0% 现金） | 8.81% | 8.81% | 10.68% | 7.91% | 0.901 | 1.109 | **0.00pp / −0.001** |
| `H1` + 扫单（Rf−35bp） | 9.07% | 9.06% | 10.54% | 7.77% | 0.946 | 1.158 | **+0.01pp** |
| **`20% SPY + 80% H1 + 扫单`（严格月末）** | **9.52%** | **9.52%** | **15.18%** | **8.61%** | **0.910** | **1.101** | **0.00pp** |
| `20% SPY + 80% H1 + 扫单`（±5% 容差带） | 9.56% | — | 13.69% | 8.65% | 0.910 | 1.100 | 仅再平衡 3 次 |

### 2. 多窗口汇总（来源：[reconciliation-20261228.csv](file:///Users/zhengzefeng/Person/MarketPlayer/reports/long-term-track-a/reconciliation-20261228.csv)）

| 窗口 | `SPY TR`（年化/回撤/超额夏普） | `60/40 TR` | `H1 + 扫单 (Rf−35bp)` | **`20% SPY + 80% H1 + 扫单`（月末）** |
|---|---:|---:|---:|---:|
| `2007–2026` | 10.61% / 55.09% / 0.531 | 7.93% / 32.53% / 0.602 | 9.07% / 10.54% / 0.946 | **9.52% / 15.18% / 0.910** |
| `2012–2026` | 14.38% / 33.69% / 0.788 | 9.25% / 21.26% / 0.779 | 10.20% / 8.08% / 1.050 | **11.13% / 10.53% / 1.082** |
| `2015–2026` | 13.11% / 33.69% / 0.664 | 8.43% / 21.26% / 0.621 | 9.21% / 8.08% / 0.894 | **10.11% / 10.53% / 0.929** |
| `2022–2026` | 10.66% / 24.47% / 0.430 | 5.93% / 20.92% / 0.202 | 9.43% / 6.51% / 0.677 | **9.82% / 7.63% / 0.680** |

### 3. 利差敏感性与再平衡摩擦（`2007–2026`）

| 策略 | `Rf − 0bp`（年化 / 超额夏普 / 累计利息） | `Rf − 35bp` | `Rf − 50bp` |
|---|---:|---:|---:|
| `HG` | 9.40% / 0.921 / $37,740.98 | 9.35% / 0.912 / $32,616.75 | 9.33% / 0.910 / $30,839.30 |
| `H1` | 9.11% / 0.955 / $30,531.53 | 9.07% / 0.946 / $26,278.58 | 9.05% / 0.944 / $24,795.78 |
| `20% SPY + 80% H1` | 9.56% / 0.916 / $26,688.58 | 9.52% / 0.910 / $22,978.51 | 9.51% / 0.909 / $21,683.41 |

> 注：`20% SPY + 80% H1` 行的累计利息采用**含扫单 vs 不含扫单的实际月末再平衡净值差**（非 `0.8 × H1 利息` 线性近似），已按 GPT-6.3-Astra Round 1 审查意见修复。

- **再平衡手续费（5bp 单边）影响**：
  - 严格月末再平衡（239 次）：`9.5227%` → `9.5200%`（**−0.003pp/年**）
  - ±5% 容差带（仅 3 次：`2008-10-31`、`2014-03-31`、`2020-11-30`）：`9.5591%` → `9.5587%`（**−0.0004pp/年**）

---

## 四、`2026-12-28` 前瞻纸面双账本与 3m / 6m / 12m 验收标准

- **安全约束**：`executionMode: "paper_record_only"`、`cronEnabled: false`、`liveOrdersEnabled: false`；写入前强制 `assertRecordOnlySafety(...)`，阻止回填 `< 2026-12-28` 数据与重复日期覆盖。
- **三本并行隔离账本**：`HG`（0% + 扫单）、`H1`（0% + 扫单）、`balanced-20spy-80h1`（20% SPY + 80% H1 + 扫单，同时记录严格月末与 ±5% 容差带触发标志）。
- **双源行情校验占位**：每日记录 `dualSourceCheck`（`primarySource` / `secondarySource` / `maxAbsDiffPct` / `status: pending_secondary | verified | mismatch`）。

| 里程碑 | 期限 | 验收重点（只看标准，不因短期回撤改参） |
|---|---|---|
| **3 个月** | `2027-03` | 仅验收工程链路零事故、双源行情交叉校验稳定、拆股/分红除权准确、现金扫单日计息与再入场零阻塞、单边滑点误差可控（**不评判年化或夏普**） |
| **6 个月** | `2027-06` | 初步复核平衡档前瞻净值与 `SPY`/`60/40` 对比、实际回撤是否保持在预算内（正常参考 ≤ 15%–16%）、单边滑点偏差 ≤ 3–5bp；结合独立 `value-agent` 研究线结果评估是否申请小资金灰度 |
| **12 个月** | `2027-12` | 完整年度前瞻评审；若准备小比例实盘灰度（10%–20%），必须先纳入税务/预扣税测算并通过 `risk-agent` 硬闸门审批 |

---

## 五、测试与双模型核验记录

- `npx tsc --noEmit`：通过（0 errors）。
- `npx jest tests/long-term-track-a.test.ts tests/ht-replacement.test.ts tests/ht-utilization.test.ts`：3 suites / 20 tests 全部通过。
- 双模型审核闭环（`node scripts/dual-loop/cli.mjs`）：`runId = track-a-longterm-20261228`（落盘于 `reports/dual-loop/runs/track-a-longterm-20261228/` 与 `memory-store.db`）。
  - **Round 1（GPT-6.3-Astra，`codexSessionId = 01a2b86a-8a29-7f53-9135-d574654fc4f3`）**：23 条命令全部退出码 0、`policyViolation = false`、触发 300s 超时前已产出独立证据 `reports/long-term-track-a/audit-round-1/{comparison.csv,compare.log,probes.json,inputs.sha256,jest.log,tsc.log}`。
  - **核验确认通过**：`HG`/`H1` 配对回放 5,027 日 0 差异（signals/trades/equityCurve/incomeLedger SHA-256 完全一致）；`planFunds` 拒绝/放行两分支行为均正确；`comparison.csv` 192 个数值字段 4 位小数完全一致；平衡档最大收益/回撤偏差 `0.0077pp`。
  - **已修复 GPT Round 1 发现的 3 处边界细节**：
    1. `balanced-portfolio.ts`：平衡档敏感性 `totalInterest` 改用含扫单 vs 无扫单实际净值差（修复线性近似 `$8.00 vs $9.60` 偏差）；
    2. `balanced-portfolio.ts`：`drift_band` 边界加 `+ 1e-12` 容差，消除 IEEE-754 浮点误差导致的 `15%` 触发而 `25%` 不触发的不对称；
    3. `cash-sweep.ts` 与 `forward-paper-ledger.ts`：补齐 `rate.asOf < day.date` 滞后校验以及 ISO 日期格式 / `assertRecordOnlySafety` 对历史条目顺序与唯一性的校验。
