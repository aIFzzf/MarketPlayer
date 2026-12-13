# [Bugfix] Synthetic market data fallback used for 5 instrument(s)

<!-- proposal-slug: synthetic-data-fallback -->

## 变更类型 / Change Type

- [x] `[Bugfix]` 问题修复 / Bug fix
- [ ] `[Feature]` 新功能 / New feature
- [ ] `[Quant Optimization]` 量化策略或数据优化 / Quant strategy or data optimization

## 发现来源 / Discovery Source

- **Source / 来源**: Hourly Discovery / Continuous Quant Training (quant-7a57db30-7405-4768-93b0-248ed6fb602d)
- **Proposal Slug**: `synthetic-data-fallback`
- **Finding Code**: `SYNTHETIC_DATA_FALLBACK`
- **Severity**: `warning`

## 根因分析 / Root Cause

Continuous quant training fell back to synthetic bars for: us:AAPL.US, us:SPY.US, hk:700.HK, hk:3033.HK, commodity:GC=F. Live/historical quote feeds should be verified.

## 修复方案 / Proposed Fix

Add redundant historical quote providers or retry/cache fallback before falling back to synthetic candlesticks in continuous quant training.

## 风险与影响评估 / Risk & Impact Assessment

- **Risk / 风险**: Low risk; affects market data fetching in src/services/quant/regression.ts only.
- **Rollback plan / 回滚方案**: Revert PR commit / 回退本次 PR 提交

## 测试计划 / Test Plan

- [ ] Verify public historical quote fetch succeeds or degrades gracefully with telemetry.
- [ ] Run npx tsc --noEmit && npm run build && npm run lint && npm test.

## 用户审批确认清单 / User Approval Checklist

- [ ] 已确认根因与修复方向 / Root cause and fix direction approved
- [ ] 已评估生产环境风险与回滚方案 / Production risk and rollback plan reviewed
- [ ] CI 检查全部通过后方可合并 / Ready to merge once all CI checks pass
