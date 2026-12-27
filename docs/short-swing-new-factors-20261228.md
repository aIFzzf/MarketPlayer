# Short-Term Track B: New-Factor Swing Research Report (2026-12-28)

> **Status: RESEARCH ONLY — FALSIFIED (0/36 DEV trials passed, 0/3 frozen winners passed Locked Validation).**
> **NO live trading. NO cron scheduling. NO modification or relaxation of `risk-agent` 5% portfolio drawdown limit.**
> Old short-term files (`short-us-win.ts`, `short-us-stable.ts`, `short-us-review-lock.json`) were NOT modified.

---

## 1. Pre-Registered Protocol & Anti-Overfitting Discipline

- **Protocol file**: [short-swing-protocol.json](file:///Users/zhengzefeng/Person/MarketPlayer/src/scripts/short-swing-protocol.json)
- **Protocol ID**: `short-swing-track-b-v1-20261228`
- **Protocol SHA-256**: `53ea443de5a5632dfa7c22ec62291c084b76b13f282bd1f484caa4fe8efe0c70`
- **Hard trial budget**: **36 / 36** total parameter evaluations (`12` per factor × `3` factors), ALL executed on **DEV (`combined2016`) ONLY**. Zero post-hoc tuning, zero re-selection after viewing validation or stress splits.
- **Historical repo prior trials disclosed**: `40,368` (from `docs/short-term-strategy-review-20261227.md`: 30,000 random + 10,368 grid searches on overlapping 2017–2021 / 2022–2026 cohorts). DSR/PSR is reported at both **`N = 36`** (Track B cumulative) and **`N = 40,404`** (including historical repo context).
- **Real active equity denominator**: **100% active stock capital (`$100,000`, `0%` SHV lockup/dilution)**. Equal-weight `20%` per slot, max `5` concurrent positions, max `3` entries/day, no borrowing, no same-day sell-proceeds reuse.
- **No Goodhart gaming**: zero streak-driven TP/SL, zero forced fills, zero wide-stop loopholes (`stopPct <= 8%`), max hold strictly `<= 40` trading days (`25 / 35 / 40`), exactly **6 core parameters** per factor.

### 1.1 Three Orthogonal Factor Candidates

1. **`pead_gap_go` (PEAD / Earnings Gap-and-Go)**: Strictly PIT SEC EDGAR Form 8-K Item 2.02 (`firstUSDisclosure`: open strictly after `acceptedAt` AND `date >= filingDate`). Gap-up at open + green close (`close > open`) + volume surge + strong close location `(C - L) / (H - L)`. Signal at `t` close -> fill at `t+1` open.
2. **`vcp_breakout` (Volatility Squeeze / VCP Breakout)**: Stage-2 uptrend (`close[t-1] > sma50[t-1] > sma200[t-1]`), causal 120-day percentile rank of 20-day Bollinger Band width ending at `t-1`, breakout above prior N-day high (`20d` or `40d`) with green candle and volume expansion.
3. **`mom_pullback` (High-Momentum Pullback)**: Distinct from crash-buying — requires `close[t-1] > sma200[t-1]`, `sma50[t-1] > sma200[t-1]`, 63-day excess return vs SPY (`rs63 >= minRs63`), quiet pullback from 20-day high capped at **`<= 15%`** (`avgVol5/avgVol20 <= maxPullbackVolRatio`), and turn-up confirmation (`close[t] > high[t-1]` & green candle).

### 1.2 Acceptance Targets

- Average winning trade net return **`>= +15.0%`**
- Real active equity max close drawdown **`<= 20.0%`** (100% active capital denominator)
- Excess Sharpe vs SHV total return **`> 0`** (both standard & double costs)
- Average holding period within **`10–40`** trading days (`maxHoldDays <= 40`)
- Closed trades **`>= 30`**
- Positive total net PnL after **excluding Top-3 contributing tickers**

---

## 2. Data & PIT Audit Summary

Raw artifact: [data-pit-audit.json](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/data-pit-audit.json)

| Split | Cohort | Eval Window | Eval Sessions | Stocks | PIT 8-K Discl. | Write-Offs | Missing Bars | SPY Buy&Hold CAGR / MaxDD | SHV Total-Ret CAGR | H.15 3M Avg |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `dev` | `combined2016` | `2017-01-19` → `2021-12-31` | 1,248 | 901 | 22,064 (899 syms) | 13 | 0 | +16.20% / 34.10% | +1.09% | 1.09% |
| `locked_validation` | `combined` | `2022-02-28` → `2026-12-18` | 1,208 | 900 | 22,390 (893 syms) | 5 | 0 | +11.21% / 22.75% | +3.92% | 4.26% |
| `gap_stress_2012_2016` | `combined2011` | `2012-01-05` → `2016-11-28` | 1,233 | 900 | 22,645 (899 syms) | 11 | 136 | +11.73% / 14.35% | +0.09% | 0.10% |

- SHV coverage: **100%** across all 3 splits (`data/backtest-bars/raw/SHV.json` `adjclose` total return).
- **PIT checks (verified against raw SEC EDGAR JSONs, NOT hardcoded)**:
  - `combined2016`: `22,242 / 22,242` raw 8-K Item 2.02 events verified (`acceptedAt < sessionOpen`, `filingDate <= sessionDate`, `accession` present, `0` violations).
  - `combined`: `25,426 / 25,426` verified (`0` violations).
  - `combined2011`: `22,787` raw events checked (`22,786` mapped inside panel dates, `1` post-panel skipped, `0` violations).
  - Total: **`70,455` raw filings checked, `0` PIT violations**; `peadUsesFirstUSDisclosure=true`, `entryTiming=signal_close_t_fill_open_t_plus_1`, `openDecisionsUseOpenOnly=true`, `trailingStopCausal=true`, `sameDayProceedsReuse=false`, `shvDilutionPct=0`, `activeDenominatorPct=100`.
- **Execution conventions**: `holdSessions = d - entryIdx` counts overnight trading-session intervals (`maxHoldDays = 40` exits at close `entryIdx + 40`, spanning 41 session dates inclusively; `maxHoldExceededDueToHalt = 0` across all 9 standard-cost runs). `skippedMissingEntry = 0`, `skippedTerminalEntry = 2` (total across 9 standard-cost runs).
- **Ledger reconciliation**: maximum `reconciliationDiffUsd` across all 36 winner-matrix rows = **`1.75e-10` USD**.

---

## 3. DEV Trial Budget & Multiple-Testing Audit (`N = 36`)

Raw artifacts: [dev-trials.csv](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/dev-trials.csv), [dev-trials.json](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/dev-trials.json)

- **Trials executed**: `36 / 36` (ALL logged, including failures).
- **DEV target pass rate**: **`0 / 36`** passed all target checks.
- **Cross-sectional std of annualized excess Sharpe across 36 DEV trials**: **`0.3420`** (`0.341962`).
- **Bonferroni critical `|z|` (`alpha = 0.05`, two-sided)**:
  - Track B cumulative **`N = 36`**: `z_crit = 3.197` (`3.196950`) -> **`0 / 36` passed**. (Best `tStatVsShv = 2.1871`, `T21`.)
  - Historical context **`N = 40,404`**: `z_crit = 4.850` (`4.849537`) -> **`0 / 36` passed**.
- **Deflated Sharpe Ratio (DSR)**:
  - Best `T21` (`vcp_breakout`): PSR vs 0 = `98.59%`, **DSR (`N = 36`) = `71.05%`**, **DSR (`N = 40,404`) = `15.75%`** (well below 95%).
  - DEV average-win range across all 36 trials: **`6.83%` to `15.47%`** (`6.8324%–15.4749%`). Only `1 / 36` DEV trials (`T36`, `mom_pullback`) reached `avgWin >= +15%` (`+15.47%`), and it failed BOTH active DD (`29.20%`) and Top-3 excluded return (**`−4.04%`**).
- **Note on `dev-trials.csv` flags**: DEV single-cost evaluation logs `singleCostTargetPassDev` explicitly without treating omitted double-cost Sharpe as passing; paired standard+double-cost pass/fail is enforced on the frozen winners in `summary.json`.

---

## 4. Frozen Winners — Full Chronological Matrix (Standard vs Double Costs)

Frozen strictly from DEV (`rankDesc` ordering, highest `excessSharpeVsShv` with `trades >= 30`):
- **`pead_gap_go` → `T04`**: `{ minGapPct: 0.03, minVolRatio: 1.5, minCloseLoc: 0.60, stopPct: 0.08, trailPct: 0.22, maxHoldDays: 40 }`
- **`vcp_breakout` → `T21`**: `{ maxBbPctRank: 0.25, breakoutLookback: 40, minVolRatio: 1.5, stopPct: 0.06, trailPct: 0.12, maxHoldDays: 25 }`
- **`mom_pullback` → `T34`**: `{ minRs63: 0.18, minPullbackPct: 0.06, maxPullbackVolRatio: 0.85, stopPct: 0.07, trailPct: 0.15, maxHoldDays: 35 }`

Raw artifacts: [winners-matrix.csv](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/winners-matrix.csv), [summary.json](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/summary.json), [ordering-invariance.csv](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/ordering-invariance.csv)

| Split | Factor (Trial) | Cost | Trades | CAGR | SHV | Active Vol | Excess Sharpe | DSR(36) / DSR(40k) | Active MaxDD | Win% | Avg Win / Loss | Avg Hold (d) | Avg Exp% | Gap Stops | Ex-Top3 Ret | Worst Trade | Pass |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|
| `dev` (17–21) | `pead_gap_go` (`T04`) | std | 181 | +8.65% | +1.09% | 16.07% | +0.528 | 32.3% / 2.2% | **27.78%** | 49.2% | **+10.79%** / −7.58% | 27.1 | 78.4% | 11 | +24.27% | −11.18% | ❌ |
| `dev` (17–21) | `pead_gap_go` (`T04`) | dbl | 181 | +8.24% | +1.09% | 16.08% | +0.504 | 30.5% / 1.9% | **28.44%** | 49.2% | **+10.73%** / −7.62% | 27.1 | 78.4% | 12 | +21.90% | −11.23% | ❌ |
| `locked_val` (22–26) | `pead_gap_go` (`T04`) | std | 179 | **−3.92%** | +3.92% | 17.14% | **−0.374** | 0.8% / 0.0% | **31.29%** | 41.3% | **+8.89%** / −7.01% | 27.8 | 82.1% | 8 | **−30.86%** | −12.44% | ❌ |
| `locked_val` (22–26) | `pead_gap_go` (`T04`) | dbl | 179 | **−4.29%** | +3.92% | 17.14% | **−0.396** | 0.7% / 0.0% | **32.03%** | 41.3% | **+8.83%** / −7.05% | 27.8 | 82.1% | 9 | **−32.23%** | −12.49% | ❌ |
| `stress` (12–16) | `pead_gap_go` (`T04`) | std | 146 | +13.29% | +0.09% | 14.87% | +0.909 | 64.8% / 12.7% | 12.53% | 58.2% | **+8.09%** / −5.92% | 34.2 | 80.6% | 7 | +52.29% | −20.75%† | ❌ |
| `dev` (17–21) | `vcp_breakout` (`T21`) | std | 261 | +16.04% | +1.09% | 15.20% | +0.983 | 71.0% / 15.7% | 17.10% | 53.6% | **+7.31%** / −5.03% | 19.1 | 79.6% | 16 | +57.47% | −9.36% | ❌ |
| `dev` (17–21) | `vcp_breakout` (`T21`) | dbl | 261 | +15.28% | +1.09% | 15.19% | +0.940 | 67.7% / 13.6% | 17.42% | 53.3% | **+7.28%** / −5.04% | 19.0 | 79.5% | 15 | +51.84% | −9.42% | ❌ |
| `locked_val` (22–26) | `vcp_breakout` (`T21`) | std | 304 | **−12.92%** | +3.92% | 16.78% | **−0.972** | 0.0% / 0.0% | **55.12%** | 37.5% | **+6.74%** / −5.64% | 15.6 | 78.5% | 21 | **−64.78%** | −16.63% | ❌ |
| `locked_val` (22–26) | `vcp_breakout` (`T21`) | dbl | 305 | **−13.86%** | +3.92% | 16.84% | **−1.032** | 0.0% / 0.0% | **57.33%** | 37.4% | **+6.68%** / −5.70% | 15.6 | 78.5% | 22 | **−67.00%** | −16.68% | ❌ |
| `stress` (12–16) | `vcp_breakout` (`T21`) | std | 277 | +1.47% | +0.09% | 14.14% | +0.169 | 10.7% / 0.3% | 18.83% | 50.9% | **+5.53%** / −5.29% | 19.1 | 85.4% | 18 | **−7.30%** | −50.31%† | ❌ |
| `dev` (17–21) | `mom_pullback` (`T34`) | std | 226 | +14.91% | +1.09% | 21.49% | +0.703 | 47.2% / 5.2% | **25.94%** | 42.5% | **+13.14%** / −6.48% | 21.3 | 77.0% | 12 | +55.83% | −14.83% | ❌ |
| `dev` (17–21) | `mom_pullback` (`T34`) | dbl | 227 | +13.84% | +1.09% | 21.56% | +0.659 | 43.3% / 4.2% | **26.16%** | 42.3% | **+13.07%** / −6.56% | 21.2 | 77.1% | 13 | +48.50% | −14.88% | ❌ |
| `locked_val` (22–26) | `mom_pullback` (`T34`) | std | 290 | **−10.59%** | +3.92% | 23.77% | **−0.515** | 0.3% / 0.0% | **48.94%** | 28.6% | **+14.47%** / −6.92% | 17.6 | 84.2% | 47 | **−71.09%** | −15.34% | ❌ |
| `locked_val` (22–26) | `mom_pullback` (`T34`) | dbl | 291 | **−11.30%** | +3.92% | 23.79% | **−0.548** | 0.2% / 0.0% | **50.31%** | 28.9% | **+14.26%** / −7.00% | 17.5 | 84.1% | 45 | **−72.69%** | −15.39% | ❌ |
| `stress` (12–16) | `mom_pullback` (`T34`) | std | 209 | +14.34% | +0.09% | 20.08% | +0.764 | 52.6% / 6.7% | **28.64%** | 45.5% | **+12.79%** / −7.16% | 22.8 | 77.1% | 17 | +39.85% | −30.73% | ❌ |

> **Notes**:
> - `standard_min035` and `double_min100` produced identical metrics to `standard` and `double` because at `$20,000` per slot, `1 bp = $2.00 > $0.35` and `2 bp = $4.00 > $1.00`, so the minimum commission floor did not bind at `$100k` account size.
> - **† Data audit disclosure (non-split spin-off distributions observed in 2012–2016 stress archive, left unaltered per protocol)**:
>   - `DF` (Dean Foods, `2013-05-24`, `−50.31%` in `vcp_breakout` stress): WhiteWave Foods (`WWAV`) spin-off ex-date price drop not adjusted as a cash dividend/share distribution.
>   - `CAG` (Conagra Brands, `2016-11-10`, `−20.75%` in `pead_gap_go` stress): Lamb Weston (`LW`) spin-off ex-date price drop.
>   - All other worst trades (`FOSL −30.73%`, `VRTX −19.13%`, `RAX −18.07%`, `AEO −16.63%`, `SMTC −14.13%`, `PWR −13.32%`, `GOOG −12.88%`) are genuine overnight earnings/macro gap-downs. Neither spin-off alters any pass/fail verdict.

---

## 5. Same-Day Ordering Invariance (`locked_validation`, Standard Cost)

Full table: [ordering-invariance.csv](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/ordering-invariance.csv)

| Factor (`Trial`) | `rankDesc` Sharpe / DD | `rankAsc` Sharpe / DD | `alphabetic` Sharpe / DD | `reverse` Sharpe / DD | Conclusion |
|---|---|---|---|---|---|
| `pead_gap_go` (`T04`) | −0.374 / 31.29% | −0.055 / 19.22% | −0.034 / 22.43% | −0.142 / 20.31% | **Negative excess Sharpe in 4/4 orderings** (abs CAGR: `−3.92%`, `+1.69%`, `+1.93%`, `+0.12%` vs SHV `+3.92%`) |
| `vcp_breakout` (`T21`) | −0.972 / 55.12% | −0.629 / 39.49% | −0.975 / 50.39% | −0.670 / 46.49% | **Negative excess Sharpe & abs CAGR in 4/4 orderings** |
| `mom_pullback` (`T34`) | −0.515 / 48.94% | −0.535 / 43.12% | −0.167 / 36.17% | −0.126 / 39.88% | **Negative excess Sharpe & abs CAGR in 4/4 orderings** (DD 36%–49%) |

Unlike `short-us-precision` (which flip-flopped due to streak-state chaos), Track B's 3 orthogonal factors record **negative excess Sharpe vs SHV across all 12/12 factor×ordering combinations** on `2022–2026` (`9/12` also have negative absolute CAGR; only `pead_gap_go` under `rankAsc`/`alphabetic`/`reverse` eked out `+0.12%` to `+1.93%`, well below SHV `+3.92%`).

---

## 6. Exact Gaps & Root-Cause Diagnosis

1. **`avgWin >= +15%` conflicts with `10–40` day S&P 500/400 swing horizons**: Across 36 DEV trials, realized winning trades averaged **`+6.83%` to `+15.47%`** (and winners on `locked_validation`/`stress` ranged `+5.53%` to `+14.47%`). Pushing trailing stops wider (`22%`) only drove `T36` over `+15%` (`+15.47%`) at the cost of `29.20%` active DD and negative ex-Top3 return (`−4.04%`).
2. **`activeMaxCloseDrawdown <= 20%` conflicts with 100% active concentrated equity without regime gating**: Holding 5 slots (`20%` each, `~77–85%` average exposure) with no market-regime filter suffers `31%–55%` active drawdowns in `2022–2026` even with `6%–8%` stops, because overnight gaps jump to **`−12.44%` to `−16.63%`** in `locked_validation` (and up to `−30.73%` genuine earnings gap `FOSL` in `2012–2016` stress).
3. **Complete out-of-sample regime breakdown in 2022–2026 (`SHV +3.92%`)**: All 3 factors posted positive excess Sharpe in zero/low-rate bull regimes (`2012–2016` and `2017–2021`) and **underperformed SHV in 12/12 factor×ordering runs** during the higher-rate, higher-dispersion `2022–2026` cohort. The old `short-us-precision` gains on 2022–2026 were driven by crash-mean-reversion + 40,368-trial selection + Goodhart streak gaming.
4. **Data hygiene finding**: Spin-off ex-date price drops (`DF` 2013-05-24, `CAG` 2016-11-10) exist in the unadjusted spin-off series of `combined2011` and should be flagged in any future long-horizon event study.

---

## 7. Honest Recommendation & Next Research Steps

**Recommendation: REJECT all 3 Track B candidates for live/paper-promotion trading. Do NOT tune past the 36-trial budget.**

- Keep the **2026-12-28 forward tracking template** ([forward-tracking-template-20261228.json](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/forward-tracking-template-20261228.json), [forward-tracking-template-20261228.csv](file:///Users/zhengzefeng/Person/MarketPlayer/reports/short-swing/forward-tracking-template-20261228.csv)) strictly in `watch_falsified_research_only` status (no cron, no live orders).
- **Capital allocation implication**: Do not divert capital from **Long-Term Track A** (`20% SPY + 80% H1 + cash sweep`) into short-term single-stock swing trading until a genuinely new data edge exists.
- **Concrete next research steps (if revisiting short-term later)**:
  1. **True earnings-surprise data (EPS/Revenue beat vs consensus SUE + guidance revision)** — raw 8-K Item 2.02 price gap alone cannot separate real fundamental drift from priced-in sell-the-news exhaustion.
  2. **Portfolio-level regime & volatility targeting** (e.g., `SPY > SMA200` + inverse-vol position sizing at `10`–`15` slots, max `1%` volatility-risk budget per trade) — structurally required to keep 100% active equity DD `<= 20%` without SHV dilution.
  3. **Spin-off corporate-action reconciliation** on `combined2011` (`DF`, `CAG`, and any other unadjusted distributions).
  4. **Lower win-size target or longer horizon**: for `+15%+` avg winning trades, academic trend/PEAD literature operates on **60–180 trading day horizons** (closer to Track A weekly momentum), not `10–40` day swing trades.

---

## 8. Deliverables & Verification Checklist

- [short-swing-protocol.json](file:///Users/zhengzefeng/Person/MarketPlayer/src/scripts/short-swing-protocol.json) — pre-registered 36-trial protocol (`sha256=53ea443de5a5...`)
- [short-swing-factors.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/short-swing-factors.ts) — 3 causal factor signal generators + missing-bar-safe `indexStock`
- [short-swing-replay.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/services/quant/short-swing-replay.ts) — 100% active-capital replay engine + PSR/DSR math
- [short-swing-research.ts](file:///Users/zhengzefeng/Person/MarketPlayer/src/scripts/short-swing-research.ts) — reproducible end-to-end research & audit runner
- [short-swing-factors.test.ts](file:///Users/zhengzefeng/Person/MarketPlayer/tests/short-swing-factors.test.ts) — 10 unit tests (protocol, indexing, PIT, zero-lookahead, full-sample truncation, corrupt-close valid-open gap stops, write-offs, same-day cash, DSR monotonicity)
- `reports/short-swing/`: `data-pit-audit.json`, `dev-trials.{csv,json}`, `winners-matrix.csv`, `ordering-invariance.csv`, `summary.json`, `trades-*.csv` (18 files), `days-*.csv` (9 files), `forward-tracking-template-20261228.{json,csv}`
