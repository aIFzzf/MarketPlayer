# 回测中心

页面：http://localhost:3000/dashboard/backtest.html（登录后可见，只读）

- **首页**：列出所有策略的最新一次回测，包括净值对比图（起点归一为 100，与 SPY 对比）、策略卡片和指标对比表。支持搜索、按标签筛选和排序。
- **策略详情** `#/s/<strategyId>`：有概览（权益与回撤、年度、离场原因、参数对照）、交易（可筛选和排序，点开可复盘 K 线）、信号、账户流水、运行历史、规则与参数几个页签。
- **历史运行** `#/s/<strategyId>/<runId>`：每次运行单独保存，不会覆盖。

## 存储

```
reports/backtests/<strategyId>/<runId>.json   # runId = YYYYMMDD-HHmmss（本地时间）
data/backtest-bars/raw/<TICKER>.json          # 复盘 K 线用的 Yahoo chart 原始响应
```

每个策略对应一个独立模拟盘账户（`users.discord_user_id = 'paper-bt-<strategyId>'` → `paper_accounts`），和真实券商、dual-sleeve 模拟盘完全隔离。

## 接入新策略

1. 用 `PaperTrader`（`src/services/quant/paper-trader.ts`）跑回测，账户 user_id 用上面的约定。
2. 回测结束后调用 `saveBacktestRun()`（`src/services/quant/backtest-registry.ts`），传入 `BacktestRunRecord`：
   - `strategyId`：小写字母、数字或 `-`；同一策略多次运行会自动形成运行历史。
   - `stats`、`equityCurve`、`trades`（PaperTrader 账本格式）为必填；`benchmark.curve` 用于对比图。
   - `signals[].fields` 会原样作为信号表的列；`signals[].levels` 会在交易复盘的 K 线上画出价位线。
   - `rules`、`params`、`tags`、`variants`、`notes` 为可选，会显示在详情页。
3. 页面会自动显示新策略，无需改前端。

参考实现：`src/scripts/fib-pullback-backtest.ts`（`--preset <id>` 只跑单个预设，`--dry-run` 不写库也不登记）。

## 接口（需交易登录）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/trade/backtests` | 策略列表（最新运行摘要 + 周度归一曲线） |
| GET | `/api/trade/backtests/:strategyId?run=<runId>` | 运行历史 + 单次完整记录 + 账户当前状态（仅最新一次运行） |
| GET | `/api/trade/backtests/bars/:symbol` | 缓存日线，用于交易复盘 |
