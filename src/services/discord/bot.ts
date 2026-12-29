import { Client, GatewayIntentBits, REST, Routes, type RESTOptions } from 'discord.js';
import { ProxyAgent } from 'undici';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import {
  stepConfirmOrder,
  stepIgnoreDelivery,
  stepAbandonDelivery,
  stepAdjustAndConfirm,
  stepGetCopyTradeInfo,
} from '../../queues/steps/order-interact';
import type { ConfirmOrderResult } from '../../queues/steps/order-interact';
import { remindQueue } from '../../queues/remind-queue';

const DISCORD_API_HOSTS = ['discord.com', 'discordapp.com'];

let cachedProxyUrl: string | undefined;
let cachedProxyAgent: ProxyAgent | undefined;

function isDiscordBypassedByNoProxy(noProxyRaw: string | undefined): boolean {
  if (!noProxyRaw) return false;
  const entries = noProxyRaw
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
  for (const entry of entries) {
    if (entry === '*') return true;
    const normalized = entry.replace(/^\.+/, '');
    if (!normalized) continue;
    if (DISCORD_API_HOSTS.some(host => host === normalized || host.endsWith(`.${normalized}`))) {
      return true;
    }
  }
  return false;
}

/** Resolves an HTTP(S) proxy URL for Discord API traffic unless bypassed by NO_PROXY. */
export function resolveDiscordProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isDiscordBypassedByNoProxy(env.NO_PROXY || env.no_proxy)) {
    return undefined;
  }
  const candidate = (env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || '').trim();
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

function getDiscordProxyAgent(proxyUrl: string): ProxyAgent | undefined {
  if (cachedProxyAgent && cachedProxyUrl === proxyUrl) {
    return cachedProxyAgent;
  }
  try {
    const agent = new ProxyAgent(proxyUrl);
    cachedProxyUrl = proxyUrl;
    cachedProxyAgent = agent;
    return agent;
  } catch (error) {
    logger.warn('Failed to initialize Discord ProxyAgent:', error);
    return undefined;
  }
}

/** Builds discord.js REST options wired with an undici ProxyAgent when an HTTP(S) proxy is configured. */
export function buildDiscordRestOptions(env: NodeJS.ProcessEnv = process.env): Partial<RESTOptions> {
  const options: Partial<RESTOptions> = { version: '10' };
  if (env.NODE_ENV === 'test') return options;
  const proxyUrl = resolveDiscordProxyUrl(env);
  if (!proxyUrl) return options;
  const agent = getDiscordProxyAgent(proxyUrl);
  if (agent) {
    options.agent = agent;
  }
  return options;
}

export function resetDiscordProxyCacheForTests(): void {
  cachedProxyUrl = undefined;
  cachedProxyAgent = undefined;
}

export const discordClient = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
  ],
  rest: buildDiscordRestOptions(),
});

let startPromise: Promise<void> | null = null;
let handlersRegistered = false;

export async function startDiscordBot(): Promise<void> {
  if (discordClient.isReady()) {
    return;
  }

  if (startPromise) {
    return startPromise;
  }

  if (!handlersRegistered) {
    registerDiscordHandlers();
    handlersRegistered = true;
  }

  const loginPromise = Promise.race([
    new Promise<void>((resolve, reject) => {
      discordClient.once('ready', () => {
        logger.info(`Discord Bot online: ${discordClient.user?.tag}`);
        resolve();
      });
      discordClient.login(config.DISCORD_BOT_TOKEN).catch(reject);
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Discord login timeout after 20s')), 20000)
    ),
  ]).finally(() => {
    if (!discordClient.isReady()) {
      startPromise = null;
    }
  });

  startPromise = loginPromise;
  return loginPromise;
}

function registerDiscordHandlers(): void {
  discordClient.on('error', (error) => {
    logger.error('Discord client error:', error);
  });
  discordClient.on('shardError', (error, shardId) => {
    logger.warn(`Discord shard ${shardId} websocket error (will auto-reconnect): ${error.message}`);
  });

  // 按钮交互处理
  discordClient.on('interactionCreate', async (interaction) => {
    // Modal 提交处理
    if (interaction.isModalSubmit()) {
      try {
        const [action, deliveryId, orderToken] = interaction.customId.split(':');
        if (action === 'adjust_modal') {
          const positionPctStr = interaction.fields.getTextInputValue('position_pct');
          const result = await stepAdjustAndConfirm(deliveryId, orderToken, positionPctStr);

          if (result.kind === 'validation_error') {
            await interaction.reply({ content: `❌ ${result.message}`, ephemeral: true });
            return;
          }

          await interaction.deferUpdate();
          await replyConfirmResult(result as ConfirmOrderResult, interaction);
        }
      } catch (err) {
        logger.error('Modal submit handler error:', err);
      }
      return;
    }

    if (!interaction.isButton()) return;

    try {
      // 解析 customId: "action:deliveryId:orderToken"
      const [action, deliveryId, orderToken] = interaction.customId.split(':');

      // adjust 需要直接在 button interaction 上调用 showModal，
      // 不能在 deferUpdate 之后调用，因此提前处理
      if (action === 'adjust') {
        await handleAdjustPosition(deliveryId, orderToken, interaction);
        return;
      }
      if (action === 'remind') {
        await handleRemind(deliveryId, orderToken, interaction);
        return;
      }

      // ⚡ 必须立即 ACK，否则 Discord 3秒后显示"交互失败"
      await interaction.deferUpdate();

      // 立即禁用所有按钮（防止重复点击）
      await disableAllButtons(interaction);

      // 异步处理业务逻辑
      await handleButtonAction(action, deliveryId, orderToken, interaction);
    } catch (err) {
      logger.error('Button handler error:', err);
      await interaction.editReply({
        content: '❌ 处理失败，请重试或手动操作',
        components: []
      });
    }
  });
}

// 禁用消息中所有按钮
async function disableAllButtons(interaction: any): Promise<void> {
  const { ActionRowBuilder, ButtonBuilder } = await import('discord.js');

  const disabledComponents = interaction.message.components.map((row: any) => {
    const newRow = new ActionRowBuilder();
    newRow.addComponents(
      ...row.components.map((btn: any) =>
        ButtonBuilder.from(btn.toJSON()).setDisabled(true)
      )
    );
    return newRow;
  });

  await interaction.editReply({ components: disabledComponents });
}

async function replyConfirmResult(
  result: ConfirmOrderResult,
  interaction: any
): Promise<void> {
  switch (result.kind) {
    case 'queued':
      await interaction.editReply({ content: '⏳ 已确认，正在执行下单并回写结果...', components: [] });
      break;
    case 'not_found':
      await interaction.editReply({ content: '❌ 推送记录不存在或已失效', components: [] });
      break;
    case 'wrong_status':
      await interaction.editReply({ content: `⚠️ 当前状态为 ${result.currentStatus}，无法再次确认`, components: [] });
      break;
    case 'token_mismatch':
      await interaction.editReply({ content: '⚠️ 该按钮已过期，请使用最新消息操作', components: [] });
      break;
  }
}

// 按钮动作处理分发
async function handleButtonAction(
  action: string,
  deliveryId: string,
  orderToken: string,
  interaction: any
): Promise<void> {
  logger.info(`Button action: ${action}, delivery: ${deliveryId}`);

  switch (action) {
    case 'confirm':
    case 'retry_order': {
      const result = await stepConfirmOrder(deliveryId, orderToken, false);
      await replyConfirmResult(result, interaction);
      break;
    }
    case 'confirm_warn': {
      const result = await stepConfirmOrder(deliveryId, orderToken, true);
      await replyConfirmResult(result, interaction);
      break;
    }
    case 'ignore': {
      const result = await stepIgnoreDelivery(deliveryId);
      await interaction.editReply({
        content: result.kind === 'ok' ? '已忽略本次信号参考' : '❌ 推送记录不存在或已失效',
        components: [],
      });
      break;
    }
    case 'abandon': {
      const result = await stepAbandonDelivery(deliveryId);
      await interaction.editReply({
        content: result.kind === 'ok' ? '❌ 已放弃本次交易' : '❌ 推送记录不存在或已失效',
        components: [],
      });
      break;
    }
    case 'copy_trade': {
      const result = await stepGetCopyTradeInfo(deliveryId);
      if (result.kind === 'not_found') {
        await interaction.editReply({ content: '❌ 推送记录或信号不存在', components: [] });
        break;
      }
      const { payload } = result;
      const text = [
        '📋 交易信息（可复制）',
        `标的: ${payload.symbol}`,
        `市场: ${payload.market.toUpperCase()}`,
        `方向: ${payload.direction === 'long' ? '买入' : '卖出'}`,
        `参考仓位: ${payload.suggestedPositionPct}%`,
        `依据: ${payload.reasoning}`,
      ].join('\n');
      await interaction.editReply({
        content: `\`\`\`\n${text}\n\`\`\`\n请复制后前往券商 App 手动执行。`,
        components: [],
      });
      break;
    }
    default:
      await interaction.editReply({ content: '未知操作', components: [] });
  }
}

async function handleAdjustPosition(
  deliveryId: string,
  orderToken: string,
  interaction: any
): Promise<void> {
  const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = await import('discord.js');

  const modal = new ModalBuilder()
    .setCustomId(`adjust_modal:${deliveryId}:${orderToken}`)
    .setTitle('调整仓位');

  const input = new TextInputBuilder()
    .setCustomId('position_pct')
    .setLabel('仓位百分比 (1-20)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('例如：5')
    .setMinLength(1)
    .setMaxLength(2)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder<any>().addComponents(input));
  await interaction.showModal(modal);
}

async function handleRemind(
  deliveryId: string,
  _orderToken: string,
  interaction: any
): Promise<void> {
  const jobId = `remind-discord-${deliveryId}`;
  const existing = await remindQueue.getJob(jobId);
  if (existing) {
    await interaction.reply({ content: '⏰ 提醒已设置，请等待', ephemeral: true });
    return;
  }

  await remindQueue.add(
    'send-remind',
    { deliveryId, discordUserId: interaction.user.id },
    { delay: 30 * 60 * 1000, jobId }
  );

  await interaction.reply({ content: '⏰ 好的，将在 30 分钟后提醒您此信号', ephemeral: true });
}

/** Checks whether a Discord user identifier is a 17-20 digit numeric snowflake. */
export function isDiscordSnowflake(userId: unknown): userId is string {
  return typeof userId === 'string' && /^\d{17,20}$/.test(userId.trim());
}

export function isValidDiscordSnowflake(userId: string | null | undefined): boolean {
  return isDiscordSnowflake(userId);
}

// 推送信号给单个用户（gateway 可用时走 discord.js，否则降级 REST）
export async function sendSignalToUser(
  userId: string,
  message: any
): Promise<{ messageId: string; channelId: string } | null> {
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  if (!isDiscordSnowflake(normalizedUserId)) {
    logger.warn(`Skipping Discord DM for non-snowflake recipient: ${JSON.stringify(userId)}`);
    return null;
  }

  if (discordClient.isReady()) {
    try {
      const timeout = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('gateway send timeout')), 8000)
      );
      const send = (async () => {
        const user = await discordClient.users.fetch(normalizedUserId);
        const dm = await user.createDM();
        return dm.send(message);
      })();
      const sent = await Promise.race([send, timeout]);
      return { messageId: sent.id, channelId: sent.channelId };
    } catch (err: any) {
      logger.warn(`Gateway DM failed for user ${normalizedUserId}: ${err.message}, falling back to REST`);
    }
  }

  // 降级：通过 REST API 直接创建 DM 并发消息
  try {
    logger.info(`Falling back to REST DM for user ${normalizedUserId}`);
    const rest = new REST(buildDiscordRestOptions()).setToken(config.DISCORD_BOT_TOKEN);

    // 创建 DM 频道
    const dmChannel = await rest.post(Routes.userChannels(), {
      body: { recipient_id: normalizedUserId },
    }) as any;

    // REST 发送同样支持卡片和链接按钮。
    const body: Record<string, any> = {};
    if (typeof message === 'string') {
      body.content = message;
    } else {
      if (message.content) body.content = message.content;
      if (message.embeds)  body.embeds  = message.embeds;
      if (message.components) body.components = message.components;
    }

    const sent = await rest.post(Routes.channelMessages(dmChannel.id), { body }) as any;
    return { messageId: sent.id, channelId: dmChannel.id };
  } catch (err) {
    logger.error(`Failed to send REST DM to user ${normalizedUserId}:`, err);
    return null;
  }
}

// 编辑已发送的消息
export async function editMessage(
  channelId: string,
  messageId: string,
  newContent: any
): Promise<void> {
  try {
    const channel = await discordClient.channels.fetch(channelId);
    if (channel?.isTextBased()) {
      const message = await (channel as any).messages.fetch(messageId);
      await message.edit(newContent);
    }
  } catch (err) {
    logger.error(`Failed to edit message ${messageId}:`, err);
  }
}
