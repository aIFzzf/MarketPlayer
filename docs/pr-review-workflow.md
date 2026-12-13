# GitHub PR Review & Hourly Discovery Workflow

MarketPlayer uses a structured **1-hour discovery → PR declaration → user approval → development & CI → merge** loop to continuously improve quant strategy quality, market data reliability, and system health without unreviewed direct pushes to `v2-refactor` or `main`.

## 1. Hourly Discovery (每小时自动巡检)

- **Quant Training (`0 * * * *`)**: `startQuantTrainerScheduler()` runs `runContinuousQuantTraining({ rounds: 10, fetchMarketData: true })` across US (`AAPL`, `SPY`), HK (`700.HK`, `3033.HK`), and Gold (`GC=F`), persisting results in `quant_training_runs` (with in-memory fallback when PostgreSQL is unavailable).
- **Anomaly & Health Detection**:
  - `SYNTHETIC_DATA_FALLBACK`: Market data fell back to deterministic synthetic candles (`dataSource === 'synthetic'`).
  - `ZERO_TRADE_STRATEGY`: A preset strategy (e.g., `ema_kdj_and`) executed 0 trades across all rounds.
  - `NEGATIVE_ALPHA`: Mean out-of-sample alpha dropped to `<= -3%`.
  - `HIGH_DRAWDOWN`: Worst max drawdown reached `>= 15%`.
  - `PERFORMANCE_REGRESSION`: Significant alpha drop or drawdown increase compared to the previous training run.
  - System/config health checks (e.g., `COLD_START_MODE`, missing broker or notification configuration).

## 2. Proposal Declaration & Draft PR (提案生成与 Draft PR 声明)

Run the hourly discovery CLI:

```bash
# Dry-run discovery (prints findings & proposed slugs)
npx ts-node src/scripts/hourly-pr-discovery.ts

# Write deduplicated proposal markdown files under docs/proposals/<slug>.md
npx ts-node src/scripts/hourly-pr-discovery.ts --write-proposals

# Write proposals and open Draft PRs targeting v2-refactor (requires gh auth)
npx ts-node src/scripts/hourly-pr-discovery.ts --write-proposals --create-pr
```

Deduplication rules:
1. Existing proposal files in `docs/proposals/*.md` are skipped.
2. Open GitHub PRs (when `gh` CLI is authenticated) matching the proposal slug or title are skipped.
3. If `gh` is not authenticated, `runHourlyDiscovery` returns `ghAuthRequired: true` cleanly without throwing.

## 3. User Approval (用户审批)

- Every Draft PR uses `.github/PULL_REQUEST_TEMPLATE.md` (`[Bugfix]`, `[Feature]`, `[Quant Optimization]`).
- The user reviews the root cause, proposed fix, risk/impact assessment, and test plan before approving implementation.

## 4. Development & CI Verification (开发与 CI 验证)

- Every PR targeting `v2-refactor` or `main` triggers `.github/workflows/ci.yml`:
  1. `npm ci`
  2. `npx tsc --noEmit`
  3. `npm run build`
  4. `npm run lint`
  5. `npm test`

## 5. Merge (合并)

- Once the user approval checklist is complete and all CI checks pass, the PR is marked ready for review and merged into `v2-refactor` (or `main`).
