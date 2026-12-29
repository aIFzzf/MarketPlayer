import type { PoolClient } from 'pg';
import {
  buildMarketPrefixTitleVariants, newsIdentity, recentEventsSql, stripHeadlineDecorations, stripLeadingMarketPrefix,
} from '../services/news/event';
import { canonicalizeNewsUrl } from '../services/news/utils/rss';
import { query, queryOne } from '../db/postgres';
import { User, BrokerAccount, ManualPosition, NotificationSettings, RiskSettings, WatchlistItem, TradingRule, normalizeNotificationEvents } from '../models/user';
import { Signal, SignalDelivery, NewsItem } from '../models/signal';
import { Order, PositionProtection, PositionProtectionStatus } from '../models/order';

// ==================== 用户相关 ====================

export async function getUserByEmail(email: string): Promise<User | null> {
  return queryOne<User>('SELECT * FROM users WHERE LOWER(email) = $1', [email.trim().toLowerCase()]);
}

/** Used only for configured-admin login; ordinary email logins never provision users. */
export async function upsertUserByEmail(email: string): Promise<User> {
  const user = await queryOne<User>(`INSERT INTO users (email, notification_channels)
    VALUES ($1, '["email"]'::jsonb) ON CONFLICT (LOWER(email)) WHERE email IS NOT NULL
    DO UPDATE SET is_active = true, updated_at = NOW() RETURNING *`, [email.trim().toLowerCase()]);
  if (!user?.isActive) throw new Error('Unable to provision active email user');
  return user;
}

export async function getUserByDiscordId(discordUserId: string): Promise<User | null> {
  return queryOne<User>(`
    SELECT * FROM users WHERE discord_user_id = $1
  `, [discordUserId]);
}

// Preserve opt-outs when the JSON has both pre_market and preMarket. The shared
// recursive row converter would otherwise collapse them to a single key.
const notificationUserFields = "*, (notification_preferences->'events')::text AS raw_events";
type NotificationUser = User & { rawEvents?: string | null };
function notificationUser({ rawEvents, ...user }: NotificationUser): User {
  if (!rawEvents) return user;
  const events = normalizeNotificationEvents(JSON.parse(rawEvents));
  return { ...user, notificationPreferences: { ...user.notificationPreferences, events } };
}

export async function getUserById(userId: string): Promise<User | null> {
  const row = await queryOne<NotificationUser>(`SELECT ${notificationUserFields} FROM users WHERE id = $1`, [userId]);
  return row ? notificationUser(row) : null;
}

export async function updateRiskSettings(userId: string, data: Partial<RiskSettings>): Promise<User | null> {
  const columns: Record<keyof RiskSettings, string> = {
    riskPreference: 'risk_preference', customSinglePositionLimit: 'custom_single_position_limit',
    customTotalPositionLimit: 'custom_total_position_limit', customSingleOrderLimit: 'custom_single_order_limit',
    dailySignalLimit: 'daily_signal_limit', maxDailyLossPct: 'max_daily_loss_pct',
    defaultStopLossPct: 'default_stop_loss_pct', defaultTakeProfitPct: 'default_take_profit_pct',
    maxOpenPositions: 'max_open_positions',
  };
  const values: unknown[] = [];
  const fields: string[] = [];
  for (const key of Object.keys(columns) as (keyof RiskSettings)[]) {
    if (data[key] === undefined) continue;
    values.push(data[key]);
    fields.push(`${columns[key]} = $${values.length}`);
  }
  if (!fields.length) return getUserById(userId);
  values.push(userId);
  return queryOne<User>(`UPDATE users SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${values.length} RETURNING *`, values);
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
    const isJsonb = key === 'notificationPreferences' || key === 'notificationChannels';
    values.push(isJsonb ? JSON.stringify(data[key]) : data[key]);
    fields.push(`${columns[key]} = $${values.length}${isJsonb ? '::jsonb' : ''}`);
  }
  if (!fields.length) return getUserById(userId);
  values.push(userId);
  const row = await queryOne<NotificationUser>(`UPDATE users SET ${fields.join(', ')}, updated_at = NOW()
    WHERE id = $${values.length} RETURNING ${notificationUserFields}`, values);
  return row ? notificationUser(row) : null;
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
  const rows = await query<NotificationUser>(`SELECT ${notificationUserFields} FROM users WHERE is_active = true`);
  return rows.map(notificationUser);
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

export async function upsertBrokerAccount(
  userId: string, broker: BrokerAccount['broker'], encryptedCredentials: string,
): Promise<BrokerAccount> {
  const account = await queryOne<BrokerAccount>(`
    INSERT INTO broker_accounts (user_id, broker, encrypted_credentials, is_active, last_connected_at)
    VALUES ($1, $2, $3, true, NOW())
    ON CONFLICT (user_id, broker) DO UPDATE SET encrypted_credentials = EXCLUDED.encrypted_credentials, binding_id = EXCLUDED.binding_id,
      is_active = true, last_connected_at = NOW()
    RETURNING *
  `, [userId, broker, encryptedCredentials]);
  if (!account) throw new Error('Failed to save broker account');
  return account;
}

/** Compare-and-swap token rotation; never overwrites a new login or reactivates a disconnect. */
export async function replaceBrokerCredentials(userId: string, broker: BrokerAccount['broker'], previous: string, next: string): Promise<boolean> {
  return Boolean(await queryOne(`UPDATE broker_accounts SET encrypted_credentials = $4
    WHERE user_id = $1 AND broker = $2 AND encrypted_credentials = $3 AND is_active = true RETURNING id`,
  [userId, broker, previous, next]));
}

export async function deactivateBrokerAccount(userId: string, broker: BrokerAccount['broker']): Promise<void> {
  // Remove retained secrets as well as disabling the binding.
  await query('UPDATE broker_accounts SET is_active = false, encrypted_credentials = $3 WHERE user_id = $1 AND broker = $2',
    [userId, broker, '']);
}

/** Shared market data may use a stored credential, but never an inactive user's account. */
export async function getActiveLongbridgeAccount(excludeIds: string[] = []): Promise<BrokerAccount | null> {
  return queryOne<BrokerAccount>(`SELECT ba.* FROM broker_accounts ba JOIN users u ON u.id = ba.user_id
    WHERE ba.broker = 'longbridge' AND ba.is_active = true AND u.is_active = true
      AND NOT (ba.id = ANY($1::uuid[]))
    ORDER BY ba.last_connected_at DESC NULLS LAST, ba.id LIMIT 1`, [excludeIds]);
}

// ==================== 手动持仓相关 ====================

export async function getManualPositions(userId: string): Promise<ManualPosition[]> {
  return query<ManualPosition>(`
    SELECT * FROM manual_positions WHERE user_id = $1
  `, [userId]);
}

export async function upsertManualPosition(userId: string, data: Pick<ManualPosition, 'symbol' | 'market' | 'quantity' | 'avgCost'>): Promise<ManualPosition> {
  const position = await queryOne<ManualPosition>(`INSERT INTO manual_positions (user_id, symbol, market, quantity, avg_cost)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT (user_id, symbol, market) DO UPDATE
    SET quantity = EXCLUDED.quantity, avg_cost = EXCLUDED.avg_cost, updated_at = NOW() RETURNING *`,
  [userId, data.symbol, data.market, data.quantity, data.avgCost ?? null]);
  if (!position) throw new Error('Failed to save manual position');
  return position;
}

export async function deleteManualPosition(userId: string, id: string): Promise<boolean> {
  return Boolean(await queryOne('DELETE FROM manual_positions WHERE user_id = $1 AND id = $2 RETURNING id', [userId, id]));
}

// ==================== 自选股与交易规则 ====================

export async function getWatchlist(userId: string): Promise<WatchlistItem[]> {
  return query<WatchlistItem>('SELECT * FROM user_watchlist WHERE user_id = $1 ORDER BY created_at DESC, id', [userId]);
}

export async function upsertWatchlistItem(
  userId: string,
  data: Pick<WatchlistItem, 'symbol' | 'market'> & { alias?: string | null },
): Promise<WatchlistItem> {
  const result = await queryOne<WatchlistItem>(`
    INSERT INTO user_watchlist (user_id, symbol, market, alias) VALUES ($1, $2, $3, $4)
    ON CONFLICT (user_id, symbol, market) DO UPDATE
    SET alias = CASE WHEN $5::boolean THEN EXCLUDED.alias ELSE user_watchlist.alias END
    RETURNING *
  `, [userId, data.symbol, data.market, data.alias ?? null, data.alias !== undefined]);
  if (!result) throw new Error('Failed to upsert watchlist item');
  return result;
}

export async function deleteWatchlistItem(userId: string, id: string): Promise<boolean> {
  return (await queryOne('DELETE FROM user_watchlist WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId])) !== null;
}

export type CreateTradingRule = Pick<TradingRule, 'name' | 'symbol' | 'market' | 'conditionType'> &
  Partial<Omit<TradingRule, 'id' | 'userId' | 'createdAt' | 'updatedAt'>>;
export type UpdateTradingRule = Partial<CreateTradingRule>;

export async function getTradingRules(userId: string): Promise<TradingRule[]> {
  return query<TradingRule>('SELECT * FROM trading_rules WHERE user_id = $1 ORDER BY created_at DESC, id', [userId]);
}

export async function getTradingRule(userId: string, id: string): Promise<TradingRule | null> {
  return queryOne<TradingRule>('SELECT * FROM trading_rules WHERE id = $1 AND user_id = $2', [id, userId]);
}

export async function createTradingRule(userId: string, data: CreateTradingRule): Promise<TradingRule> {
  const result = await queryOne<TradingRule>(`
    INSERT INTO trading_rules (user_id, name, symbol, market, condition_type, condition_params,
      action_type, direction, position_pct, stop_loss_pct, take_profit_pct, trailing_stop_pct,
      dry_run, enabled, last_triggered_at)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    RETURNING *
  `, [userId, data.name, data.symbol, data.market, data.conditionType, JSON.stringify(data.conditionParams ?? {}),
    data.actionType ?? 'signal_only', data.direction ?? 'buy', data.positionPct ?? 10,
    data.stopLossPct ?? null, data.takeProfitPct ?? null, data.trailingStopPct ?? null,
    data.dryRun ?? true, data.enabled ?? true, data.lastTriggeredAt ?? null]);
  if (!result) throw new Error('Failed to create trading rule');
  return result;
}

export async function updateTradingRule(userId: string, id: string, data: UpdateTradingRule): Promise<TradingRule | null> {
  const columns: Record<keyof CreateTradingRule, string> = {
    name: 'name', symbol: 'symbol', market: 'market', conditionType: 'condition_type', conditionParams: 'condition_params',
    actionType: 'action_type', direction: 'direction', positionPct: 'position_pct', stopLossPct: 'stop_loss_pct',
    takeProfitPct: 'take_profit_pct', trailingStopPct: 'trailing_stop_pct', dryRun: 'dry_run', enabled: 'enabled',
    lastTriggeredAt: 'last_triggered_at',
  };
  const values: unknown[] = [];
  const fields: string[] = [];
  for (const key of Object.keys(columns) as Array<keyof CreateTradingRule>) {
    if (data[key] === undefined) continue;
    values.push(key === 'conditionParams' ? JSON.stringify(data[key]) : data[key]);
    fields.push(`${columns[key]} = $${values.length}${key === 'conditionParams' ? '::jsonb' : ''}`);
  }
  if (!fields.length) return getTradingRule(userId, id);
  values.push(id, userId);
  return queryOne<TradingRule>(`UPDATE trading_rules SET ${fields.join(', ')}, updated_at = NOW()
    WHERE id = $${values.length - 1} AND user_id = $${values.length} RETURNING *`, values);
}

export async function deleteTradingRule(userId: string, id: string): Promise<boolean> {
  return (await queryOne('DELETE FROM trading_rules WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId])) !== null;
}

/** Atomic cooldown claim. Concurrent edits invalidate an evaluation's configuration. */
export async function claimTradingRule(rule: TradingRule): Promise<TradingRule | null> {
  return queryOne<TradingRule>(`UPDATE trading_rules SET last_triggered_at = NOW()
    WHERE id = $1 AND user_id = $2 AND enabled = true
      AND (last_triggered_at IS NULL OR last_triggered_at <= NOW() - INTERVAL '15 minutes')
      AND (name, symbol, market, condition_type, condition_params, action_type, direction,
        position_pct, stop_loss_pct, take_profit_pct, trailing_stop_pct, dry_run)
      IS NOT DISTINCT FROM ($3, $4, $5, $6, $7::jsonb, $8, $9, $10::numeric,
        $11::numeric, $12::numeric, $13::numeric, $14::boolean)
    RETURNING *`, [rule.id, rule.userId, rule.name, rule.symbol, rule.market, rule.conditionType,
    JSON.stringify(rule.conditionParams), rule.actionType, rule.direction, rule.positionPct,
    rule.stopLossPct, rule.takeProfitPct, rule.trailingStopPct, rule.dryRun]);
}

// ==================== 资讯相关 ====================

export async function getRecentNews(limit = 30): Promise<NewsItem[]> {
  return query<NewsItem>(recentEventsSql, [limit]);
}

export const getRecentNewsItems = getRecentNews;

export async function createNewsItem(data: Partial<NewsItem>): Promise<NewsItem | null> {
  const identity = newsIdentity(data);
  const trimmedUrl = data.url?.trim();
  const canonicalUrl = trimmedUrl
    ? (canonicalizeNewsUrl(trimmedUrl) || trimmedUrl)
    : undefined;
  const trimmedExternalId = data.externalId?.trim();
  const canonicalExternalId = trimmedExternalId && /^https?:\/\//i.test(trimmedExternalId)
    ? (canonicalizeNewsUrl(trimmedExternalId) || trimmedExternalId)
    : (trimmedExternalId || undefined);
  const titleVariants = buildMarketPrefixTitleVariants(data.title ?? '');
  // A repost can change the assigned market, so the lock ignores any eligible board prefix.
  const normalizedTitle = stripHeadlineDecorations(stripLeadingMarketPrefix(data.title ?? '')).toLowerCase();
  const dedupLockKey = [
    data.source ?? '',
    normalizedTitle || canonicalUrl || identity?.key || canonicalExternalId || '',
  ].join('|');
  return queryOne<NewsItem>(`
    WITH dedup_lock AS MATERIALIZED (
      -- Serialize concurrent inserts of the same source headline/URL across READ COMMITTED calls,
      -- and serialize cross-source inserts sharing a canonical URL via disjoint lock namespace 1.
      SELECT
        pg_advisory_xact_lock(hashtext($12::text)) AS locked,
        CASE WHEN $5::text IS NOT NULL THEN pg_advisory_xact_lock(1, hashtext($5::text)) END AS url_locked,
        1 AS token
    ),
    inserted AS (
    INSERT INTO news_items (
      source, external_id, title, content, url,
      market, symbols, trigger_type, published_at, event_key
    )
    SELECT $1::varchar, $2::text, $3::text, $4::text, $5::text, $6::varchar, $7::text[], $8::varchar, $9::timestamptz, $10::text
    FROM dedup_lock
    WHERE NOT EXISTS (
      SELECT 1
      FROM news_items existing
      WHERE dedup_lock.token = 1
        AND (
          ($5::text IS NOT NULL AND existing.url = $5::text)
          OR (
            existing.source = $1::varchar
            AND (
              (
                $3::text IS NOT NULL
                AND (existing.title = $3::text OR existing.title = ANY($13::text[]))
                AND existing.created_at >= NOW() - INTERVAL '24 hours'
              )
              OR (
                $10::text IS NOT NULL
                AND existing.event_key = $10::text
                AND (
                  existing.title = $3::text
                  OR EXISTS (
                    SELECT 1
                    FROM news_event_revisions r
                    WHERE r.news_item_id = existing.id
                      AND r.revision = $11::text
                  )
                )
              )
              OR (
                $9::timestamptz IS NOT NULL
                AND $3::text IS NOT NULL
                AND (existing.title = $3::text OR existing.title = ANY($13::text[]))
                AND existing.published_at >= $9::timestamptz - INTERVAL '24 hours'
                AND existing.published_at <= $9::timestamptz + INTERVAL '24 hours'
              )
            )
          )
        )
    )
    ON CONFLICT (source, external_id) DO NOTHING
    RETURNING *
    ), claimed AS (
      INSERT INTO news_event_revisions (revision, news_item_id)
      SELECT $11::text, id FROM inserted WHERE $11::text IS NOT NULL
      ON CONFLICT (revision) DO NOTHING RETURNING news_item_id
    )
    SELECT inserted.*, ($11::text IS NULL OR EXISTS (SELECT 1 FROM claimed)) AS first_revision
    FROM inserted
  `, [
    data.source,
    canonicalExternalId,
    data.title,
    data.content,
    canonicalUrl,
    data.market,
    data.symbols,
    data.triggerType,
    data.publishedAt, identity?.key ?? null, identity?.revision ?? null, dedupLockKey, titleVariants,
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

export async function createSignal(data: Partial<Signal>, client?: PoolClient): Promise<Signal> {
  const result = await queryOne<Signal>(`
    INSERT INTO signals (
      news_item_id, symbol, market, direction,
      confidence, suggested_position_pct, reasoning, expires_at,
      stop_loss_pct, take_profit_pct, trailing_stop_pct, research, evaluate_after
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb,
      CASE WHEN $12::jsonb IS NOT NULL THEN NOW() + interval '15 minutes' END)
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
    data.research ? JSON.stringify(data.research) : null,
  ], client);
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

export async function createSignalDelivery(data: Partial<SignalDelivery>, client?: PoolClient): Promise<SignalDelivery> {
  const result = await queryOne<SignalDelivery>(`
    INSERT INTO signal_deliveries (
      signal_id, user_id, order_token, risk_check_result, sent_at, status
    ) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (signal_id, user_id) DO UPDATE SET
      risk_check_result = EXCLUDED.risk_check_result,
      sent_at = COALESCE(EXCLUDED.sent_at, signal_deliveries.sent_at)
    RETURNING *
  `, [
    data.signalId,
    data.userId,
    data.orderToken,
    JSON.stringify(data.riskCheckResult ?? {}),
    data.sentAt,
    data.status || 'pending',
  ], client);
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
  if (updates.feishuMessageId !== undefined) {
    fields.push(`feishu_message_id = $${paramIndex++}`);
    values.push(updates.feishuMessageId);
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

export async function createOrder(data: Partial<Order>, client?: PoolClient): Promise<Order> {
  const result = await queryOne<Order>(`
    INSERT INTO orders (
      delivery_id, user_id, broker, symbol, market, direction,
      quantity, reference_price, pre_order_risk_check,
      order_role, parent_order_id, oco_group_id, order_type, time_in_force,
      trigger_price, limit_price, filled_quantity, deep_link,
      intent_id, protection_id, account_binding, send_state, execution_mode
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
              $10, $11, $12, $13, $14, $15, $16, $17, $18,
              COALESCE($19::uuid, gen_random_uuid()), $20, $21, 'prepared', $22)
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
    data.intentId, data.protectionId, data.accountBinding, data.executionMode,
  ], client);
  if (!result) throw new Error('Failed to create order');
  // pg returns NUMERIC columns as strings. A broker confirmation is valid only
  // for the exact lot and price persisted by this transaction.
  for (const key of ['quantity', 'limitPrice', 'referencePrice', 'triggerPrice', 'filledQuantity'] as const) {
    if (result[key] == null) continue;
    const stored = Number(result[key]);
    if (!Number.isFinite(stored) || (data[key] != null && Number(data[key]) !== stored)) {
      throw new Error(`Order ${key} exceeds storage precision`);
    }
    result[key] = stored;
  }
  return result;
}

// Order status, fills and their dependent records are updated together by
// applyOrderUpdate. A plain UPDATE by id would bypass version checks.
export async function getOrder(orderId: string): Promise<Order | null> {
  return queryOne<Order>('SELECT * FROM orders WHERE id = $1', [orderId]);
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
  status?: PositionProtectionStatus | readonly PositionProtectionStatus[],
): Promise<PositionProtection[]> {
  const filter = Array.isArray(status) ? 'AND status = ANY($2::text[])' : 'AND status = $2';
  return query<PositionProtection>(`
    SELECT * FROM position_protections WHERE user_id = $1
    ${status === undefined ? '' : filter}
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
