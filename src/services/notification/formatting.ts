import { Signal } from '../../models/signal';

export function protectionSummary(signal: Pick<Signal, 'stopLossPct' | 'takeProfitPct' | 'trailingStopPct'>): string {
  const pct = (value: number | null | undefined): string => value == null ? '未设置' : `${value}%`;
  return `止损: ${pct(signal.stopLossPct)} | 止盈: ${pct(signal.takeProfitPct)} | 移动止损: ${pct(signal.trailingStopPct)}`;
}

export function referencePriceLine(price?: number | null): string[] {
  return price != null && Number.isFinite(price) && price > 0 ? [`参考价格: ${price}`] : [];
}

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
