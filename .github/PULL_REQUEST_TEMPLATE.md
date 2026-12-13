## 变更类型 / Change Type

- [ ] `[Bugfix]` 问题修复 / Bug fix
- [ ] `[Feature]` 新功能 / New feature
- [ ] `[Quant Optimization]` 量化策略或数据优化 / Quant strategy or data optimization

## 发现来源 / Discovery Source

<!-- 例如：Hourly Discovery (Quant Training / Health Check)、手动排查、用户反馈 -->
- **Source / 来源**:
- **Run ID / Proposal Slug (if applicable)**:

## 根因分析 / Root Cause

<!-- 简述问题的根本原因或优化背景 -->

## 修复方案 / Proposed Fix

<!-- 描述具体的改动内容与实现方式 -->

## 风险与影响评估 / Risk & Impact Assessment

- **Affected modules / 影响模块**:
- **Breaking changes / 破坏性变更**: None / 无
- **Rollback plan / 回滚方案**: Revert PR commit / 回退本次 PR 提交

## 测试计划 / Test Plan

- [ ] `npx tsc --noEmit`
- [ ] `npm run build`
- [ ] `npm run lint`
- [ ] `npm test`

## 用户审批确认清单 / User Approval Checklist

- [ ] 已确认根因与修复方向 / Root cause and fix direction approved
- [ ] 已评估生产环境风险与回滚方案 / Production risk and rollback plan reviewed
- [ ] CI 检查全部通过后方可合并 / Ready to merge once all CI checks pass
