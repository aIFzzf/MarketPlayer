# Project Goals

How MarketPlayer's success and long-term maintainability are measured, overall
and per subsystem. Every goal has a metric, a baseline, a target, and a
guardrail. Ordering = priority when goals conflict.

## Project goals

### G1 — Low-Friction Human Control Over Automated Iteration

- **Metric:** Daily human review time to understand and approve/rollback all automated changes (minutes/day) and Change Card coverage of automated commits (%)
- **Baseline:** Unstructured review across 15–30 commits/day; 0% Change Card coverage (measured 2026-12-30 on `main..origin/codex/macro-monitor`)
- **Target:** ≤ 10 minutes/day human review with 100% Change Card coverage and ≤ 1 daily Tier 1 batch branch (`auto/daily-YYYY-MM-DD`) by 2027-01-15
- **Guardrail:** Zero unapproved Tier 3 boundary changes and 100% CI pass rate (`tsc`, `build`, `lint`, `test`) on merged batches
- **Method:** `npm run gov:digest -- --date $(date +%F)` and `npm run gov:check`

### G2 — Bounded Codebase Entropy and Hotspot Health

- **Metric:** Count of production files (`src/`, `public/js/`) exceeding 1,200 lines and 7-day automated churn hotspots (≥ 5 commits/7d)
- **Baseline:** `src/services/news/quality-filter.ts` at 1,693 lines (112 commits in 10 days on `origin/codex/macro-monitor`); `tests/news-push-gate.test.ts` at 10,776 lines (measured 2026-12-30)
- **Target:** 0 unaddressed production files > 1,200 lines in active automated churn and 0 unescalated hotspot breaches by 2027-01-31
- **Guardrail:** News push precision/recall and test suite pass rate must not regress while refactoring hotspots
- **Method:** `npm run gov:health`

### G3 — Clean Single-Trunk Git and Workspace Hygiene

- **Metric:** Count of active local branches, active git worktrees, and untracked files in primary workspace
- **Baseline:** 274 local branches, 224 remote branches, 60 worktrees, 395 untracked files in `/Users/zhengzefeng/Person/MarketPlayer` (measured 2026-12-30)
- **Target:** < 15 local branches, < 5 active worktrees, 0 untracked experimental scripts inside `src/` by 2027-01-15
- **Guardrail:** Zero loss of active research artifacts (all experimental files archived or moved under `experiments/` before cleanup)
- **Method:** `npm run gov:health` and `npm run gov:cleanup-plan`

### G4 — Observable, Healthy Automation Fleet

- **Metric:** Percentage of scheduled automations registered in `AUTOMATION_REGISTRY.json` and healthy (< 3 consecutive failures)
- **Baseline:** 4 disconnected schedulers; 10/11 OpenClaw cron jobs failing (10–93 consecutive errors); 5 macOS LaunchAgents pointing to legacy `~/.openclaw/workspace/MarketPlayer` path (measured 2026-12-30)
- **Target:** 100% active automations registered in `AUTOMATION_REGISTRY.json` with ≥ 95% healthy rate and automatic pause/alert after 3 consecutive failures by 2027-01-15
- **Guardrail:** No silent disabling of critical market-hours risk or order-recovery jobs without explicit digest alert
- **Method:** `npm run gov:health`

## Subsystem goals

### News Push Gate & Quality Filter → serves G2, G1

- **Metric:** Automated code edits per week to `src/services/news/quality-filter.ts` and `public/js/news-quality-filter.js`
- **Baseline:** 112 commits in 10 days (`quality-filter.ts` 619 → 1,693 lines) on `origin/codex/macro-monitor` (measured 2026-12-30)
- **Target:** ≤ 2 structural edits/week by shifting edge-case tuning into declarative rule configs / fixture evaluation sets by 2027-01-31
- **Guardrail:** `npm test -- tests/news-push-gate.test.ts tests/news-quality-filter.test.ts` remains 100% green and core-event recall does not drop
- **Method:** `npm run gov:health` and `npx jest tests/news-push-gate.test.ts tests/news-quality-filter.test.ts`

### Continuous Quant Research & Dual-Loop Review → serves G1, G3

- **Metric:** Share of quant research outputs isolated under `experiments/` and `reports/` with verified Before→After evidence cards
- **Baseline:** Research scripts mixed into `src/scripts/` and `src/services/quant/` (395 untracked files on `feat/dual-loop-strategy-upgrade`, measured 2026-12-30)
- **Target:** 100% exploratory scripts isolated under `experiments/`; only Tier 2 approved modules promoted into `src/` by 2027-01-20
- **Guardrail:** Frozen forward-tracking ledgers (e.g., HG/H1) remain strictly immutable and SHA-256 verified
- **Method:** `npm run gov:check` and `npm run gov:health`

## Met goals

<!-- Move achieved goals here with the date and final number. Don't delete
     them; they are the evidence the system works. -->
