## 治理分级与变更类型 / Governance Tier & Change Type

- **Governance Tier / 变更级别**：`Tier 1 (日常批次)` / `Tier 2 (架构或热区提案)` / `Tier 3 (红线人工强审)`
- **Automation ID / 自动化编号**（见 `AUTOMATION_REGISTRY.json`）：
- **Change Card 路径**（`docs/changelog/cards/YYYY-MM-DD/<id>.json`）：
- **引用原则与目标（Principles & Goals）**：例如 `P1, P2` / `G1, G2`

- [ ] `[Bugfix]` 问题修复 / Bug fix
- [ ] `[Feature]` 新功能 / New feature
- [ ] `[Quant Optimization]` 量化策略或数据优化 / Quant strategy or data optimization
- [ ] `[Refactor / Hotspot Convergence]` 热区收敛重构

## 一页人话摘要 / Plain-Language Summary

<!-- 用 1-2 句非代码语言说明：系统对外行为或内部规则发生了什么变化？ -->

## 发现来源与动机 / Discovery Source & Motivation

- **Source / 来源**：
- **Evidence / 触发证据**：

## 验证证据（Before → After 与护栏）/ Verification & Guardrails

- **Target Metric / 目标指标**：
- **Guardrail / 护栏指标**：
- [ ] `npm run gov:check`（治理门禁 + 热区熔断校验）
- [ ] `npx tsc --noEmit`
- [ ] `npm run build`
- [ ] `npm run lint`
- [ ] `npm test`

## 风险与一键回滚 / Risk & One-Click Rollback

- **Affected subsystem / 影响子系统**：
- **Hotspot impact / 是否触碰热区文件（≥5次/7天 或 >800行）**：No / Yes（若 Yes 需附 Tier 2 批准记录）
- **Rollback command / 一键回滚命令**：`git revert <commit-sha>`

## 用户审批确认清单 / User Approval Checklist

- [ ] 人话摘要清晰，3 分钟内可确认影响面
- [ ] 指标前后对比与护栏已核验，未违反 `PRINCIPLES.md`
- [ ] CI 与治理门禁全部通过后方可合并
