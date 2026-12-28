/** Gate 4 only. No I/O, strategy, portfolio or order dependencies. */
import { deepStrictEqual, ok } from 'node:assert';
import {
  CompanyFacts, computeFundamentalFactors, extractPitSnapshot, PitFact, SecRow,
} from './shadow-value-pit';

export const ISSUERS = {
  AAPL: 320193, AMZN: 1018724, GOOGL: 1652044, META: 1326801,
  MSFT: 789019, NVDA: 1045810, TSLA: 1318605,
} as const;
export const COMMON = 'CommonStockSharesOutstanding';
export const DEI = 'EntityCommonStockSharesOutstanding';
export const DILUTED = 'WeightedAverageNumberOfDilutedSharesOutstanding';
export const RESTATEMENT_TOLERANCE = 0.001; // Relative, for rounded comparative share disclosures only.
export interface PanelBar { date: string; close: number; lotFactor: number }
export interface AlignmentOptions {
  symbol?: string;
  multiClass?: boolean; // Additional veto only. Cannot clear a known multi-class CIK.
  calendar?: readonly string[]; // Exchange sessions, to distinguish holidays from holes.
}
export type RankingEligibility = 'eligible' | 'multi_class_unreconciled_blocked' | 'diluted_proxy_blocked'
  | 'missing_price_or_shares' | 'split_basis_ambiguous_blocked';

const positive = (v: number) => v > 0 && Number.isFinite(v);
const validDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d))
  && new Date(d).toISOString().slice(0, 10) === d;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Preserve accession-level evidence, including superseded rows, for same-end comparisons. */
export function instantHistory(raw: CompanyFacts, tag: typeof COMMON | typeof DEI, asOfDate: string): PitFact[] {
  const taxonomy = tag === DEI ? 'dei' : 'us-gaap';
  const rows = raw.facts[taxonomy]?.[tag]?.units?.shares ?? [];
  return rows.filter(r => r && r.filed < asOfDate && validDate(r.filed) && validDate(r.end)
    && r.end <= r.filed && r.start === undefined && /^10-[KQ](\/A)?$/.test(r.form)
    && typeof r.accn === 'string' && r.accn.trim() && Number.isFinite(r.val))
    .map(({ end, val, filed, accn, form }): PitFact => ({ taxonomy, tag, unit: 'shares', end, val, filed, accn, form }))
    .sort((a, b) => compare(a.filed, b.filed) || compare(a.accn, b.accn) || compare(a.end, b.end));
}

// Require an actual decision close. A weekend/holiday share date uses the preceding
// exchange session. A missing weekday observation is never silently carried forward.
function sessionAt(bars: readonly PanelBar[], date: string, calendar?: readonly string[]) {
  let i = bars.length - 1;
  while (i >= 0 && bars[i].date > date) i--;
  if (i < 0) return null;
  if (bars[i].date === date) return bars[i];
  const expected = calendar ? calendar.filter(d => d <= date).at(-1) : undefined;
  const weekday = new Date(date).getUTCDay();
  const daysBack = weekday === 0 ? 2 : weekday === 6 ? 1 : 0;
  const prior = new Date(Date.parse(date) - daysBack * 86400000).toISOString().slice(0, 10);
  return bars[i].date === (expected ?? prior) ? bars[i] : null;
}

function validPanel(bars: readonly PanelBar[], asOfDate: string) {
  return bars.at(-1)?.date === asOfDate && bars.every((bar, i) => positive(bar.lotFactor)
    && /^\d{4}-\d{2}-\d{2}$/.test(bar.date) && (!i || bars[i - 1].date < bar.date));
}

/** Ratio for (basisDate, asOfDate]. Any common suffix multiplier cancels. */
export function causalSplitRatio(panelBars: readonly PanelBar[], basisDate: string, asOfDate: string,
  calendar?: readonly string[]): number | null {
  const bars = panelBars.filter(b => b.date <= asOfDate);
  if (!validDate(basisDate) || !validDate(asOfDate) || basisDate > asOfDate || !validPanel(bars, asOfDate)) return null;
  const basis = sessionAt(bars, basisDate, calendar);
  const ratio = basis && basis.lotFactor / bars.at(-1)!.lotFactor;
  return ratio && positive(ratio) ? ratio : null;
}

/** A later filing is not in itself proof of a restatement. Compare the same
 * instant and tag with the latest revision public before the first crossed split.
 * A missing or contradictory anchor cannot establish a basis. */
export function inspectShareBasis(raw: CompanyFacts, shares: PitFact, panelBars: readonly PanelBar[],
  asOfDate: string, calendar?: readonly string[]) {
  const bars = panelBars.filter(b => b.date <= asOfDate);
  const unknown = (reason: string, prior: PitFact | null = null) =>
    ({ kind: 'unverified' as const, basisDate: null, reason, prior });
  if (shares.filed >= asOfDate || shares.start !== undefined || !Number.isSafeInteger(shares.val)
    || shares.val <= 0 || (shares.tag !== COMMON && shares.tag !== DEI)
    || !validPanel(bars, asOfDate)) return unknown('invalid_source_or_panel');
  const rows = instantHistory(raw, shares.tag, asOfDate);
  const history = rows.filter(r => r.end === shares.end);
  const matching = history.filter(r => r.filed === shares.filed && r.accn === shares.accn);
  if (!matching.length || matching.some(r => r.val !== shares.val)) return unknown('missing_or_conflicting_source');
  const end = sessionAt(bars, shares.end, calendar);
  const filed = sessionAt(bars, shares.filed, calendar);
  if (!end || !filed) return unknown('missing_basis_session');
  if (calendar) {
    const sessions = calendar.filter(d => d >= end.date && d <= asOfDate);
    const offset = bars.indexOf(end);
    if (sessions.length !== bars.length - offset || sessions.some((d, i) => bars[offset + i].date !== d)) {
      return unknown('incomplete_basis_window');
    }
  }
  const changes = bars.filter((b, i) => b.date > end.date && b.date <= filed.date
    && b.lotFactor !== bars[i - 1].lotFactor);
  if (!changes.length) {
    // A common-share fallback can itself be mis-scaled. AAPL's April 2014
    // filing changed a comparative by 1000x without an intervening split.
    // Keep the independent DEI cover tag separate from the suspect series.
    for (const comparison of rows.filter(r => r.accn === shares.accn && r.filed === shares.filed)) {
      const anchor = rows.filter(r => r.end === comparison.end && r.filed < comparison.filed).at(-1);
      if (anchor && sessionAt(bars, anchor.filed, calendar)?.lotFactor === filed.lotFactor
        && Math.abs(comparison.val / anchor.val - 1) > RESTATEMENT_TOLERANCE) {
        return unknown('unexplained_same_tag_revision', anchor);
      }
    }
    return { kind: 'end_basis' as const, basisDate: shares.end, reason: null, prior: null };
  }
  const prior = history.filter(r => r.filed < changes[0].date).at(-1);
  if (!prior || !Number.isSafeInteger(prior.val) || prior.val <= 0
    || history.some(r => r.accn === prior.accn && r.filed === prior.filed && r.val !== prior.val)) {
    return unknown('no_unique_pre_split_comparative');
  }
  const factor = end.lotFactor / filed.lotFactor;
  const unchanged = shares.val === prior.val;
  const restated = Math.abs(shares.val / (prior.val * factor) - 1) <= RESTATEMENT_TOLERANCE;
  if (unchanged === restated) return unknown('comparative_does_not_disambiguate', prior);
  return restated
    ? { kind: 'restated_filing_basis' as const, basisDate: shares.filed, reason: null, prior }
    : { kind: 'confirmed_end_basis' as const, basisDate: shares.end, reason: null, prior };
}

export function computePitAlignedMarketCapAndFactors(raw: CompanyFacts, panelBars: readonly PanelBar[],
  asOfDate: string, options: AlignmentOptions = {}) {
  const snapshot = extractPitSnapshot(raw, asOfDate);
  const { shares, cik, periodEnd, balance, ttm } = snapshot;
  const symbol = Object.entries(ISSUERS).find(([, id]) => id === Number(cik))?.[0];
  const multiClass = symbol === 'GOOGL' || symbol === 'META' || !!options.multiClass;
  const diluted = shares?.tag === DILUTED;
  const bars = panelBars.filter(b => b.date <= asOfDate);
  const last = bars.at(-1);
  const price = last?.date === asOfDate && positive(last.close) ? last : null;
  const nominal = price && price.close * price.lotFactor;
  const unadjustedCloseAsOf = nominal !== null && positive(nominal) ? nominal : null;
  const basis = shares && !diluted ? inspectShareBasis(raw, shares, bars, asOfDate, options.calendar) : null;
  const basisBar = basis?.basisDate ? sessionAt(bars, basis.basisDate, options.calendar) : null;
  const factor = basis?.basisDate ? causalSplitRatio(bars, basis.basisDate, asOfDate, options.calendar) : null;
  const aligned = factor && shares ? shares.val * factor : null;
  const validAlignment = aligned !== null && positive(aligned) && unadjustedCloseAsOf !== null
    && positive(aligned * unadjustedCloseAsOf);
  const rankingEligibility: RankingEligibility = multiClass ? 'multi_class_unreconciled_blocked'
    : diluted ? 'diluted_proxy_blocked'
    : !price || !shares ? 'missing_price_or_shares'
    : !symbol || (options.symbol !== undefined && options.symbol !== symbol) || !validAlignment ? 'split_basis_ambiguous_blocked'
    : 'eligible';
  const eligible = rankingEligibility === 'eligible';
  const alignedSharesAsOf = eligible ? aligned : null;
  // Keep the original fact immutable. Only the copy passed to the factor adapter changes units.
  const factors = computeFundamentalFactors({ ...snapshot,
    shares: shares && alignedSharesAsOf !== null ? { ...shares, val: alignedSharesAsOf } : null }, unadjustedCloseAsOf);
  const naive = eligible ? price!.close * shares!.val : null;
  const equivalent = eligible ? price!.close * (shares!.val * basisBar!.lotFactor) : null;
  const sources = (t: typeof ttm.ocf) => [...t.sources, ...t.quarters.flatMap(q => q.sources)];
  return {
    asOfDate, cik, periodEnd, rankingEligibility, multiClass, dilutedProxyBlocked: diluted,
    shares, rawShares: shares?.val ?? null, basis, basisSession: basisBar?.date ?? null,
    lotFactorAtBasis: basisBar?.lotFactor ?? null, lotFactorAsOf: price?.lotFactor ?? null,
    unadjustedCloseAsOf, splitAdjustedCloseAsOf: price?.close ?? null,
    splitAdjustmentFactor: factor, alignedSharesAsOf,
    naiveUnalignedMarketCap: naive, alignedMarketCap: factors.marketCap, equivalentMarketCap: equivalent,
    distortionRatio: naive !== null && factors.marketCap ? naive / factors.marketCap : null,
    ttmFcf: factors.fcf, netDebt: factors.netDebt, alignedFcfYield: factors.fcfYield, alignedEv: factors.enterpriseValue,
    financialSources: { ocf: sources(ttm.ocf), capex: sources(ttm.capex), cash: balance.cash,
      debt: Object.values(balance).filter(f => f && factors.debtTags?.includes(f.tag)) },
  };
}

const projection = (r: ReturnType<typeof computePitAlignedMarketCapAndFactors>) => ({
  alignedMarketCap: r.alignedMarketCap, alignedFcfYield: r.alignedFcfYield, alignedEv: r.alignedEv,
  rankingEligibility: r.rankingEligibility, unadjustedCloseAsOf: r.unadjustedCloseAsOf,
  alignedSharesAsOf: r.alignedSharesAsOf, splitAdjustmentFactor: r.splitAdjustmentFactor,
});

/** Physically remove later filings across all namespaces and later sessions.
 * Removing the archive's suffix splits changes BOTH price and lot units.
 * The naive diagnostic and absolute archive factors intentionally change. */
export function verifyMarketCapPrefixInvariance(raw: CompanyFacts, panelBars: readonly PanelBar[],
  asOfDate: string, options: AlignmentOptions = {}) {
  const full = computePitAlignedMarketCapAndFactors(raw, panelBars, asOfDate, options);
  const prefix: CompanyFacts = { ...raw, facts: {} };
  let excludedFacts = 0;
  for (const [namespace, concepts] of Object.entries(raw.facts)) {
    const copy: CompanyFacts['facts'][string] = {};
    prefix.facts[namespace] = copy;
    for (const [tag, concept] of Object.entries(concepts)) {
      const units: Record<string, SecRow[]> = {};
      for (const [unit, rows] of Object.entries(concept.units)) {
        units[unit] = rows.filter(r => r && r.filed < asOfDate);
        excludedFacts += rows.length - units[unit].length;
      }
      copy[tag] = { units };
    }
  }
  const kept = panelBars.filter(b => b.date <= asOfDate);
  const scale = kept.at(-1)?.lotFactor;
  ok(kept.at(-1)?.date === asOfDate && scale && positive(scale), 'Cannot rebase without an as-of session');
  const rebased = kept.map(b => ({ date: b.date, close: b.close * scale, lotFactor: b.lotFactor / scale }));
  const truncated = computePitAlignedMarketCapAndFactors(prefix, rebased, asOfDate,
    { ...options, calendar: options.calendar?.filter(d => d <= asOfDate) });
  deepStrictEqual(truncated.shares, full.shares);
  deepStrictEqual(truncated.basis, full.basis);
  deepStrictEqual(truncated.financialSources, full.financialSources);
  const original = projection(full), replay = projection(truncated);
  for (const key of Object.keys(original) as (keyof typeof original)[]) {
    const a = original[key], b = replay[key];
    ok(a === b || (typeof a === 'number' && typeof b === 'number'
      && Math.abs(a - b) <= 1e-12 * Math.max(Math.abs(a), Math.abs(b))), 'Prefix mismatch: ' + key);
  }
  return { full, replay, prefixInvariant: true, bitIdentical: JSON.stringify(original) === JSON.stringify(replay),
    prefixLotFactorAsOf: rebased.at(-1)!.lotFactor, excludedFacts, excludedBars: panelBars.length - kept.length };
}
