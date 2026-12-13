# [Quant Optimization] Worst max drawdown (23.20%) >= 15%

<!-- proposal-slug: high-max-drawdown -->

## 变更类型 / Change Type

- [ ] `[Bugfix]` 问题修复 / Bug fix
- [ ] `[Feature]` 新功能 / New feature
- [x] `[Quant Optimization]` 量化策略或数据优化 / Quant strategy or data optimization

## 发现来源 / Discovery Source

- **Source / 来源**: Hourly Discovery / Continuous Quant Training (quant-7a57db30-7405-4768-93b0-248ed6fb602d)
- **Proposal Slug**: `high-max-drawdown`
- **Finding Code**: `HIGH_DRAWDOWN`
- **Severity**: `critical`

## 根因分析 / Root Cause

At least one strategy/instrument slice experienced a maximum drawdown of 23.20%, exceeding the 15% risk threshold.

## 修复方案 / Proposed Fix

Tune stop-loss/take-profit thresholds, trend-regime filters, or position sizing across US/HK/Gold walk-forward slices to improve risk-adjusted alpha.

## 风险与影响评估 / Risk & Impact Assessment

- **Risk / 风险**: Medium risk; affects quant strategy parameters only, no live order routing changes.
- **Rollback plan / 回滚方案**: Revert PR commit / 回退本次 PR 提交

## 测试计划 / Test Plan

- [ ] Compare before/after 10-round walk-forward alpha and max drawdown metrics.
- [ ] Run npx tsc --noEmit && npm run build && npm run lint && npm test.

## 用户审批确认清单 / User Approval Checklist

- [ ] 已确认根因与修复方向 / Root cause and fix direction approved
- [ ] 已评估生产环境风险与回滚方案 / Production risk and rollback plan reviewed
- [ ] CI 检查全部通过后方可合并 / Ready to merge once all CI checks pass
