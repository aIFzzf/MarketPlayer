import { LongbridgeMcpContext } from '../src/services/longbridge/mcp-client';

describe('LongbridgeMcpContext envelope parsing', () => {
  const createCtx = (mockCallTool: jest.Mock) => {
    const ctx = new LongbridgeMcpContext('https://openapi.longbridge.com/mcp', 'test-token', 'user-1');
    (ctx as unknown as { client: { callTool: jest.Mock } }).client = { callTool: mockCallTool };
    return ctx;
  };

  it('parses { _outcome, items } envelope from account_balance', async () => {
    const mockCallTool = jest.fn().mockResolvedValue({
      _outcome: 'ok',
      items: [
        {
          currency: 'USD',
          net_assets: '125000.50',
          total_cash: '30000.25',
          max_finance_amount: '50000',
          cash_infos: [
            { currency: 'USD', available_cash: '25000.00', total_cash: '30000.25' },
          ],
        },
      ],
    });
    const ctx = createCtx(mockCallTool);
    const balances = await ctx.accountBalance();
    expect(balances).toHaveLength(1);
    expect(balances[0]).toEqual({
      currency: 'USD',
      netAssets: 125000.5,
      totalCash: 30000.25,
      maxFinanceAmount: 50000,
      cashInfos: [{ currency: 'USD', availableCash: 25000, totalCash: 30000.25 }],
    });
  });

  it('parses direct array and single object from account_balance', async () => {
    const singleCtx = createCtx(jest.fn().mockResolvedValue({
      currency: 'HKD',
      net_assets: '80000',
      cash_infos: [],
    }));
    const single = await singleCtx.accountBalance();
    expect(single).toHaveLength(1);
    expect(single[0].currency).toBe('HKD');
    expect(single[0].netAssets).toBe(80000);
  });

  it('parses { _outcome, list } and { _outcome, items } from stock_positions, quote, and today_orders', async () => {
    const mockCallTool = jest.fn(async (tool: string) => {
      if (tool === 'stock_positions') {
        return {
          _outcome: 'ok',
          list: [{ symbol: 'AAPL.US', quantity: '10', cost_price: '200', current_price: '328.48', currency: 'USD' }],
        };
      }
      if (tool === 'quote') {
        return {
          _outcome: 'ok',
          items: [{ symbol: 'AAPL.US', last_done: '328.48', open: '326', high: '329', low: '324.9', volume: '15000000' }],
        };
      }
      if (tool === 'today_orders') {
        return { _outcome: 'ok', items: [{ order_id: 'ord-1', status: 'Filled' }] };
      }
      return [];
    });
    const ctx = createCtx(mockCallTool);
    const positions = await ctx.stockPositions();
    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({ symbol: 'AAPL.US', quantity: 10, currentPrice: 328.48 });

    const quotes = await ctx.quotes(['AAPL.US']);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toMatchObject({ symbol: 'AAPL.US', price: 328.48 });

    const orders = await ctx.todayOrders();
    expect(orders).toHaveLength(1);
  });
});
