import { NotificationEventType, NotificationUrgency } from '../../models/user';
import { escapeHtml } from '../notification/formatting';
import { NotificationPayload } from '../notification/types';

const events: Record<NotificationEventType, { label: string; color: string }> = {
  news: { label: '资讯', color: '#2563eb' },
  signal: { label: 'AI 信号', color: '#7c3aed' },
  order: { label: '订单回报', color: '#08916f' },
  protection: { label: '持仓保护', color: '#d97706' },
  daily_review: { label: '每日复盘', color: '#08916f' },
  pre_market: { label: '盘前分析', color: '#4f46e5' },
};
const urgencies: Record<NotificationUrgency, { label: string; color: string; background: string }> = {
  low: { label: '低优先级', color: '#475569', background: '#f1f5f9' },
  normal: { label: '普通', color: '#1d4ed8', background: '#eff6ff' },
  high: { label: '重要', color: '#b45309', background: '#fffbeb' },
  critical: { label: '紧急', color: '#b91c1c', background: '#fef2f2' },
};
const markets: Record<string, string> = { us: '美股', hk: '港股', a: 'A股', btc: '加密货币' };

function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Untrusted metadata must never create an unsafe email link. */ }
  return undefined;
}

function isLoopback(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.replace(/\.$/, ''));
}

export function renderNotificationEmail(payload: NotificationPayload): string {
  const event = events[payload.eventType];
  const urgency = urgencies[payload.urgency];
  const metadata = payload.metadata ?? {};
  const market = typeof metadata.market === 'string' ? metadata.market : '';
  const symbol = typeof metadata.symbol === 'string' ? metadata.symbol : '';
  const tag = [markets[market] ?? market.toUpperCase(), symbol].filter(Boolean).join(' · ');
  const workbench = httpUrl(payload.workbenchUrl);
  const article = httpUrl(metadata.url);
  const useArticle = article && !isLoopback(article) && (!workbench || isLoopback(workbench));
  const target = useArticle ? article.href : workbench?.href;
  const badgeStyle = 'display:inline-block;padding:4px 10px;border-radius:6px;font-size:12px;font-weight:600;';

  // Inline styles and a presentation table work in mobile and desktop mail clients.
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(payload.title)}</title></head>
<body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif;color:#0f172a;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
<tr><td style="padding:24px;border-top:4px solid ${event.color};">
  <div style="font-size:12px;letter-spacing:1px;color:#64748b;margin-bottom:18px;">MarketPlayer · 消息通知</div>
  <span style="${badgeStyle}background:${event.color};color:#ffffff;">${event.label}</span>
  <span style="${badgeStyle}background:${urgency.background};color:${urgency.color};">${urgency.label}</span>
  ${tag ? `<div style="margin-top:16px;"><span style="${badgeStyle}background:#f1f5f9;color:#475569;">${escapeHtml(tag)}</span></div>` : ''}
  <h1 style="margin:18px 0;font-size:22px;line-height:1.5;overflow-wrap:anywhere;">${escapeHtml(payload.title)}</h1>
  <div style="padding:18px;background:#f8fafc;border-radius:8px;font-size:15px;line-height:1.8;overflow-wrap:anywhere;">${escapeHtml(payload.body).replace(/\r\n|\r|\n/g, '<br>')}</div>
  ${target ? `<div style="margin-top:24px;"><a href="${escapeHtml(target)}" style="display:inline-block;padding:12px 22px;border-radius:8px;background:${event.color};color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;">${useArticle ? '查看原文' : '打开工作台'}</a></div>` : ''}
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">此邮件由 MarketPlayer 自动发送，可在通知设置中管理订阅。</td></tr>
</table></td></tr></table>
</body></html>`;
}
