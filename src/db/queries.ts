import { query, queryOne } from '../db/postgres';
import { User, BrokerAccount, ManualPosition, NotificationSettings } from '../models/user';
import { Signal, SignalDelivery, NewsItem } from '../models/signal';
import { Order, PositionProtection, PositionProtectionStatus } from '../models/order';

// ==================== 用户相关 ====================

export async function getUserByDiscordId(discordUserId: string): Promise<User | null> {
  return queryOne<User>(`
    SELECT * FROM users WHERE discord_user_id = $1
  `, [discordUserId]);
}

export async function getUserById(userId: string): Promise<User | null> {
  return queryOne<User>(`
    SELECT * FROM users WHERE id = $1
  `, [userId]);
}

/** Only notification fields are writable; omitted fields retain their existing values. */
export async function updateNotificationSettings(userId: string, data: Partial<NotificationSettings>): Promise<User | null> {
  const columns: Record<keyof NotificationSettings, string> = {
    notificationChannels: 'notification_channels', email: 'email', feishuOpenId: 'feishu_open_id',
    telegramChatId: 'telegram_chat_id', barkUrl: 'bark_url', ntfyTopic: 'ntfy_topic',
    webhookUrl: 'webhook_url', notificationPreferences: 'notification_preferences',
  };
  const values: unknown[] = [];
  const fields: string[] = [];
  for (const key of Object.keys(columns) as (keyof NotificationSettings)[]) {
    if (data[key] === undefined) continue;
    values.push(key === 'notificationPreferences' ? JSON.stringify(data[key]) : data[key]);
    fields.push(`${columns[key]} = $${values.length}${key === 'notificationPreferences' ? '::jsonb' : ''}`);
  }
  if (!fields.length) return getUserById(userId);
  values.push(userId);
  return queryOne<User>(`UPDATE users SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${values.length} RETURNING *`, values);
}

export async function createUser(data: {
  discordUserId: string;
  discordUsername: string;
  riskPreference?: string;
}): Promise<User> {
  const result = await queryOne<User>(`
    INSERT INTO users (discord_user_id, discord_username, risk_preference)
    VALUES ($1, $2, $3)
    RETURNING *
  `, [data.discordUserId, data.discordUsername, data.riskPreference || 'balanced']);
  if (!result) throw new Error('Failed to create user');
  return result;
}

export async function getActiveUsersWithFutu(): Promise<User[]> {
  return query<User>(`
    SELECT DISTINCT u.* FROM users u
    JOIN broker_accounts ba ON u.id = ba.user_id
    WHERE u.is_active = true
      AND ba.broker = 'futu'
      AND ba.is_active = true
  `);
}

export async function getAllUsers(): Promise<User[]> {
  return query<User>(`
    SELECT * FROM users WHERE is_active = true
  `);
}

// ==================== 券商账户相关 ====================

export async function getBrokerAccount(userId: string, broker: string): Promise<BrokerAccount | null> {
  return queryOne<BrokerAccount>(`
    SELECT * FROM broker_accounts 
    WHERE user_id = $1 AND broker = $2 AND is_active = true
  `, [userId, broker]);
}

export async function getBrokerAccounts(userId: string): Promise<BrokerAccount[]> {
  return query<BrokerAccount>(`
    SELECT * FROM broker_accounts 
    WHERE user_id = $1 AND is_active = true
  `, [userId]);
}

// ==================== 手动持仓相关 ====================

export async function getManualPositions(userId: string): Promise<ManualPosition[]> {
  return query<ManualPosition>(`
    SELECT * FROM manual_positions WHERE user_id = $1
  `, [userId]);
}

// ==================== 资讯相关 ====================

export async function createNewsItem(data: Partial<NewsItem>): Promise<NewsItem | null> {
  return queryOne<NewsItem>(`
    INSERT INTO news_items (
      source, external_id, title, content, url,
      market, symbols, trigger_type, published_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (source, external_id) DO NOTHING
    RETURNING *
  `, [
    data.source,
    data.externalId,
    data.title,
    data.content,
    data.url,
    data.market,
    data.symbols,
    data.triggerType,
    data.publishedAt,
  ]);
}

export async function getNewsItem(newsItemId: string): Promise<NewsItem | null> {
  return queryOne<NewsItem>(`
    SELECT * FROM news_items WHERE id = $1
  `, [newsItemId]);
}

export async function updateNewsItem(newsItemId: string, data: Partial<NewsItem>): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let paramIndex = 1;

  if (data.aiSummary !== undefined) {
    fields.push(`ai_summary = $${paramIndex++}`);
    values.push(data.aiSummary);
  }
  if (data.aiImpactAnalysis !== undefined) {
    fields.push(`ai_impact_analysis = $${paramIndex++}`);
    values.push(data.aiImpactAnalysis);
  }
  if (data.aiProcessed !== undefined) {
    fields.push(`ai_processed = $${paramIndex++}`);
    values.push(data.aiProcessed);
  }
  if (data.aiProcessedAt !== undefined) {
    fields.push(`ai_processed_at = $${paramIndex++}`);
    values.push(data.aiProcessedAt);
  }

  if (fields.length === 0) return;

  values.push(newsItemId);
  await query(`
    UPDATE news_items SET ${fields.join(', ')} WHERE id = $${paramIndex}
  `, values);
}

// ==================== 信号相关 ====================

export async function createSignal(data: Partial<Signal>): Promise<Signal> {
  const result = await queryOne<Signal>(`
    INSERT INTO signals (
      news_item_id, symbol, market, direction,
      confidence, suggested_position_pct, reasoning, expires_at,
      stop_loss_pct, take_profit_pct, trailing_stop_pct
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING *
  `, [
    data.newsItemId,
    data.symbol,
    data.market,
    data.direction,
    data.confidence,
    data.suggestedPositionPct,
    data.reasoning,
    data.expiresAt,
    data.stopLossPct,
    data.takeProfitPct,
    data.trailingStopPct,
  ]);
  if (!result) throw new Error('Failed to create signal');
  return result;
}

export async function getSignal(signalId: string): Promise<Signal | null> {
  return queryOne<Signal>(`
    SELECT * FROM signals WHERE id = $1
  `, [signalId]);
}

export async function updateSignalStatus(signalId: string, status: string): Promise<void> {
  await query(`
    UPDATE signals SET status = $1 WHERE id = $2
  `, [status, signalId]);
}

export async function updateSignal(signalId: string, data: Partial<Signal>): Promise<void> {
  await updateMappedFields('signals', signalId, data, {
    stopLossPct: 'stop_loss_pct',
    takeProfitPct: 'take_profit_pct',
    trailingStopPct: 'trailing_stop_pct',
  });
}

export async function getActiveSignalForSymbol(
  symbol: string,
  market: string,
): Promise<{ id: string } | null> {
  const result = await queryOne<{ id: string }>(
    `SELECT id FROM signals
     WHERE symbol = $1
       AND market = $2
       AND expires_at > NOW()
       AND status IN ('generated', 'sent')
     ORDER BY created_at DESC
     LIMIT 1`,
    [symbol, market],
  );
  return result || null;
}

// ==================== 信号推送相关 ====================

export async function createSignalDelivery(data: Partial<SignalDelivery>): Promise<SignalDelivery> {
  const result = await queryOne<SignalDelivery>(`
    INSERT INTO signal_deliveries (
      signal_id, user_id, order_token, risk_check_result, sent_at, status
    ) VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
  `, [
    data.signalId,
    data.userId,
    data.orderToken,
    JSON.stringify(data.riskCheckResult ?? {}),
    data.sentAt,
    data.status || 'pending',
  ]);
  if (!result) throw new Error('Failed to create signal delivery');
  return result;
}

export async function updateSignalDelivery(
  deliveryId: string,
  updates: Partial<SignalDelivery>
): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let paramIndex = 1;

  if (updates.discordMessageId !== undefined) {
    fields.push(`discord_message_id = $${paramIndex++}`);
    values.push(updates.discordMessageId);
  }
  if (updates.discordChannelId !== undefined) {
    fields.push(`discord_channel_id = $${paramIndex++}`);
    values.push(updates.discordChannelId);
  }
  if (updates.status !== undefined) {
    fields.push(`status = $${paramIndex++}`);
    values.push(updates.status);
  }
  if (updates.orderToken !== undefined) {
    fields.push(`order_token = $${paramIndex++}`);
    values.push(updates.orderToken);
  }
  if (fields.length === 0) return;

  values.push(deliveryId);
  await query(`
    UPDATE signal_deliveries SET ${fields.join(', ')} WHERE id = $${paramIndex}
  `, values);
}

export async function createDelivery(data: Partial<SignalDelivery>): Promise<SignalDelivery> {
  const result = await queryOne<SignalDelivery>(`
    INSERT INTO signal_deliveries (
      signal_id, user_id, discord_message_id, discord_channel_id,
      risk_check_result, status
    ) VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
  `, [
    data.signalId,
    data.userId,
    data.discordMessageId,
    data.discordChannelId,
    JSON.stringify(data.riskCheckResult),
    data.status || 'pending',
  ]);
  if (!result) throw new Error('Failed to create delivery');
  return result;
}

export async function getDelivery(deliveryId: string): Promise<SignalDelivery | null> {
  return queryOne<SignalDelivery>(`
    SELECT * FROM signal_deliveries WHERE id = $1
  `, [deliveryId]);
}

export async function updateDeliveryStatus(
  deliveryId: string,
  status: string,
  extra?: any
): Promise<void> {
  const fields = ['status = $1'];
  const values: any[] = [status];
  let paramIndex = 2;

  if (extra?.confirmedAt) {
    fields.push(`confirmed_at = $${paramIndex++}`);
    values.push(extra.confirmedAt);
  }
  if (extra?.ignoredAt) {
    fields.push(`ignored_at = $${paramIndex++}`);
    values.push(extra.ignoredAt);
  }
  if (extra?.expiredAt) {
    fields.push(`expired_at = $${paramIndex++}`);
    values.push(extra.expiredAt);
  }
  if (extra?.overrideRiskWarning !== undefined) {
    fields.push(`override_risk_warning = $${paramIndex++}`);
    values.push(extra.overrideRiskWarning);
  }
  if (extra?.overrideRiskWarningAt) {
    fields.push(`override_risk_warning_at = $${paramIndex++}`);
    values.push(extra.overrideRiskWarningAt);
  }

  values.push(deliveryId);
  await query(`
    UPDATE signal_deliveries SET ${fields.join(', ')} WHERE id = $${paramIndex}
  `, values);
}

export async function updateAdjustedPositionPct(
  deliveryId: string,
  adjustedPositionPct: number
): Promise<void> {
  await query(`
    UPDATE signal_deliveries SET adjusted_position_pct = $1 WHERE id = $2
  `, [adjustedPositionPct, deliveryId]);
}

// ==================== 订单相关 ====================

export async function createOrder(data: Partial<Order>): Promise<Order> {
  const result = await queryOne<Order>(`
    INSERT INTO orders (
      delivery_id, user_id, broker, symbol, market, direction,
      quantity, reference_price, pre_order_risk_check,
      order_role, parent_order_id, oco_group_id, order_type, time_in_force,
      trigger_price, limit_price, filled_quantity, deep_link
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
              $10, $11, $12, $13, $14, $15, $16, $17, $18)
    RETURNING *
  `, [
    data.deliveryId,
    data.userId,
    data.broker,
    data.symbol,
    data.market,
    data.direction,
    data.quantity,
    data.referencePrice,
    data.preOrderRiskCheck ? JSON.stringify(data.preOrderRiskCheck) : null,
    data.orderRole ?? 'entry',
    data.parentOrderId,
    data.ocoGroupId,
    data.orderType ?? 'MO',
    data.timeInForce ?? 'Day',
    data.triggerPrice,
    data.limitPrice,
    data.filledQuantity ?? 0,
    data.deepLink,
  ]);
  if (!result) throw new Error('Failed to create order');
  return result;
}

export async function updateOrderStatus(
  orderId: string,
  status: string,
  extra?: any
): Promise<void> {
  const fields = ['status = $1', 'updated_at = NOW()'];
  const values: any[] = [status];
  let paramIndex = 2;

  if (extra?.executedPrice !== undefined) {
    fields.push(`executed_price = $${paramIndex++}`);
    values.push(extra.executedPrice);
  }
  if (extra?.brokerOrderId) {
    fields.push(`broker_order_id = $${paramIndex++}`);
    values.push(extra.brokerOrderId);
  }
  if (extra?.failureType) {
    fields.push(`failure_type = $${paramIndex++}`);
    values.push(extra.failureType);
  }
  if (extra?.failureMessage) {
    fields.push(`failure_message = $${paramIndex++}`);
    values.push(extra.failureMessage);
  }

  for (const [key, column] of Object.entries(orderExtensionColumns)) {
    if (extra?.[key] !== undefined) {
      fields.push(`${column} = $${paramIndex++}`);
      values.push(extra[key]);
    }
  }

  values.push(orderId);
  await query(`
    UPDATE orders SET ${fields.join(', ')} WHERE id = $${paramIndex}
  `, values);
}

export async function updateOrderRetryCount(orderId: string, retryCount: number): Promise<void> {
  await query(`
    UPDATE orders SET retry_count = $1, updated_at = NOW() WHERE id = $2
  `, [retryCount, orderId]);
}

const orderExtensionColumns = {
  orderRole: 'order_role',
  parentOrderId: 'parent_order_id',
  ocoGroupId: 'oco_group_id',
  orderType: 'order_type',
  timeInForce: 'time_in_force',
  triggerPrice: 'trigger_price',
  limitPrice: 'limit_price',
  filledQuantity: 'filled_quantity',
  deepLink: 'deep_link',
} as const;

export async function getOrder(orderId: string): Promise<Order | null> {
  return queryOne<Order>('SELECT * FROM orders WHERE id = $1', [orderId]);
}

export async function updateOrder(orderId: string, data: Partial<Order>): Promise<void> {
  await updateMappedFields('orders', orderId, data, orderExtensionColumns, true);
}

// Column names and table names come only from internal allowlists; values stay parameterized.
async function updateMappedFields<T extends object>(
  table: string,
  id: string,
  data: T,
  columns: Partial<Record<keyof T, string>>,
  touchUpdatedAt = false,
): Promise<void> {
  const fields: string[] = [];
  const values: unknown[] = [];
  for (const key of Object.keys(columns) as Array<keyof T>) {
    if (data[key] !== undefined) {
      values.push(data[key]);
      fields.push(`${columns[key]} = $${values.length}`);
    }
  }
  if (fields.length === 0) return;
  if (touchUpdatedAt) fields.push('updated_at = NOW()');
  values.push(id);
  await query(`UPDATE ${table} SET ${fields.join(', ')} WHERE id = $${values.length}`, values);
}

// ==================== 持仓保护相关 ====================

type CreatePositionProtection = Pick<PositionProtection,
  'userId' | 'entryOrderId' | 'symbol' | 'market' | 'direction' | 'quantity'
> & Partial<Omit<PositionProtection, 'id' | 'createdAt' | 'updatedAt'>>;

export async function createPositionProtection(data: CreatePositionProtection): Promise<PositionProtection> {
  const result = await queryOne<PositionProtection>(`
    INSERT INTO position_protections (
      user_id, entry_order_id, symbol, market, direction, quantity,
      entry_price, stop_loss_price, take_profit_price, trailing_stop_pct,
      high_water_mark, stop_loss_order_id, take_profit_order_id, oco_group_id, status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
              COALESCE($14::uuid, gen_random_uuid()), $15)
    RETURNING *
  `, [
    data.userId, data.entryOrderId, data.symbol, data.market, data.direction, data.quantity,
    data.entryPrice, data.stopLossPrice, data.takeProfitPrice, data.trailingStopPct,
    data.highWaterMark, data.stopLossOrderId, data.takeProfitOrderId, data.ocoGroupId,
    data.status ?? 'pending_entry',
  ]);
  if (!result) throw new Error('Failed to create position protection');
  return result;
}

export async function getPositionProtection(id: string): Promise<PositionProtection | null> {
  return queryOne<PositionProtection>('SELECT * FROM position_protections WHERE id = $1', [id]);
}

export async function getPositionProtectionByEntryOrder(entryOrderId: string): Promise<PositionProtection | null> {
  return queryOne<PositionProtection>(
    'SELECT * FROM position_protections WHERE entry_order_id = $1', [entryOrderId],
  );
}

export async function getPositionProtections(
  userId: string,
  status?: PositionProtectionStatus,
): Promise<PositionProtection[]> {
  return query<PositionProtection>(`
    SELECT * FROM position_protections WHERE user_id = $1
    ${status === undefined ? '' : 'AND status = $2'}
    ORDER BY created_at DESC
  `, status === undefined ? [userId] : [userId, status]);
}

export async function updatePositionProtection(id: string, data: Partial<PositionProtection>): Promise<void> {
  await updateMappedFields('position_protections', id, data, {
    quantity: 'quantity',
    entryPrice: 'entry_price',
    stopLossPrice: 'stop_loss_price',
    takeProfitPrice: 'take_profit_price',
    trailingStopPct: 'trailing_stop_pct',
    highWaterMark: 'high_water_mark',
    stopLossOrderId: 'stop_loss_order_id',
    takeProfitOrderId: 'take_profit_order_id',
    ocoGroupId: 'oco_group_id',
    status: 'status',
  }, true);
}

export async function deletePositionProtection(id: string): Promise<void> {
  await query('DELETE FROM position_protections WHERE id = $1', [id]);
}

// ==================== 风控日志相关 ====================

export async function logRiskOverride(data: {
  userId: string;
  deliveryId: string;
  overrideType: string;
  originalRiskStatus?: string;
  riskSnapshot: any;
}): Promise<void> {
  await query(`
    INSERT INTO risk_override_logs (
      user_id, delivery_id, override_type, original_risk_status, risk_snapshot
    ) VALUES ($1, $2, $3, $4, $5)
  `, [
    data.userId,
    data.deliveryId,
    data.overrideType,
    data.originalRiskStatus,
    JSON.stringify(data.riskSnapshot),
  ]);
}
