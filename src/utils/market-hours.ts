import { DateTime } from 'luxon';
import { Market, TradingMarket } from '../types/market';

export type MarketSession = 'pre_market' | 'regular' | 'post_market' | 'closed';

const EXCHANGE_TIMEZONES = {
  us: 'America/New_York',
  hk: 'Asia/Hong_Kong',
  a: 'Asia/Shanghai',
} as const;

// Clock-based sessions only; exchange holidays and special trading days need a calendar.
export function getMarketSession(market: Market, at: DateTime = DateTime.now()): MarketSession {
  if (market === 'btc' || market === 'macro') return 'regular';
  const local = at.setZone(EXCHANGE_TIMEZONES[market]);
  if (!local.isValid || local.weekday > 5) return 'closed';
  const minute = local.hour * 60 + local.minute;
  if (market === 'us') {
    if (minute >= 240 && minute < 570) return 'pre_market';
    if (minute >= 570 && minute < 960) return 'regular';
    if (minute >= 960 && minute < 1200) return 'post_market';
    return 'closed';
  }
  if (minute >= 540 && minute < 570) return 'pre_market';
  const morningClose = market === 'a' ? 690 : 720;
  const close = market === 'a' ? 900 : 960;
  if ((minute >= 570 && minute < morningClose) || (minute >= 780 && minute < close)) {
    return 'regular';
  }
  // A-share and HK exchanges have no general extended-hours session.
  return 'closed';
}

export function isMarketOpen(market: TradingMarket): boolean {
  return getMarketSession(market) === 'regular';
}

export function getPreMarketWarning(market: string): string | null {
  if (market !== 'a' && market !== 'hk' && market !== 'us') return null;
  const now = DateTime.now().setZone(EXCHANGE_TIMEZONES[market]);
  const minute = now.hour * 60 + now.minute;
  if (now.weekday > 5 || minute < 540 || minute >= 570) return null;
  const labels = { a: 'A股', hk: '港股', us: '美股' };
  return `距${labels[market]}开盘不足30分钟，请注意评估最新行情`;
}

export function getMarketClosedText(market: string): string {
  const texts: Record<string, string> = {
    a: 'A股已休市',
    hk: '港股已休市',
    us: '美股已休市',
    btc: 'BTC市场'
  };
  return texts[market] ?? '市场已休市';
}

