export const FETCH_CONFIGS = {
  us: {
    interval: '*/5 * * * *',        // 每5分钟
    tradingHours: { start: '22:30', end: '05:00', timezone: 'Asia/Shanghai' },
    premarketHours: { start: '04:00', end: '22:30' },
  },
  hk: {
    interval: '*/5 * * * *',
    tradingHours: { start: '09:30', end: '16:00', timezone: 'Asia/Shanghai' },
  },
  a: {
    interval: '*/5 * * * *',
    tradingHours: { start: '09:30', end: '15:00', timezone: 'Asia/Shanghai' },
  },
  btc: {
    interval: '0 */4 * * *',         // 每4小时
    tradingHours: null,              // 全天
    maxSignalsPerDay: 6,
  },
  macro: {
    interval: '*/5 * * * *',         // 每5分钟
    tradingHours: null,              // 全球宏观 24h
  },
};

export const GLOBAL_MEDIA_CONFIG = {
  cacheTtlMs: 4 * 60 * 1000,         // 单源缓存 4 分钟（3-5 分钟区间）
  errorBackoffMs: 3 * 60 * 1000,     // 普通异常退避 3 分钟
  rateLimitBackoffMs: 5 * 60 * 1000, // 429/403 限流退避 5 分钟
  fetchTimeoutMs: 10_000,            // 单源请求超时 10 秒
  maxItemsPerMarket: 60,
} as const;


