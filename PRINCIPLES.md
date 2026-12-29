# Design Principles

The durable decision rules for MarketPlayer, in priority order. When two
principles conflict, the earlier one wins. Agents: load this file before
proposing options on any tradeoff. Humans approve changes to this file.

## P1 — Human Comprehensibility Over Automation Throughput

**Rule:** When shipping more automated PRs/commits conflicts with a human maintainer being able to understand what changed in under 3 minutes per day, we choose human comprehensibility.
**Because:** Uncomprehended automated changes accumulate silent behavioral drift and make long-term maintenance, debugging, and incident rollback impossible.
**Example:** Reject opening 20+ separate single-headline news-filter PRs in one day; instead, aggregate Tier 1 changes into a single daily batch branch (`auto/daily-YYYY-MM-DD`) accompanied by plain-language Change Cards.

## P2 — Structural Convergence Over Patch Accumulation

**Rule:** When fixing one more edge case with an inline patch/regex conflicts with keeping a module simple and data-driven, we stop patching and converge the architecture once a hotspot breaches its budget.
**Because:** Micro-patch storms turn core files into unmaintainable monoliths (e.g., `src/services/news/quality-filter.ts` grew from 619 to 1,693 lines across 112 commits in 10 days) and create cross-PR rule collisions.
**Example:** Reject a Tier 1 automated PR that adds another regex to a file modified ≥5 times in 7 days or exceeding 800/1,200 lines; require a Tier 2 proposal to move rules into declarative data/eval fixtures or an AI classifier.

## P3 — Strict Isolation Between Experiments and Production

**Rule:** When convenience of scripting in place conflicts with keeping production directories (`src/`, `public/`, `main`) clean, we isolate exploratory code and data under `experiments/` and `reports/`.
**Because:** Mixing hundreds of untracked one-off backtest and diagnostic scripts into production directories hides real regressions and breaks safe deployment.
**Example:** Reject committing ad-hoc factor exploration scripts (`short-us-*.ts`, `weekly-momentum-m03*.ts`) directly into `src/services/` before they pass Tier 2 promotion review with tests and metrics.

## P4 — Single Source of Truth Per Operational Concern

**Rule:** When keeping a legacy scheduler, branch, or audit log running in parallel conflicts with having one authoritative record, we consolidate into a single source of truth and retire duplicates.
**Because:** Parallel branches (`main` vs. long-lived feature trunks) and unregistered schedulers (legacy LaunchAgents, silently failing OpenClaw crons) cause invisible work, conflicting fixes, and blind spots.
**Example:** Reject adding a new standalone cron job or ad-hoc script outside `AUTOMATION_REGISTRY.json`; reject leaving merged feature branches or stale worktrees uncleaned beyond 48 hours.

## P5 — Evidence and Guardrails Over Anecdotal Fixes

**Rule:** When acting immediately on a single observed failure or hunch conflicts with measuring Before→After metrics and guardrails against `GOALS.md`, we require measurable evidence first.
**Because:** Optimizing an unguarded metric or reacting to isolated anecdotes causes regressions elsewhere (e.g., blocking real market catalysts while blocking news noise, or overfitting quant parameters).
**Example:** Reject a news-filter or quant-parameter change that lacks a reproducible test/eval check showing both target improvement and guardrail stability (false-negative rate, max drawdown, test pass rate).

## P6 — Hard Human Gate on Irreversible and High-Stakes Boundaries

**Rule:** When automation speed conflicts with human sign-off on live order execution, risk/test gates, database schemas, credentials, or governance files (`PRINCIPLES.md`, `GOALS.md`, `AUTOMATION_REGISTRY.json`), we hard-block automation.
**Because:** Mistakes in Tier 3 boundaries carry financial loss, data corruption, or loss of governance control that cannot be safely undone by automated rollback.
**Example:** Reject any automated commit touching `src/services/risk/`, `src/services/broker/`, `src/db/migrations/`, `agents/harness/permissions.json`, or `PRINCIPLES.md` without explicit human approval.

## Changelog

- 2026-12-30 — Initial set established from the approved Human-Machine Collaboration Plan (6 principles P1–P6).
