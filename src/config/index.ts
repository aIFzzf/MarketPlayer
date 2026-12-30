import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

const configSchema = z.object({
  // 数据库
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  // Discord（可选：纯飞书模式下无需配置 Discord 也能启动）
  DISCORD_BOT_TOKEN: z.string().default(''),
  DISCORD_CLIENT_ID: z.string().default(''),
  DISCORD_ADMIN_CHANNEL_ID: z.string().optional(),

  // Telegram
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  BARK_SERVER_URL: z.string().url().default('https://api.day.app'),
  BARK_DEVICE_KEY: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().min(1).optional(),
  ),
  NTFY_SERVER_URL: z.string().url().default('https://ntfy.sh'),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),

  // 飞书 Feishu/Lark（自建应用 + WS 长连接远程控制面）
  FEISHU_APP_ID: z.string().optional(),
  FEISHU_APP_SECRET: z.string().optional(),
  FEISHU_ENCRYPT_KEY: z.string().optional(),
  FEISHU_VERIFICATION_TOKEN: z.string().optional(),
  FEISHU_WEBHOOK: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().url().optional(),
  ),
  FEISHU_ADMIN_OPEN_IDS: z.string()
    .default('')
    .transform(s => s.split(',').map(v => v.trim()).filter(Boolean)),
  FEISHU_DEFAULT_CHAT_ID: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().min(1).optional(),
  ),
  FEISHU_CONTROL_WS_ENABLED: z.preprocess(
    v => v === 'true' ? true : v === 'false' ? false : v,
    z.boolean()
  ).default(false),
  FEISHU_CARD_SIGNING_SECRET: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().min(16).optional(),
  ),

  // 外部 Dead-Man's-Switch 心跳监控（如 Healthchecks.io / Cloudflare Worker）
  HEARTBEAT_PING_URL: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().url().optional(),
  ),
  HEARTBEAT_INTERVAL_SEC: z.coerce.number().int().min(15).max(3600).default(60),

  // 统一控制面与需求循环调度
  ENABLE_TASK_RUNNER: z.preprocess(
    v => v === 'true' ? true : v === 'false' ? false : v,
    z.boolean()
  ).default(true),
  GOV_DAILY_DIGEST_CRON: z.string().default('30 8 * * *'),
  GOV_WEEKLY_REVIEW_CRON: z.string().default('30 20 * * 0'),
  GITHUB_ISSUE_SYNC_ENABLED: z.preprocess(
    v => v === 'true' ? true : v === 'false' ? false : v,
    z.boolean()
  ).default(false),
  GITHUB_ISSUE_LABEL: z.string().trim().min(1).default('mp-req'),
  GITHUB_ISSUE_SYNC_CRON: z.string().default('*/10 * * * *'),
  DUAL_LOOP_AUTO_DISPATCH: z.preprocess(
    v => v === 'true' ? true : v === 'false' ? false : v,
    z.boolean()
  ).default(true),
  GOV_EMERGENCY_OVERRIDE_SECRET: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().min(8).optional(),
  ),

  // Email / Resend or SMTP
  RESEND_API_KEY: z.string().trim().optional(),
  EMAIL_SMTP_HOST: z.string().optional(),
  EMAIL_SMTP_PORT: z.coerce.number().default(465),
  EMAIL_SMTP_SECURE: z.preprocess(v => v === 'true', z.boolean()).default(true),
  EMAIL_SMTP_USER: z.string().optional(),
  EMAIL_SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().optional(),

  // AI 配置（可插拔）
  AI_PROVIDER: z.enum(['anthropic', 'openai', 'azure', 'custom', 'zhipu']).default('anthropic'),
  AI_API_KEY: z.string().default(''), // Technical analysis can run without an AI provider.
  AI_API_BASE_URL: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().url().optional()
  ), // 自定义 API 地址
  AI_MODEL: z.string().default('claude-sonnet-4-5'),
  ENABLE_AI_SIGNAL: z.preprocess(v => v === 'true' ? true : v === 'false' ? false : v, z.boolean()).default(false),
  AI_DAILY_CALL_LIMIT: z.coerce.number().default(500),
  AI_HOURLY_COST_ALERT_USD: z.coerce.number().default(5.0),
  AI_HOURLY_COST_BRAKE_USD: z.coerce.number().default(10.0),

  // 兼容旧配置（可选）
  ANTHROPIC_API_KEY: z.string().optional(),

  // 长桥 LongBridge
  LONGPORT_APP_KEY: z.string().optional(),
  LONGPORT_APP_SECRET: z.string().optional(),
  LONGPORT_ACCESS_TOKEN: z.string().optional(),
  LONGBRIDGE_MCP_GLOBAL_URL: z.string().url().optional(),
  LONGBRIDGE_MCP_CN_URL: z.string().url().optional(),
  LONGBRIDGE_OAUTH_CALLBACK_URL: z.string().url().optional(),
  LONGBRIDGE_ORDER_MODE: z.enum(['A', 'B', 'C']).default('B'),
  LONGBRIDGE_PRICE_SLIPPAGE_PCT: z.coerce.number().default(0.01),

  // Binance Agent-Native MCP (OAuth public client)
  BINANCE_MCP_URL: z.string().url().optional().default('https://agent.binance.com/mcp/agentic'),
  BINANCE_MCP_CLIENT_ID: z.string().min(1).optional(),
  BINANCE_OAUTH_CALLBACK_URL: z.string().url().optional(),

  // 富途
  FUTU_MCP_URL: z.string().url().default('https://mcp.futunn.com/mcp'),
  FUTU_OAUTH_CALLBACK_URL: z.string().url().optional(),
  FUTU_API_HOST: z.string().default('127.0.0.1'),
  FUTU_API_PORT: z.coerce.number().default(11111),
  FUTU_ORDER_MODE: z.enum(['A', 'B', 'C']).default('B'),
  FUTU_TRD_ENV: z.enum(['SIMULATE', 'REAL']).default('SIMULATE'),
  FUTU_TRADE_ACC_ID: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.coerce.number().optional()
  ),
  FUTU_TRADE_ACC_INDEX: z.coerce.number().default(0),
  FUTU_TRADE_PASSWORD: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().optional()
  ),
  FUTU_TRADE_PASSWORD_MD5: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().length(32).optional()
  ),
  FUTU_AUTO_UNLOCK: z.coerce.boolean().default(true),
  FUTU_FALLBACK_TO_PLAN_B: z.coerce.boolean().default(true),
  FUTU_ORDER_PRICE_SLIPPAGE_PCT: z.coerce.number().default(0.01),

  // 加密
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY must be 64 hex chars'), // 32 bytes hex
  ENCRYPTION_IV: z.string().regex(/^[0-9a-fA-F]{32}$/, 'ENCRYPTION_IV must be 32 hex chars'),   // 16 bytes hex (legacy CBC decrypt)

  // JWT & 认证加固
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.string().default('7d'),
  AUTH_PASSCODE: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().min(1).optional(),
  ),
  ADMIN_TOKEN_SECRET: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().min(1).optional(),
  ),

  // MCP 工具服务器安全配置
  MCP_HOST: z.string().trim().min(1).default('127.0.0.1'),
  MCP_AUTH_TOKEN: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().min(1).optional(),
  ),

  // 资讯数据源
  NEWS_POLL_CRON: z.string().default('*/1 * * * *'),
  DAILY_EQUITY_CRON: z.string().trim().optional(),
  DAILY_REVIEW_CRON: z.string().default('0 8 * * *'),
  PRE_MARKET_HK_CRON: z.string().default('0 9 * * 1-5'),
  PRE_MARKET_US_CRON: z.string().default('0 9 * * 1-5'),
  QUANT_TRAIN_CRON: z.string().default('30 16 * * 1-5'),
  DISABLE_QUANT_TRAINER: z.preprocess(
    v => v === 'true' ? true : v === 'false' ? false : v,
    z.boolean()
  ).default(false),
  NEWS_MAX_AGE_HOURS: z.coerce.number().finite().positive().default(48),
  NEWS_FILTER_COMMENTARY: z.preprocess(v => v === 'true' ? true : v === 'false' ? false : v, z.boolean()).default(true),
  MACRO_POLL_CRON: z.string().default('*/5 * * * *'),
  VIP_SOCIAL_CRON: z.string().default('*/3 * * * *'),
  YAHOO_FINANCE_API_KEY: z.string().optional(),
  ALPHA_VANTAGE_API_KEY: z.string().optional(),
  EASTMONEY_API_KEY: z.string().optional(),
  COINGECKO_API_KEY: z.string().optional(),
  FINNHUB_API_KEY: z.string().optional(),
  FRED_API_KEY: z.string().optional(),

  // 外部 MCP 资讯源（设置后自动注册为 priority=50 的 MCP adapter）
  MCP_NEWS_SERVER: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().url().optional(),
  ),
  MCP_NEWS_TOOL: z.string().default('fetch_news'),

  // 监控标的（逗号分隔，支持通过环境变量覆盖）
  NEWS_SYMBOLS_US: z.string()
    .default('AAPL,GOOGL,MSFT,TSLA,NVDA,AMZN,META,NFLX,SPY,QQQ')
    .transform(s => s.split(',').map(t => t.trim()).filter(Boolean)),
  NEWS_SYMBOLS_HK: z.string()
    .default('0700.HK,9988.HK,3690.HK,1299.HK,2318.HK,0941.HK,0388.HK,1810.HK')
    .transform(s => s.split(',').map(t => t.trim()).filter(Boolean)),

  // 默认券商
  PREFERRED_BROKER: z.enum(['futu', 'longbridge']).default('longbridge'),

  // 系统
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  API_HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  ADMIN_DISCORD_USER_ID: z.string().optional(),
  ADMIN_EMAIL: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.string().trim().email().transform(email => email.toLowerCase()).optional(),
  ),
  COLD_START_MODE: z.preprocess(
    v => v === 'true' ? true : v === 'false' ? false : v,
    z.boolean()
  ).default(false),
  SENTRY_DSN: z.string().optional(),
});

const parsed = configSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', parsed.error.format());
  process.exit(1);
}

export const config = parsed.data;
export type Config = z.infer<typeof configSchema>;
