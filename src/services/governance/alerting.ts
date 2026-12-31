import { config } from '../../config';
import { logger } from '../../utils/logger';
import { sendMessageToChat, sendMessageToUser } from '../feishu/bot';
import { buildAlertCard } from '../feishu/control-cards';
import { isEmailConfigured, sendEmail } from '../email/mailer';
import { getActiveIterationFocus, isGlobalEmergencyPaused, listTaskStates } from './control-plane-store';

const alertCooldowns = new Map<string, number>();
const COOLDOWN_MS = 30 * 60_000;

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

export function resetAlertCooldownsForTests(): void {
  alertCooldowns.clear();
}

/** 23:00–07:30 Asia/Shanghai 静默窗（仅放行 P0 严重熔断/实盘风险，延迟 P1） */
export function isQuietHoursShanghai(now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
    timeZone: 'Asia/Shanghai',
  }).formatToParts(now);
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
  return hour >= 23 || hour < 7 || (hour === 7 && minute < 30);
}

export function isFeishuAppConfigured(): boolean {
  const appId = (process.env.FEISHU_APP_ID ?? config.FEISHU_APP_ID ?? '').trim();
  const appSecret = (process.env.FEISHU_APP_SECRET ?? config.FEISHU_APP_SECRET ?? '').trim();
  return Boolean(appId && appSecret);
}

/**
 * 统一向管理员推送飞书交互卡片（优先级：飞书自建应用私聊/群 → 飞书 Webhook 降级 → Email 兜底）
 */
export async function deliverGovernanceCard(params: {
  title: string;
  markdownFallback: string;
  card: Record<string, unknown>;
  severity?: 'P0' | 'P1' | 'info';
  fetchImpl?: typeof fetch;
}): Promise<{ delivered: boolean; channel: 'feishu_app' | 'feishu_webhook' | 'bark' | 'email' | 'none' }> {
  const fetchFn = params.fetchImpl ?? fetch;

  // 1. Feishu App Bot (preferred interactive channel)
  if (isFeishuAppConfigured()) {
    const adminOpenIds = (process.env.FEISHU_ADMIN_OPEN_IDS
      ? process.env.FEISHU_ADMIN_OPEN_IDS.split(',').map(v => v.trim()).filter(Boolean)
      : (config.FEISHU_ADMIN_OPEN_IDS ?? []));
    const defaultChatId = (process.env.FEISHU_DEFAULT_CHAT_ID ?? config.FEISHU_DEFAULT_CHAT_ID ?? '').trim();

    let sentAny = false;
    for (const openId of adminOpenIds) {
      const res = await sendMessageToUser(openId, { card: params.card });
      if (res?.messageId) sentAny = true;
    }
    if (!sentAny && defaultChatId) {
      const res = await sendMessageToChat(defaultChatId, { card: params.card });
      if (res?.messageId) sentAny = true;
    }
    if (sentAny) {
      if (params.severity === 'P0') {
        await sendBarkUrgentFallback(params.title, params.markdownFallback, fetchFn);
      }
      return { delivered: true, channel: 'feishu_app' };
    }
  }

  // 2. Feishu Custom Webhook (fixed protocol: card as object + header.template + check JSON code === 0)
  const webhookUrl = (process.env.FEISHU_WEBHOOK ?? config.FEISHU_WEBHOOK ?? '').trim();
  if (webhookUrl) {
    try {
      const response = await fetchFn(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg_type: 'interactive', card: params.card }),
      });
      if (response.ok) {
        let codeOk = true;
        if (typeof response.json === 'function') {
          try {
            const body = (await response.json()) as { code?: number; StatusCode?: number };
            if (typeof body?.code === 'number' && body.code !== 0) codeOk = false;
            if (typeof body?.StatusCode === 'number' && body.StatusCode !== 0) codeOk = false;
          } catch {
            // Non-JSON 200 mock response treated as ok
          }
        }
        if (codeOk) {
          if (params.severity === 'P0') {
            await sendBarkUrgentFallback(params.title, params.markdownFallback, fetchFn);
          }
          return { delivered: true, channel: 'feishu_webhook' };
        }
      }
    } catch (err) {
      logger.warn('Feishu webhook delivery failed:', err);
    }
  }

  // 3. P0 Bark urgent fallback
  if (params.severity === 'P0' && (await sendBarkUrgentFallback(params.title, params.markdownFallback, fetchFn))) {
    return { delivered: true, channel: 'bark' };
  }

  // 4. Email SMTP/Resend fallback (useful while Feishu credentials are pending Day-0 setup)
  const adminEmail = (process.env.ADMIN_EMAIL ?? config.ADMIN_EMAIL ?? '').trim();
  if (adminEmail && isEmailConfigured()) {
    const res = await sendEmail({
      to: adminEmail,
      subject: params.title,
      html: `<pre style="font-family:monospace;white-space:pre-wrap">${params.markdownFallback.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] || c))}</pre>`,
    });
    if (res?.messageId) {
      return { delivered: true, channel: 'email' };
    }
  }

  return { delivered: false, channel: 'none' };
}

async function sendBarkUrgentFallback(title: string, body: string, fetchFn: typeof fetch): Promise<boolean> {
  const deviceKey = (process.env.BARK_DEVICE_KEY ?? config.BARK_DEVICE_KEY ?? '').trim();
  if (!deviceKey) return false;
  const base = (config.BARK_SERVER_URL || 'https://api.day.app').replace(/\/+$/, '');
  try {
    const res = await fetchFn(`${base}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_key: deviceKey,
        title: title.slice(0, 80),
        body: body.slice(0, 300),
        level: 'timeSensitive',
        group: 'MarketPlayer',
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 分级实时告警（30 分钟同源冷却去重 + P1 夜间静默保护） */
export async function sendGovernanceAlert(params: {
  dedupKey: string;
  severity: 'P0' | 'P1';
  title: string;
  detail: string;
  taskId?: string;
  canRetry?: boolean;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<{ sent: boolean; suppressedReason?: string; channel?: string }> {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();

  if (params.severity === 'P1' && isQuietHoursShanghai(now)) {
    return { sent: false, suppressedReason: 'QUIET_HOURS' };
  }

  const lastSent = alertCooldowns.get(params.dedupKey);
  if (lastSent && nowMs - lastSent < COOLDOWN_MS) {
    return { sent: false, suppressedReason: 'COOLDOWN_30M' };
  }

  const card = buildAlertCard({
    severity: params.severity,
    title: params.title,
    detail: params.detail,
    taskId: params.taskId,
    canRetry: params.canRetry,
  });
  const res = await deliverGovernanceCard({
    title: `[${params.severity}] ${params.title}`,
    markdownFallback: `${params.title}\n\n${params.detail}`,
    card,
    severity: params.severity,
    fetchImpl: params.fetchImpl,
  });
  if (res.delivered) {
    alertCooldowns.set(params.dedupKey, nowMs);
  }
  return { sent: res.delivered, channel: res.channel };
}

/** 发送一次最小无敏感信息外部 Dead-Man's-Switch 心跳 */
export async function pingExternalHeartbeat(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const url = (process.env.HEARTBEAT_PING_URL ?? config.HEARTBEAT_PING_URL ?? '').trim();
  if (!url) return false;

  try {
    const [emergencyPaused, states, focus] = await Promise.all([
      isGlobalEmergencyPaused(),
      listTaskStates(),
      getActiveIterationFocus(),
    ]);
    const failing = states.filter(s => s.circuitOpen || s.consecutiveFailures >= 3).length;
    const payload = {
      ts: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      emergencyPaused,
      managedTasks: states.length,
      failingTasks: failing,
      focusWeek: focus?.weekOf ?? null,
      focusMode: focus?.mode ?? null,
    };
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch (err) {
    logger.warn('External heartbeat ping failed:', err);
    return false;
  }
}

export function startHeartbeatMonitor(): void {
  const url = (process.env.HEARTBEAT_PING_URL ?? config.HEARTBEAT_PING_URL ?? '').trim();
  if (!url || heartbeatTimer) return;
  const intervalMs = Math.max(15_000, (config.HEARTBEAT_INTERVAL_SEC ?? 60) * 1000);
  void pingExternalHeartbeat();
  heartbeatTimer = setInterval(() => {
    void pingExternalHeartbeat();
  }, intervalMs);
  heartbeatTimer.unref?.();
  logger.info(`External Dead-Man's-Switch heartbeat started (every ${intervalMs / 1000}s)`);
}

export function stopHeartbeatMonitor(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}
