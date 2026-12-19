import { z } from 'zod';
import { AccountSnapshot, Position } from '../../models/position';
import { getBrokerAccount } from '../../db/queries';
import { decrypt } from '../../utils/encryption';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { BinanceMcpClient } from './mcp-client';
import { ensureBinanceOAuth, oauthCredentialsSchema } from './oauth';

const record = z.record(z.unknown());
const numeric = z.coerce.number().finite();
const number = (value: unknown): number => numeric.parse(value);
const optional = (value: unknown): number | undefined => value == null ? undefined : number(value);
function unwrap(value: unknown): unknown {
  // MCP structuredContent and text tools may wrap the REST payload.
  for (let depth = 0; depth < 4 && !Array.isArray(value); depth++) {
    const item = record.parse(value);
    if (item.code != null && ![0, '0', '000000', 200, '200'].includes(item.code as string | number)) throw new Error('Binance account tool failed');
    const next = item.data ?? item.result;
    if (next == null) return item;
    value = next;
  }
  return value;
}
function rows(value: unknown, keys: string[]): Record<string, unknown>[] {
  const raw = unwrap(value);
  if (Array.isArray(raw)) return z.array(record).parse(raw);
  const object = record.parse(raw);
  for (const key of keys) if (Array.isArray(object[key])) return z.array(record).parse(object[key]);
  throw new Error('Missing Binance balance or position rows');
}
const assetName = (item: Record<string, unknown>) => z.string().min(1).parse(item.asset ?? item.coin ?? item.currency).toUpperCase();

export interface BinancePortfolio {
  spot?: unknown;
  futures?: unknown;
  futuresPositions?: unknown;
  wallet?: unknown;
}

/** All totals use USDT. Derivatives contribute equity once; their notional is exposure only. */
export async function buildBinanceSnapshot(portfolio: BinancePortfolio,
  getPrice: (symbol: string) => Promise<number>): Promise<AccountSnapshot> {
  const prices = new Map<string, Promise<number>>();
  const price = (asset: string): Promise<number> => {
    if (asset === 'USDT') return Promise.resolve(1);
    let pending = prices.get(asset);
    if (!pending) {
      pending = getPrice(asset + 'USDT').then(value => {
        if (!Number.isFinite(value) || value <= 0) throw new Error('Missing Binance asset valuation');
        return value;
      });
      prices.set(asset, pending);
    }
    return pending;
  };
  const positions: Position[] = [];
  const cash = new Map<string, { currency: string; availableCash: number; totalCash: number }>();
  const addCash = (currency: string, available: number, total: number) => {
    const previous = cash.get(currency);
    cash.set(currency, { currency, availableCash: (previous?.availableCash ?? 0) + available,
      totalCash: (previous?.totalCash ?? 0) + total });
  };
  let totalAssets = 0, availableCash = 0;
  let futuresPnl: number | undefined;
  const addWallet = async (raw: unknown, keys: string[]) => {
    for (const item of rows(raw, keys)) {
      const quantity = item.free != null || item.locked != null
        ? number(item.free ?? 0) + number(item.locked ?? 0)
        : number(item.balance ?? item.walletBalance ?? item.quantity);
      if (quantity === 0) continue;
      const asset = assetName(item), currentPrice = await price(asset);
      const marketValue = quantity * currentPrice;
      addCash(asset, number(item.free ?? item.availableBalance ?? item.available ?? quantity), quantity);
      totalAssets += marketValue;
      if (asset === 'USDT') availableCash += number(item.free ?? item.availableBalance ?? item.available ?? quantity);
      else positions.push({ symbol: asset + 'USDT', market: 'btc', quantity, marketValue, currentPrice, currency: 'USDT', positionPct: 0 });
    }
  };
  if (portfolio.spot !== undefined) await addWallet(portfolio.spot, ['balances', 'assets']);
  if (portfolio.futures !== undefined) {
    const raw = unwrap(portfolio.futures);
    const account = Array.isArray(raw) ? undefined : record.parse(raw);
    const assets = Array.isArray(raw) ? rows(raw, [])
      : account?.assets != null || account?.balances != null ? rows(raw, ['assets', 'balances']) : [];
    for (const item of assets) {
      addCash(assetName(item), number(item.availableBalance ?? item.available ?? item.free ?? 0),
        number(item.walletBalance ?? item.balance ?? item.marginBalance));
    }
    if (account?.totalUnrealizedProfit != null) futuresPnl = number(account.totalUnrealizedProfit);
    else if (assets.some(item => item.unrealizedProfit != null || item.crossUnPnl != null)) {
      futuresPnl = (await Promise.all(assets.map(async item =>
        number(item.unrealizedProfit ?? item.crossUnPnl ?? 0) * await price(assetName(item))))).reduce((sum, value) => sum + value, 0);
    }
    // Account equity already includes P&L; do not add futures notional to NAV.
    if (account?.totalMarginBalance != null) {
      totalAssets += number(account.totalMarginBalance);
      availableCash += number(account.availableBalance);
      if (!assets.length) addCash('USDT', number(account.availableBalance), number(account.totalWalletBalance ?? account.totalMarginBalance));
    } else {
      for (const asset of assets) {
        const equity = number(asset.marginBalance ?? asset.balance ?? asset.walletBalance) +
          (asset.marginBalance == null ? number(asset.unrealizedProfit ?? asset.crossUnPnl ?? 0) : 0);
        const available = number(asset.availableBalance ?? asset.available ?? 0);
        if (equity === 0 && available === 0) continue;
        const rate = await price(assetName(asset));
        totalAssets += equity * rate; availableCash += available * rate;
      }
    }
  }
  // An all-wallet overview overlaps Spot/Futures. Use it only when those detailed
  // tools are unavailable, rather than counting the same money twice.
  if (portfolio.spot === undefined && portfolio.futures === undefined && portfolio.wallet !== undefined) {
    await addWallet(portfolio.wallet, ['balances', 'assets', 'wallets']);
  }
  const futures = portfolio.futures === undefined ? undefined : unwrap(portfolio.futures);
  const holdings = portfolio.futuresPositions !== undefined ? rows(portfolio.futuresPositions, ['positions'])
    : futures && !Array.isArray(futures) && Array.isArray(record.parse(futures).positions) ? rows(futures, ['positions']) : [];
  for (const item of holdings) {
    const quantity = number(item.positionAmt ?? item.quantity);
    if (!quantity) continue;
    const symbol = z.string().min(1).parse(item.symbol);
    // COIN-M contracts require contract size and settlement conversion; do not
    // silently apply linear USDT contract math to them.
    if (!symbol.endsWith('USDT')) throw new Error('Unsupported Binance futures valuation currency');
    const currentPrice = optional(item.markPrice ?? item.currentPrice) ?? await getPrice(symbol);
    if (currentPrice <= 0 || !Number.isFinite(currentPrice)) throw new Error('Missing Binance position valuation');
    const costPrice = optional(item.entryPrice ?? item.costPrice);
    const side = item.positionSide;
    const signedQuantity = side === 'SHORT' ? -Math.abs(quantity) : quantity;
    const rawNotional = optional(item.notional) ?? signedQuantity * currentPrice;
    const marketValue = (signedQuantity < 0 ? -1 : 1) * Math.abs(rawNotional);
    positions.push({ symbol, market: 'btc', quantity: signedQuantity, marketValue, currentPrice, costPrice, currency: 'USDT',
      unrealizedPnl: optional(item.unRealizedProfit ?? item.unrealizedProfit ?? item.unrealizedPnl) ??
        (costPrice == null ? undefined : (currentPrice - costPrice) * signedQuantity), positionPct: 0 });
  }
  for (const item of positions) item.positionPct = totalAssets > 0 ? Math.abs(item.marketValue) / totalAssets * 100 : 0;
  return { broker: 'binance', totalAssets, availableCash, positions, currency: 'USDT',
    cashByCurrency: [...cash.values()],
    unrealizedPnl: futuresPnl ?? (positions.some(item => item.unrealizedPnl != null)
      ? positions.reduce((sum, item) => sum + (item.unrealizedPnl ?? 0), 0) : undefined),
    totalPositionPct: positions.reduce((sum, item) => sum + item.positionPct, 0), fetchedAt: new Date(), source: 'live' };
}

// Deliberately allow only portfolio reads, never infer actions from descriptions.
const readTools = {
  spot: ['spot_account', 'get_spot_account', 'get_account', 'account_information', 'get_account_information', 'spot_account_information', 'get_spot_account_info'],
  futures: ['futures_account', 'get_futures_account', 'futures_account_information', 'get_futures_account_info', 'get_futures_balance', 'futures_account_balance', 'get_futures_account_balance', 'usdm_account'],
  futuresPositions: ['futures_positions', 'get_futures_positions', 'get_position_risk', 'futures_position_information', 'get_futures_position_risk', 'get_futures_position_information', 'position_risk'],
  wallet: ['wallet_balance', 'wallet_balances', 'get_wallet_balance', 'get_wallet_balances', 'get_account_balance', 'account_balance', 'get_user_asset', 'get_user_assets'],
  ticker: ['ticker_price', 'get_ticker_price', 'get_symbol_price_ticker', 'symbol_price_ticker', 'get_price', 'get_spot_price', 'get_symbol_price'],
};
const normalizedName = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/^binance[_-]/, '').replace(/[^a-z0-9]/g, '');

export async function fetchLiveBinanceSnapshot(userId: string): Promise<AccountSnapshot> {
  const account = await getBrokerAccount(userId, 'binance');
  if (!account || config.COLD_START_MODE) return { broker: 'binance', totalAssets: 0, availableCash: 0,
    cashByCurrency: [], positions: [], totalPositionPct: 0, currency: 'USDT', fetchedAt: new Date(), source: 'live' };
  const credentials = await ensureBinanceOAuth(userId, oauthCredentialsSchema.parse(JSON.parse(decrypt(account.encryptedCredentials))));
  const client = new BinanceMcpClient(credentials.mcpUrl, credentials.accessToken);
  const tools = await client.listTools();
  const find = (kind: keyof typeof readTools) => {
    const aliases = readTools[kind].map(normalizedName);
    return tools.find(tool => aliases.includes(normalizedName(tool.name)) &&
      (!tool.inputSchema?.required?.length || (kind === 'ticker' && tool.inputSchema.required.every(key => key === 'symbol'))));
  };
  const portfolio: BinancePortfolio = {};
  const kinds = ['spot', 'futures', 'futuresPositions', 'wallet'] as const;
  const settled = await Promise.allSettled(kinds.map(async kind => {
    const tool = find(kind);
    if (!tool) return;
    portfolio[kind] = await client.callTool(tool.name);
  }));
  const failures: Array<{ kind: typeof kinds[number]; reason: unknown }> = [];
  settled.forEach((result, index) => {
    if (result.status === 'rejected') {
      failures.push({ kind: kinds[index], reason: result.reason });
      logger.warn(`Binance ${kinds[index]} account tool failed; continuing with available balances`, result.reason);
    }
  });
  if (portfolio.spot === undefined && portfolio.futures === undefined && portfolio.wallet === undefined) {
    if (failures.length > 0) throw failures[0].reason;
    throw new Error('Binance account tools unavailable for this authorization');
  }
  return buildBinanceSnapshot(portfolio, async symbol => {
    const ticker = find('ticker');
    if (!ticker) throw new Error('Binance price tool unavailable for valuation');
    const raw = unwrap(await client.callTool(ticker.name, { symbol }));
    const item = Array.isArray(raw) ? raw.find(entry => record.parse(entry).symbol === symbol) : raw;
    return number(record.parse(item).price);
  });
}

// Reads are kept live so a disconnect or token rotation cannot reuse stale credentials.
export const getBinanceSnapshot = fetchLiveBinanceSnapshot;
