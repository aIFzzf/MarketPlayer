# MarketPlayer v2 重构与开发方案

**目标**：实现「实时全球资讯获取 → 实时行情/K线/MACD/筹码分布分析 → AI 推荐决策 → Web 交易台可视化确认 → 长桥（Longbridge）Mode A 自动下单（含止损/止盈 OCO 保护）」的完整闭环。

---

## 1. 模块现状诊断（重构前审查结论）

### 1.1 全球新闻模块（`src/services/news/`、`src/services/scheduler/`）
- **现有基础**：已接入美股（Finnhub / Alpha Vantage / Yahoo RSS）、港股（Yahoo RSS）、A股（东方财富）、BTC（CoinGecko / CoinDesk / Cointelegraph）、宏观（Fed / ECB / IMF / Google News），具备三层适配器架构。
- **核心问题**：
  1. **空标的 1 小时全局屏蔽 Bug**：`news-fetcher.ts` 将 `item.symbols?.[0] || ''` 传入 `preFilter()`，`google-news-*` 等无标的资讯会写入 `news:recent::${market}`，导致该市场后续所有无标的资讯被静默丢弃 1 小时。
  2. **轮询慢与闭市盲区**：美/港/A 股 5 分钟轮询、BTC 4 小时轮询；`isMarketOpen()` 在盘前/盘后直接跳过抓取，漏掉盘后财报与突发事件。
  3. **缺少价格上下文 & 错误静默**：AI 分析未注入实时股价与涨跌幅；数据源异常统一 `catch` 返回 `[]`，无法触发告警与熔断。

### 1.2 行情、K 线、MACD 与筹码分布（`src/services/longbridge/`、`src/services/futu/`）
- **SDK 能力**：已安装的 `longport@^3.0.22` 原生包含 `QuoteContext`，支持实时报价/WebSocket 推送（`quote` / `setOnQuote` / `subscribe`）、日/周/月 K 线（`candlesticks` + `Period.Day/Week/Month`）、换手率与股本数据（`calcIndexes` / `staticInfo`）。
- **核心问题**：
  1. `src/services/longbridge/connection.ts` 仅封装了 `TradeContext`，未接入 `QuoteContext`。
  2. `src/services/longbridge/position.ts` 与 `src/services/futu/position.ts` 的实时拉取函数均被 `TODO` 屏蔽，返回 `totalAssets: 0`；且上游统一硬编码调用 `futu/position.ts`。
  3. 工程内缺少 K 线缓存、MACD 计算以及筹码分布（Volume Profile）计算模块。

### 1.3 下单与止损止盈模块（`src/queues/`、`src/services/risk/`、`src/services/longbridge/`）
- **核心问题**：
  1. **下单算量硬编码**：`src/queues/steps/order-execute.ts` 用 `totalAssets * pct / 100 / 100` 计算股数（除以 `100` 而非真实股价），且缺少港股/A 股最小交易手数（Board Lot）取整。
  2. **风控除零漏洞**：`src/services/risk/engine.ts` 在 `totalAssets === 0` 时产生 `NaN`/`Infinity`，导致现金检查和仓位上限检查失效通过。
  3. **强耦合 Discord**：`order-risk.ts` 与 `order-execute.ts` 直接调用 `discord.js` 更新消息，Web 端与飞书无法同步状态。
  4. **BullMQ 重试状态冲突**：`order-execute.ts` 内部重试失败将状态改为 `order_failed` 后继续抛出异常，触发 BullMQ 外层重试时在 `order-validate.ts` 直接失败。
  5. **缺少 Mode A 成交监听与止损止盈 OCO**：`longport` 支持 `MIT`/`LIT` 条件单与 `setOnOrderChanged` 成交推送，但无原生 OCO 括号单；DB 与模型缺少 `stop_loss_price`、`take_profit_price`、`position_protections` 状态机。

---

## 2. 目标重构架构

```text
[全球新闻源 / 突发快讯] ──▶ [NewsService (内容哈希去重 + 24h采集 + 标提取)]
                                    │
[长桥 QuoteContext (WS/K线)] ──▶ [MarketData + Indicators (日/周/月K + MACD + 筹码分布)]
                                    │
                                    ▼
                        [AI 决策引擎 (注入现价/涨跌幅/MACD/筹码)]
                                    │
                                    ▼
             [WebSocket Hub] ◀──▶ [Web 交易台 (K线图 + 买卖点 + 止盈止损线)]
                                    │ (用户确认下单 + SL/TP)
                                    ▼
             [RiskEngine] ──▶ [LongbridgeAdapter (Mode A 下单 + 成交监听)]
                                    │ (主单成交后)
                                    ▼
                     [SL/TP OCO 保护引擎]
             (长桥 MIT 止损单保底 + 实时行情监控止盈/移动止损，触发时先撤后平)
```

### 关键技术决策
1. **止损止盈 OCO 混合保护策略**：
   - 主单成交后，通过长桥 API 挂一张 `MIT`（GTC）条件止损单作为服务异常离线时的硬保底。
   - 同时后端通过 `QuoteContext.setOnQuote` 实时监控止盈线与移动止损线；触发止盈时**先 `cancelOrder` 撤销长桥止损单，确认撤销成功后再提交平仓单**，彻底避免双边成交。
2. **Web 交易台图表方案**：
   - 使用 **TradingView Lightweight Charts** 渲染日线 / 周线 / 月线 K 线、成交量、MACD 副图（DIF / DEA / 柱状图）、买卖点 Markers（`AI建议` / `买入` / `卖出` / `止盈` / `止损`）以及实时可调的入场/止损/止盈 PriceLines。
   - 右侧叠加 Canvas/SVG **筹码分布柱状图（Volume Profile）**，展示获利比例、平均成本及 70%/90% 筹码集中度。

---

## 3. Codex 分阶段开发计划（5 个 Milestone）

> 执行原则：按里程碑顺序推进，每次只向 Codex 下发当前 Milestone 的明确范围与契约，通过全部验收门禁后再进入下一阶段。

### Milestone 1：数据模型扩展与新闻链路修复
- **任务目标**：
  1. 新增数据库迁移 `src/db/migrations/007_orders_sl_tp_and_oco.sql`：
     - `signals` 表增加 `stop_loss_pct`、`take_profit_pct`、`trailing_stop_pct`
     - `orders` 表增加 `order_role`、`parent_order_id`、`oco_group_id`、`order_type`、`time_in_force`、`trigger_price`、`limit_price`、`filled_quantity`、`deep_link`
     - 新增 `position_protections` 表（跟踪主单成交后的止损/止盈价格、挂单 ID、状态机 `pending_entry | active | triggered | cancelled | completed`）
  2. 同步更新 `src/models/signal.ts`、`src/models/order.ts`、`src/db/queries.ts`。
  3. 修复 `src/services/news/filter.ts` 与 `src/services/scheduler/news-fetcher.ts`：
     - 改用 `externalId` / URL / 标题哈希做内容去重，消除空标的 1 小时全局屏蔽 Bug。
     - 将抓取与开市时间判断解耦，使用 `luxon` 按交易所时区标记盘前/盘中/盘后状态；提取共享 RSS 解析工具，消除重复代码。
- **涉及目录**：`src/db/`、`src/models/`、`src/services/news/`、`src/services/scheduler/`、`src/utils/market-hours.ts`

### Milestone 2：长桥 Broker 抽象 + QuoteContext 行情 + MACD & 筹码分布引擎
- **任务目标**：
  1. 抽象统一 `BrokerAdapter` 接口（`src/services/broker/`），实现 `LongbridgeAdapter`，并解除 `src/services/longbridge/position.ts` 的空快照屏蔽（受显式开关控制），替换全工程对 `futu/position.ts` 的硬编码依赖。
  2. 在 `src/services/longbridge/quote.ts` 封装 `QuoteContext`：支持批量实时报价、WebSocket 行情订阅（`setOnQuote`）、日/周/月 K 线拉取（`Period.Day/Week/Month`）、基础股本/换手率查询。
  3. 构建统一 `MarketDataService`（`src/services/market-data/`）并替换 `order-execute.ts` 中的零散行情抓取。
  4. 实现纯 TypeScript 指标引擎（`src/services/indicators/`）：
     - `macd.ts`：计算 `DIF`、`DEA`、`Histogram` 与金叉/死叉信号。
     - `chip-distribution.ts`：基于历史 K 线与换手率衰减模型计算价格分桶筹码分布、获利盘比例、平均成本及集中度。
- **涉及目录**：`src/services/broker/`、`src/services/longbridge/`、`src/services/market-data/`、`src/services/indicators/`、`src/models/position.ts`

### Milestone 3：风控修复、Mode A 下单算量与 SL/TP OCO 保护引擎
- **任务目标**：
  1. 修复 `src/services/risk/engine.ts`：`totalAssets <= 0` 时直接返回 `blocked`；修复 `getRiskLimits()` 局部自定义覆盖边界。
  2. 修复 `src/queues/steps/order-execute.ts`：先获取真实 `referencePrice`，按 `totalAssets * positionPct / referencePrice` 并结合市场最小手数（港股 Board Lot / A 股 100 股 / 美股 1 股）计算下单数量；修复 BullMQ 重试与 `order_failed` 状态冲突；停止向 `failure_message` 写入深链接。
  3. 通知彻底解耦：移除 `order-risk.ts` 与 `order-execute.ts` 中对 `discord.js` 的直接依赖，统一通过 `src/services/notification/pusher.ts` 分发。
  4. 实现 `src/services/sl-tp/engine.ts`：
     - 封装长桥 `TradeContext.setOnOrderChanged` 订单状态推送监听（辅以兜底轮询）。
     - 主单 `filled` 后激活 `position_protections`，挂长桥 `MIT` 止损单并启动行情监控止盈，触发时严格执行「先撤止损单 → 确认撤销 → 下平仓单」。
- **涉及目录**：`src/services/risk/`、`src/queues/`、`src/services/sl-tp/`、`src/services/notification/`、`src/services/longbridge/order.ts`

### Milestone 4：AI 决策上下文升级 + 交易 REST/WebSocket API
- **任务目标**：
  1. 更新 `prompts/generate_signal.md` 与 `src/services/ai/analyzer.ts`：在分析资讯时注入标的实时报价、涨跌幅、日/周线 MACD 状态及筹码压力/支撑位，输出 `entryPrice`、`stopLossPct`、`takeProfitPct`。
  2. 扩展 `src/api/routes/index.ts`：新增 K 线与指标查询接口（日/周/月 + MACD + 筹码分布）、账户实时快照接口、信号确认/下单接口（支持自定义入场价与 SL/TP）、撤单与一键平仓接口。
  3. 在 `src/api/server.ts` 挂载 `/ws` WebSocket 服务（JWT 鉴权），实时向前端推送行情跳动、新资讯/AI 信号、订单成交及止损止盈触发事件。
- **涉及目录**：`prompts/`、`src/services/ai/`、`src/api/`

### Milestone 5：Web 交易台前端落地
- **任务目标**：
  1. 在 `public/` 实现可视化交易台（升级现有监控面板）。
  2. 集成 **TradingView Lightweight Charts**，支持日线 / 周线 / 月线切换、MACD 副图、右侧筹码分布叠加层、买卖点 Marker 与止损/止盈线可视化联动。
  3. 对接 `/ws` 与交易 REST API，打通「看实时资讯与价格 → 点信号带入下单台 → 调整止损/止盈 → 长桥 Mode A 下单 → 实时监控与平仓」完整前端闭环。
- **涉及目录**：`public/`

---

## 4. 验收标准（每个 Milestone 的通过门禁）

### 4.1 自动化构建与代码质量门禁（必过）
- `npx tsc --noEmit`：0 错误。
- `npm run build`：构建成功，SQL 迁移文件正常输出至 `dist/`。
- `npm run lint`：0 errors（新增代码禁止新增 `any` warning）。
- `npm test`：全部测试套件绿灯通过（第一步即修复 `tests/risk.test.ts`）。

### 4.2 分阶段功能与单元测试门禁
- **M1 验收**：单测证明无标的新闻不会阻塞同市场后续新闻；新迁移脚本可幂等执行。
- **M2 验收**：单测验证 MACD（DIF/DEA/柱状图）与筹码分布（获利盘比例、平均成本）结果正确；长桥 `QuoteContext` 可拉取真实日/周/月 K 线及账户快照。
- **M3 验收**：单测证明 `totalAssets = 0` 时风控必拦截；`700.HK` 等港股算量必为手数整数倍；Mock 测试验证止盈触发时必先执行 `cancelOrder` 成功后再发平仓单；`order-execute.ts` 与 `order-risk.ts` 中无 `discord.js` 引用。
- **M4 验收**：API 集成测试验证 K 线/指标接口返回结构完整，WebSocket 可正常鉴权连接并收到模拟事件推送。
- **M5 验收**：浏览器实测日/周/月 K 线切换、MACD 与筹码分布渲染正常，图表买卖点与止损止盈线可联动，在 `DRY_RUN` 模式下完整走通从资讯到下单及止盈止损触发的全流程。
