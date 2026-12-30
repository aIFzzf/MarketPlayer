import { logger } from '../../utils/logger';
import { config } from '../../config';
import { getDelivery, getUserById } from '../../db/queries';
import type { FeishuEvent, FeishuCardActionEvent } from './types';
import {
  stepIgnoreDelivery,
  stepAbandonDelivery,
  stepGetCopyTradeInfo,
} from '../../queues/steps/order-interact';
import { updateMessage } from './bot';
import { remindQueue } from '../../queues/remind-queue';

export type GovernanceCardActionHandler = (
  eventData: FeishuCardActionEvent,
) => Promise<{ toast?: string; card?: Record<string, unknown> } | void>;

let governanceCardHandler: GovernanceCardActionHandler | null = null;

/** 注册治理/控制面卡片动作处理器（由 control-ws / 治理控制面初始化时注入） */
export function registerGovernanceCardHandler(handler: GovernanceCardActionHandler | null): void {
  governanceCardHandler = handler;
}

const BLOCKED_ORDER_ACTIONS = new Set([
  'confirm',
  'retry_order',
  'confirm_warn',
  'adjust',
  'adjust_confirm',
]);

/** 判断 open_id 是否在管理员白名单中（未配置白名单时返回 false） */
export function isFeishuAdminOpenId(openId: string | undefined): boolean {
  if (!openId) return false;
  const raw = process.env.FEISHU_ADMIN_OPEN_IDS;
  const list = raw !== undefined
    ? raw.split(',').map(v => v.trim()).filter(Boolean)
    : (config.FEISHU_ADMIN_OPEN_IDS ?? []);
  return list.includes(openId.trim());
}

/**
 * 处理飞书事件回调
 */
export async function handleFeishuEvent(event: FeishuEvent): Promise<any> {
  const { header, event: eventData } = event;

  // URL验证
  if (header.event_type === 'url_verification') {
    return { challenge: (eventData as any).challenge };
  }

  // 卡片按钮点击事件
  if (header.event_type === 'card.action.trigger' && eventData && 'action' in eventData) {
    const result = await handleCardAction(eventData);
    return result ?? { code: 0 };
  }

  logger.warn(`Unknown Feishu event type: ${header.event_type}`);
  return { code: 0 };
}

/**
 * 处理卡片按钮点击
 *
 * 安全红线（P6）：
 * - 彻底禁止飞书卡片直接下单、调仓下单及绕过风控告警（confirm / confirm_warn / adjust / adjust_confirm / retry_order）
 * - 治理控制面动作（domain === 'governance'）仅放行 FEISHU_ADMIN_OPEN_IDS 白名单管理员
 * - 交易信号只读辅助动作（ignore / abandon / remind / copy_trade）校验 open_id 归属
 */
export async function handleCardAction(
  eventData: FeishuCardActionEvent,
): Promise<{ toast?: string; card?: Record<string, unknown> } | undefined> {
  try {
    const { action, open_message_id, open_id } = eventData;
    const value = action?.value ?? {};

    // 治理与需求控制面动作路由
    if (value.domain === 'governance') {
      if (!isFeishuAdminOpenId(open_id)) {
        logger.warn(`Rejected unauthorized Feishu governance action from open_id=${open_id ?? 'unknown'}`);
        return { toast: '⛔ 无权限：仅管理员本人可在飞书操作控制面' };
      }
      if (!governanceCardHandler) {
        logger.warn('Received Feishu governance card action before handler was registered');
        return { toast: '⚠️ 控制面处理器尚未就绪，请稍后重试' };
      }
      const res = await governanceCardHandler(eventData);
      return res ?? undefined;
    }

    const { action: actionType, deliveryId } = value;
    logger.info(`Feishu card action: ${actionType}, delivery: ${deliveryId}`);

    // 硬阻断所有飞书端实盘下单与风控覆盖动作
    if (BLOCKED_ORDER_ACTIONS.has(String(actionType))) {
      logger.warn(`Blocked Feishu direct order action "${actionType}" from open_id=${open_id ?? 'unknown'}`);
      await updateCardMessage(
        open_message_id,
        '⛔ 安全护栏：飞书端已禁用直接下单、调仓下单与风控覆盖，请前往桌面交易台或券商 App 人工核对操作。',
      );
      return { toast: '⛔ 飞书端禁止直接下单' };
    }

    // 校验 open_id 归属（若能查到推送与用户，禁止他人操作）
    if (deliveryId && open_id) {
      const delivery = await getDelivery(deliveryId);
      if (delivery) {
        const owner = await getUserById(delivery.userId);
        if (owner?.feishuOpenId && owner.feishuOpenId !== open_id && !isFeishuAdminOpenId(open_id)) {
          logger.warn(`Rejected Feishu signal action from non-owner open_id=${open_id} for delivery=${deliveryId}`);
          return { toast: '⛔ 无权操作他人的信号推送' };
        }
      }
    }

    // 立即禁用按钮
    await disableCardButtons(open_message_id);

    switch (actionType) {
      case 'ignore': {
        const result = await stepIgnoreDelivery(deliveryId);
        await updateCardMessage(
          open_message_id,
          result.kind === 'ok' ? '已忽略本次信号参考' : '❌ 推送记录不存在或已失效',
        );
        break;
      }
      case 'abandon': {
        const result = await stepAbandonDelivery(deliveryId);
        await updateCardMessage(
          open_message_id,
          result.kind === 'ok' ? '❌ 已放弃本次交易' : '❌ 推送记录不存在或已失效',
        );
        break;
      }
      case 'remind': {
        await handleRemind(deliveryId, open_id, open_message_id);
        break;
      }
      case 'copy_trade': {
        const result = await stepGetCopyTradeInfo(deliveryId);
        if (result.kind === 'not_found') {
          await updateCardMessage(open_message_id, '❌ 推送记录或信号不存在');
          break;
        }
        const { payload } = result;
        const text = [
          '📋 交易信息（可复制，请到券商 App 手动下单）',
          `标的: ${payload.symbol}`,
          `市场: ${payload.market.toUpperCase()}`,
          `方向: ${payload.direction === 'long' ? '买入' : '卖出'}`,
          `参考仓位: ${payload.suggestedPositionPct}%`,
          `依据: ${payload.reasoning}`,
        ].join('\n');
        await updateCardMessage(open_message_id, text);
        break;
      }
      default:
        await updateCardMessage(open_message_id, '未知操作');
    }
    return undefined;
  } catch (error) {
    logger.error('Error handling Feishu card action:', error);
    return undefined;
  }
}

/**
 * 禁用卡片所有按钮
 */
async function disableCardButtons(messageId: string): Promise<void> {
  const card = {
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'plain_text',
          content: '处理中...',
        },
      },
    ],
  };
  await updateMessage(messageId, card);
}

/**
 * 更新卡片消息
 */
async function updateCardMessage(messageId: string, content: string): Promise<void> {
  const card = {
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'plain_text',
          content,
        },
      },
    ],
  };
  await updateMessage(messageId, card);
}

/**
 * 处理提醒
 */
async function handleRemind(
  deliveryId: string,
  openId: string,
  messageId: string,
): Promise<void> {
  const jobId = `remind-feishu-${deliveryId}`;
  const existing = await remindQueue.getJob(jobId);
  if (existing) {
    await updateCardMessage(messageId, '⏰ 提醒已设置，请等待');
    return;
  }

  await remindQueue.add(
    'send-remind',
    { deliveryId, feishuOpenId: openId },
    { delay: 30 * 60 * 1000, jobId },
  );

  await updateCardMessage(messageId, '⏰ 好的，将在 30 分钟后提醒您此信号');
}
