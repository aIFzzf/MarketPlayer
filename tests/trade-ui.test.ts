import { once } from 'events';
import { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import vm from 'vm';
import { httpServer } from '../src/api/server';

// Exercise the production static mounts without external brokers, databases or queues.
jest.mock('../src/config', () => ({ config: {} }));
jest.mock('../src/api/routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('../src/api/ws', () => ({ attachWebSocketHub: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

const root = path.join(__dirname, '..');
const scripts = readdirSync(path.join(root, 'public/js')).filter(file => file.endsWith('.js'));
let base: string;

beforeAll(async () => {
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>(resolve => httpServer.close(() => resolve()));
});

it('serves the trading workbench with v4 charts and reachable local assets', async () => {
  const response = await fetch(`${base}/dashboard/trade.html`);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/text\/html/);
  const html = await response.text();
  expect(html).toContain('https://unpkg.com/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js');
  for (const id of ['auth-form', 'benchmark-strip', 'benchmarks-status', 'ticket-readonly', 'signal-feed', 'news-feed', 'price-chart', 'macd-chart', 'chip-overlay', 'order-form', 'active-orders', 'active-protections', 'order-tabs', 'discord-user-id']) {
    expect(html).toContain(`id="${id}"`);
  }
  expect(html).toContain('🌍 全球大盘 &amp; 大宗商品');
  expect(html.indexOf('id="benchmark-strip"')).toBeGreaterThan(html.indexOf('</header>'));
  expect(html.indexOf('id="benchmark-strip"')).toBeLessThan(html.indexOf('id="auth-form"'));
  expect(html).toContain('<option value="index">大盘指数</option>');
  expect(html).toContain('<option value="commodity">大宗商品</option>');
  expect([...html.matchAll(/data-timeframe="([^"]+)"/g)].map(match => match[1])).toEqual(['1d', '1w', '1m']);
  for (const asset of [...html.matchAll(/(?:src|href)="(\/(?:js|dashboard)\/[^".]+\.(?:js|css))"/g)].map(match => match[1])) {
    const assetResponse = await fetch(base + asset);
    expect(assetResponse.status).toBe(200);
    expect(assetResponse.headers.get('content-type')).toMatch(asset.endsWith('.js') ? /javascript/ : /text\/css/);
    expect((await assetResponse.text()).length).toBeGreaterThan(100);
  }
});

it.each(scripts)('serves %s and passes node --check', async script => {
  const response = await fetch(`${base}/js/${script}`);
  expect(response.status).toBe(200);
  const source = await response.text();
  expect(source).toBe(readFileSync(path.join(root, 'public/js', script), 'utf8'));
  expect(() => execFileSync(process.execPath, ['--check', path.join(root, 'public/js', script)], { stdio: 'pipe' })).not.toThrow();
});

it('adds trading navigation while retaining every existing admin panel', async () => {
  const response = await fetch(`${base}/dashboard/dashboard.html`);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('href="/dashboard/trade.html"');
  for (const panel of ['overview', 'news', 'signals', 'orders', 'system', 'deliveries', 'users', 'macro', 'protections']) {
    expect(html).toContain(`id="tabnav-${panel}"`);
    expect(html).toContain(`id="tab-${panel}"`);
  }
});

it('maps MACD, volume, activity and live levels using the v4 chart API', () => {
  const series = () => ({ applyOptions: jest.fn(), setData: jest.fn(), setMarkers: jest.fn(), createPriceLine: jest.fn(() => ({ applyOptions: jest.fn() })), removePriceLine: jest.fn(), priceScale: () => ({ applyOptions: jest.fn() }), priceToCoordinate: (price: number) => 400 - price, coordinateToPrice: () => 123 });
  const candles = series();
  const volume = series();
  const dif = series();
  const dea = series();
  const histogram = series();
  const timeScale = () => ({ subscribeVisibleLogicalRangeChange: jest.fn(), setVisibleLogicalRange: jest.fn(), fitContent: jest.fn() });
  const priceTime = timeScale();
  const macdTime = timeScale();
  const priceChart = { addCandlestickSeries: () => candles, addHistogramSeries: () => volume, timeScale: () => priceTime, subscribeClick: jest.fn(), resize: jest.fn(), remove: jest.fn(), priceScale: () => ({ width: () => 72 }) };
  const macdChart = { addLineSeries: jest.fn().mockReturnValueOnce(dif).mockReturnValueOnce(dea), addHistogramSeries: () => histogram, timeScale: () => macdTime, resize: jest.fn(), remove: jest.fn() };
  const ctx = { scale: jest.fn(), fillRect: jest.fn(), fillStyle: '' };
  const host = { clientWidth: 700, clientHeight: 420 };
  const canvas = { style: {}, getContext: () => ctx };
  const windowObject: Record<string, unknown> = { devicePixelRatio: 1 };
  const library = { createChart: jest.fn().mockReturnValueOnce(priceChart).mockReturnValueOnce(macdChart), CrosshairMode: { Normal: 0 } };
  windowObject.LightweightCharts = library;
  const context = vm.createContext({ window: windowObject, document: { getElementById: (id: string) => id === 'chip-overlay' ? canvas : host }, LightweightCharts: library, ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: jest.fn(), cancelAnimationFrame: jest.fn() });
  vm.runInContext(readFileSync(path.join(root, 'public/js/trade-chart.js'), 'utf8'), context);
  const TradeChart = windowObject.TradeChart as new (onPrice: (price: number) => void) => {
    setData(data: unknown): void; setQuote(quote: unknown): void; setLevels(levels: unknown, protections: unknown[]): void; setActivity(orders: unknown[], signals: unknown[]): void; drawChips(): void; clear(): void;
  };
  const onPrice = jest.fn();
  const chart = new TradeChart(onPrice);
  chart.setData({ candlesticks: [{ timestamp: 1704067200, open: 100, high: 110, low: 95, close: 105, volume: 500 }], macd: { series: [{ timestamp: 1704067200, dif: 2, dea: 1, histogram: 2 }] }, chipDistribution: { bins: [{ price: 100, weight: .6 }, { price: 110, weight: .4 }] } });
  expect(candles.setData).toHaveBeenLastCalledWith([{ time: 1704067200, open: 100, high: 110, low: 95, close: 105 }]);
  expect(volume.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 500, color: '#4bd9ac55' }]);
  expect(dif.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 2 }]);
  expect(dea.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 1 }]);
  expect(histogram.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 2, color: '#4bd9ac99' }]);
  chart.setQuote({ price: 105 });
  chart.setLevels({ entryPrice: 105, stopLossPrice: 99, takeProfitPrice: 117 }, [{ entryPrice: 100, stopLossPrice: 95, takeProfitPrice: 120 }]);
  expect(candles.createPriceLine).toHaveBeenCalledWith(expect.objectContaining({ title: 'SL', price: 99 }));
  expect(candles.createPriceLine).toHaveBeenCalledWith(expect.objectContaining({ title: '保护 TP', price: 120 }));
  const scale = candles.applyOptions.mock.calls.at(-1)?.[0].autoscaleInfoProvider as (original: () => unknown) => unknown;
  expect(scale(() => ({ priceRange: { minValue: 100, maxValue: 110 } }))).toEqual({ priceRange: { minValue: 95, maxValue: 120 } });
  chart.setActivity([{ createdAt: '2024-01-03', direction: 'buy', status: 'filled' }, { createdAt: '2024-01-04', direction: 'sell', status: 'submitted' }], []);
  expect(candles.setMarkers).toHaveBeenLastCalledWith([expect.objectContaining({ time: 1704067200, text: '买入' }), expect.objectContaining({ time: 1704067200, text: '卖出' })]);
  chart.drawChips();
  expect(ctx.fillRect).toHaveBeenCalledTimes(2);
  expect(priceTime.subscribeVisibleLogicalRangeChange).toHaveBeenCalled();
  expect(macdTime.subscribeVisibleLogicalRangeChange).toHaveBeenCalled();
  const click = priceChart.subscribeClick.mock.calls[0][0] as (param: unknown) => void;
  click({ point: { y: 10 } });
  expect(onPrice).toHaveBeenCalledWith(123);
  chart.clear();
  expect(candles.setData).toHaveBeenLastCalledWith([]);
  expect(candles.setMarkers).toHaveBeenLastCalledWith([]);
});


it('shares auth and removes legacy pages, credentials and root clutter', async () => {
  for (const page of ['dashboard', 'trade']) {
    const html = await (await fetch(`${base}/dashboard/${page}.html`)).text();
    expect(html).toContain('src="/js/auth.js"');
    expect(html).toContain('name="discordUserId"');
    expect(html).not.toMatch(/devToken|eyJhbGci|console\.log|jwt-token|admin-token-input/);
  }
  for (const panel of ['news', 'orders', 'signals', 'system']) {
    expect(existsSync(path.join(root, `public/panel-${panel}.html`))).toBe(false);
    expect((await fetch(`${base}/dashboard/panel-${panel}.html`)).status).toBe(404);
  }
  for (const file of ['MarketPlayer', 'demo.js', 'error.log']) expect(existsSync(path.join(root, file))).toBe(false);
  const html = readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');
  expect(html).not.toMatch(/\.[a-z]+_[a-z]+/);
  for (const field of ['createdAt', 'aiProcessed', 'publishedAt', 'aiSummary', 'aiImpactAnalysis', 'suggestedPositionPct', 'referencePrice', 'executedPrice', 'retryCount', 'failureMessage', 'discordUsername', 'isActive', 'riskPreference', 'totalCostUsd', 'callCount', 'callType', 'orderRole', 'filledQuantity', 'deepLink', 'stopLossPct', 'takeProfitPct', 'trailingStopPct']) expect(html).toContain('.' + field);
  for (const status of ['pending', 'sent', 'confirmed', 'ignored', 'expired', 'order_placed', 'order_failed', 'completed']) expect(html).toContain(`id="dlv-filter-${status}"`);
  for (const [, source] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new vm.Script(source)).not.toThrow();
});

// A small DOM stand-in exercises rendering and interaction without browser/network dependencies.
class UIElement {
  children: UIElement[] = [];
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  handlers: Record<string, (event: any) => unknown> = {};
  value = '';
  innerHTML = '';
  className = '';
  style: Record<string, string> = {};
  disabled = false;
  checked = false;
  hidden = false;
  href = '';
  placeholder = '';
  open = false;
  private text = '';
  classList = { add: jest.fn(), remove: jest.fn() };
  constructor(public tagName = 'div') {}
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(' '); }
  append(...elements: UIElement[]) { this.children.push(...elements); }
  replaceChildren(...elements: UIElement[]) { this.text = ''; this.children = elements; }
  addEventListener(type: string, handler: (event: any) => unknown) { this.handlers[type] = handler; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  closest() { return this; }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.fire('close'); }
  querySelector(selector: string): UIElement | undefined { return this.children.find(child => child.attributes.selector === selector); }
  fire(type: string, target: UIElement = this) { return this.handlers[type]?.({ target, preventDefault() {} }); }
}
function uiHarness(search = '', initial: Record<string, string> = {}) {
  const elements = new Map<string, UIElement>();
  // Seed IDs from the real HTML so missing/renamed controls fail in the harness too.
  for (const page of ['dashboard', 'trade']) {
    const html = readFileSync(path.join(root, `public/${page}.html`), 'utf8');
    for (const [, id] of html.matchAll(/id="([^"]+)"/g)) elements.set(id, new UIElement());
  }
  const get = (id: string) => { const el = elements.get(id); if (!el) throw new Error('Unknown element: ' + id); return el; };
  const form = get('auth-form');
  for (const selector of ['[data-auth-status]', '[type="submit"]', '[name="discordUserId"]', '[data-auth-logout]']) {
    const el = new UIElement(); el.attributes.selector = selector; form.append(el);
  }
  get('direction').value = 'buy'; get('size-mode').value = 'positionPct'; get('order-size').value = '5';
  const storage = new Map(Object.entries(initial));
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
  const events: Record<string, (event: any) => unknown> = {};
  const sockets: any[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage?: (event: unknown) => void;
    onclose?: (event: unknown) => void;
    send = jest.fn(); close = jest.fn();
    constructor(public url: URL, public protocols: string[]) { sockets.push(this); }
  }
  const fetchMock = jest.fn(async (_url: string, _options?: any): Promise<any> => ({ ok: true, status: 200, json: async () => ({}) }));
  const chart = { clear: jest.fn(), setActivity: jest.fn(), setLevels: jest.fn(), setData: jest.fn(), setQuote: jest.fn(), destroy: jest.fn(), priceChart: { timeScale: () => ({ getVisibleLogicalRange: () => null }) } };
  const context = vm.createContext({
    document: { getElementById: get, createElement: (tag: string) => new UIElement(tag), querySelectorAll: () => [], addEventListener: jest.fn(), hidden: false },
    location: { search, href: 'http://localhost/dashboard/trade.html' + search, protocol: 'http:', reload: jest.fn() },
    localStorage, sessionStorage: { getItem: () => null, removeItem: jest.fn() },
    addEventListener: (type: string, handler: (event: any) => unknown) => { events[type] = handler; },
    setTimeout: jest.fn(), clearTimeout: jest.fn(), setInterval: jest.fn(), clearInterval: jest.fn(),
    fetch: fetchMock, Headers, URL, URLSearchParams, AbortController, WebSocket: Socket,
    TradeChart: class { constructor() { return chart; } }, console,
  });
  context.window = context;
  const run = (script: string) => vm.runInContext(readFileSync(path.join(root, 'public/js', script), 'utf8'), context);
  run('auth.js'); run('utils.js');
  return { get, context, run, storage, events, sockets, fetchMock, chart };
}
const settleUI = () => new Promise(resolve => setImmediate(resolve));

const benchmarkSnapshots = () => [
  { id: 'SPX', name: 'S&P 500', symbol: '^GSPC', market: 'index', quote: { market: 'index', symbol: '^GSPC', price: 6100, prevClose: 6000 }, changePct: 100 / 60 },
  { id: 'GOLD', name: 'Gold', symbol: 'GC=F', market: 'commodity', quote: { market: 'commodity', symbol: 'GC=F', price: 2600, prevClose: 2650 }, changePct: -100 / 53 },
  { id: 'BTC', name: 'Bitcoin', symbol: 'BTC-USD', market: 'btc', quote: { market: 'btc', symbol: 'BTC-USD', price: 90000 }, changePct: 0 },
  { id: 'WTI', name: '<img src=x onerror=alert(1)>', symbol: 'CL=F', market: 'commodity', quote: null, changePct: null },
];
function benchmarkHarness(search = '', initial: Record<string, string> = { mp_auth_token: 'benchmark-user' }) {
  const h = uiHarness(search, initial);
  h.fetchMock.mockImplementation(async (url: string) => {
    let data: unknown;
    if (url === '/api/market/benchmarks') data = benchmarkSnapshots();
    else if (url === '/api/trade/overview') data = { accountSnapshot: {}, signals: [], deliveries: [], orders: [], protections: [], recentNews: [] };
    else {
      const params = new URL(url, 'http://localhost').searchParams;
      data = {
        candlesticks: [{ timestamp: 1704067200, open: 100, high: 110, low: 95, close: 105, volume: 500 }],
        quote: { market: params.get('market'), symbol: params.get('symbol'), price: 105 },
        macd: { series: [{ timestamp: 1704067200, dif: 2, dea: 1, histogram: 2 }] },
        chipDistribution: { bins: [{ price: 100, weight: 1 }], avgCost: 100, profitRatio: .7, concentration70: .2, concentration90: .3, supportLevel: 95, resistanceLevel: 110 },
      };
    }
    return { ok: true, status: 200, json: async () => data };
  });
  return h;
}

it('loads authenticated benchmark cards on sign-in and overview refresh, rendering signed badges and missing quotes safely', async () => {
  const h = benchmarkHarness('', {});
  h.run('trade-app.js'); await settleUI();
  expect(h.fetchMock).not.toHaveBeenCalled();
  h.context.MarketAuth.setToken('signed-in'); await settleUI();
  const calls = () => h.fetchMock.mock.calls.filter(([url]) => url === '/api/market/benchmarks');
  expect(calls()).toHaveLength(1);
  expect(calls()[0][1].headers.get('Authorization')).toBe('Bearer signed-in');
  const cards = h.get('benchmark-strip').children;
  expect(cards).toHaveLength(4);
  expect(cards[0].textContent).toContain('S&P 500 ^GSPC 6,100 +1.67%');
  expect(cards[0].children[3].className).toContain('positive');
  expect(cards[1].textContent).toContain('Gold GC=F 2,600 -1.89%');
  expect(cards[1].children[3].className).toContain('negative');
  expect(cards[2].textContent).toContain('+0%');
  expect(cards[3].children[0].textContent).toBe('<img src=x onerror=alert(1)>');
  expect(cards[3].children[0].children).toHaveLength(0);
  expect(cards[3].children.slice(2).map(el => el.textContent)).toEqual(['—', '—']);
  h.get('refresh').fire('click'); await settleUI();
  expect(calls()).toHaveLength(2);
  h.context.MarketAuth.clear();
  expect(h.get('benchmark-strip').children).toHaveLength(0);
  expect(h.get('benchmarks-status').textContent).toContain('登录后加载');
});

it.each([['index', '^GSPC', 0], ['commodity', 'GC=F', 1], ['btc', 'BTC-USD', 2]] as const)(
  'loads %s benchmark charts with MACD and chip distribution across daily, weekly and monthly timeframes', async (market, symbol, cardIndex) => {
    const h = benchmarkHarness(); h.run('trade-app.js'); await settleUI();
    h.get('entry-price').value = '123';
    h.get('benchmark-strip').children[cardIndex].fire('click'); await settleUI();
    expect(h.get('market').value).toBe(market);
    expect(h.get('symbol').value).toBe(symbol);
    expect(h.get('entry-price').value).toBe('');
    expect(h.get('benchmark-strip').children[cardIndex].attributes['aria-pressed']).toBe('true');
    for (const timeframe of ['1d', '1w', '1m']) {
      if (timeframe !== '1d') {
        const control = new UIElement('button'); control.dataset.timeframe = timeframe;
        h.get('timeframes').fire('click', control); await settleUI();
      }
      const url = '/api/market/candlesticks?' + new URLSearchParams({ symbol, market, timeframe });
      expect(h.fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'GET' }));
      expect(h.chart.setData).toHaveBeenLastCalledWith(expect.objectContaining({
        candlesticks: [expect.objectContaining({ close: 105 })],
        macd: { series: [expect.objectContaining({ dif: 2, dea: 1 })] },
        chipDistribution: expect.objectContaining({ bins: [{ price: 100, weight: 1 }] }),
      }));
      expect(h.get('chip-metrics').textContent).toContain('平均成本100');
      expect(h.get('chip-metrics').textContent).toContain('获利比例70%');
    }
    expect(h.get('ticket-readonly').hidden).toBe(market === 'btc');
    expect(h.get('ticket-fields').disabled).toBe(market !== 'btc');
    expect(h.get('place-order').disabled).toBe(market !== 'btc');
    // The socket API accepts trading markets only; HTTP keeps benchmark charts active.
    const subscriptions = h.sockets[0].send.mock.calls.map(([raw]: [string]) => JSON.parse(raw));
    expect(subscriptions.filter((item: { market: string }) => ['index', 'commodity'].includes(item.market))).toEqual([]);
  },
);

it.each([['index', '^GSPC'], ['commodity', 'GC=F']])('guards %s deep links and programmatic order submission, then restores trading', async (market, symbol) => {
  const h = benchmarkHarness('?' + new URLSearchParams({ market, symbol }));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('ticket-context').textContent).toContain('只读基准');
  expect(h.get('ticket-readonly').hidden).toBe(false);
  expect(h.get('ticket-fields').disabled).toBe(true);
  expect(h.get('place-order').disabled).toBe(true);
  expect(h.get('confirm-delivery').hidden).toBe(true);
  expect(h.get('confirm-delivery').disabled).toBe(true);
  h.get('new-order').fire('click');
  h.get('order-form').fire('submit'); h.get('confirm-delivery').fire('click'); await settleUI();
  expect(h.get('ticket-fields').disabled).toBe(true);
  expect(h.fetchMock.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(0);
  h.get('market').value = 'us'; h.get('symbol').value = 'AAPL';
  h.get('symbol-form').fire('submit'); await settleUI();
  expect(h.get('ticket-readonly').hidden).toBe(true);
  expect(h.get('ticket-fields').disabled).toBe(false);
  expect(h.get('place-order').disabled).toBe(false);
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.fetchMock).toHaveBeenCalledWith('/api/trade/orders', expect.objectContaining({ body: expect.stringContaining('"market":"us"') }));
});

it.each(['empty', 'error', 'invalid'])('handles %s benchmark responses independently of overview and chart loading, and recovers on refresh', async mode => {
  const h = benchmarkHarness(); const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options?: any) => url === '/api/market/benchmarks'
    ? { ok: mode !== 'error', status: mode === 'error' ? 503 : 200, json: async () => mode === 'empty' ? [] : {} }
    : original(url, options));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('benchmark-strip').children).toHaveLength(0);
  expect(h.get('benchmarks-status').textContent).toContain(mode === 'empty' ? '暂无基准行情' : '基准行情暂不可用');
  expect(h.get('auth-status').textContent).toBe('账户已认证');
  expect(h.chart.setData).toHaveBeenCalled();
  expect(h.get('ticket-fields').disabled).toBe(false);
  h.fetchMock.mockImplementation(original);
  h.get('refresh').fire('click'); await settleUI();
  expect(h.get('benchmark-strip').children).toHaveLength(4);
});

it('discards an in-flight benchmark response after logout', async () => {
  const h = benchmarkHarness(); const original = h.fetchMock.getMockImplementation()!;
  let release!: (response: unknown) => void;
  h.fetchMock.mockImplementation((url: string, options?: any) => url === '/api/market/benchmarks' ? new Promise(resolve => { release = resolve; }) : original(url, options));
  h.run('trade-app.js'); await settleUI();
  h.context.MarketAuth.clear();
  release({ ok: true, status: 200, json: async () => benchmarkSnapshots() }); await settleUI();
  expect(h.get('benchmark-strip').children).toHaveLength(0);
  expect(h.get('benchmarks-status').textContent).toContain('登录后加载');
});

const channels = ['discord', 'feishu', 'email', 'telegram', 'bark', 'ntfy', 'webhook'];
const addressFields = ['barkUrl', 'ntfyTopic', 'telegramChatId', 'email', 'feishuOpenId', 'webhookUrl'];
const savedNotifications = () => ({
  notificationChannels: ['discord', 'bark', 'email'],
  ...Object.fromEntries(addressFields.map(field => [field, '********'])),
  configured: Object.fromEntries(channels.map(channel => [channel, channel !== 'telegram'])),
  notificationPreferences: { events: { news: false }, minUrgency: 'high', bark: { group: 'Trades' } },
});
function notificationHarness() {
  const h = uiHarness('', { mp_auth_token: 'notification-user' });
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200, json: async () => {
    if (url === '/api/trade/notifications/settings') return savedNotifications();
    if (url === '/api/trade/overview') return { accountSnapshot: {}, signals: [], deliveries: [], orders: [], protections: [], recentNews: [] };
    return { candlesticks: [] };
  } }));
  return h;
}

it('provides an accessible notification settings dialog with all channels, addresses and event preferences', async () => {
  const html = await (await fetch(`${base}/dashboard/trade.html`)).text();
  expect(html).toContain('🔔 通知设置');
  expect(html).toContain('<dialog id="notification-settings" aria-labelledby="notification-settings-title"');
  expect(html).toContain('aria-haspopup="dialog"');
  for (const channel of channels) {
    expect(html).toContain(`id="notification-channel-${channel}" type="checkbox"`);
    expect(html).toContain(`id="notification-status-${channel}"`);
  }
  for (const field of addressFields) expect(html).toContain(`id="notification-${field}"`);
  for (const event of ['news', 'signal', 'order', 'protection']) expect(html).toContain(`id="notification-event-${event}" type="checkbox"`);
  expect(html).toContain('id="desktop-notifications" type="checkbox"');
  const h = notificationHarness();
  h.run('trade-app.js'); await settleUI();
  expect(h.get('notification-settings-open').disabled).toBe(false);
  h.get('notification-settings-open').fire('click');
  expect(h.get('notification-settings').open).toBe(true);
  expect(h.get('notification-settings-save').disabled).toBe(true);
  await settleUI();
  expect(h.fetchMock).toHaveBeenCalledWith('/api/trade/notifications/settings', expect.objectContaining({ method: 'GET', cache: 'no-store' }));
  expect(h.get('notification-channel-bark').checked).toBe(true);
  expect(h.get('notification-channel-ntfy').checked).toBe(false);
  expect(h.get('notification-status-bark').textContent).toBe('已配置');
  expect(h.get('notification-status-telegram').textContent).toBe('未配置');
  expect(h.get('notification-events').hidden).toBe(false);
  expect(h.get('notification-event-news').checked).toBe(false);
  expect(h.get('notification-event-order').checked).toBe(true);
  for (const field of addressFields) {
    expect(h.get('notification-' + field).value).toBe('');
    expect(h.get('notification-' + field).placeholder).toContain('********');
  }
  h.get('notification-settings-close').fire('click');
  expect(h.get('notification-settings').open).toBe(false);
  h.context.MarketAuth.clear();
  expect(h.get('notification-settings-open').disabled).toBe(true);
});

it('PUTs only modified non-empty addresses, never masks, and preserves other notification preferences', async () => {
  const h = notificationHarness();
  h.run('trade-app.js'); h.get('notification-settings-open').fire('click'); await settleUI();
  h.get('notification-channel-ntfy').checked = true;
  h.get('notification-settings-form').fire('submit'); await settleUI();
  const puts = () => h.fetchMock.mock.calls.filter(([url, options]) => url === '/api/trade/notifications/settings' && options.method === 'PUT');
  expect(JSON.parse(puts()[0][1].body)).toEqual({ notificationChannels: ['discord', 'email', 'bark', 'ntfy'] });
  const replacements: Record<string, string> = { barkUrl: 'https://bark.example/new-device', ntfyTopic: 'new-topic', telegramChatId: '-100123', email: 'new@example.com', feishuOpenId: 'ou_new', webhookUrl: 'https://hooks.example/new' };
  for (const field of addressFields) {
    h.get('notification-' + field).value = '  ' + replacements[field] + '  ';
    h.get('notification-settings-form').fire('submit'); await settleUI();
    const body = JSON.parse(puts().at(-1)![1].body);
    expect(body).toEqual({ notificationChannels: ['discord', 'email', 'bark'], [field]: replacements[field] });
    expect(puts().at(-1)![1].headers.get('Authorization')).toBe('Bearer notification-user');
    expect(h.get('notification-' + field).value).toBe('');
  }
  h.get('notification-barkUrl').value = '********';
  h.get('notification-email').value = '  ';
  h.get('notification-event-order').checked = false;
  h.get('notification-settings-form').fire('submit'); await settleUI();
  expect(JSON.parse(puts().at(-1)![1].body)).toEqual({
    notificationChannels: ['discord', 'email', 'bark'],
    notificationPreferences: { minUrgency: 'high', bark: { group: 'Trades' }, events: { news: false, signal: true, order: false, protection: true } },
  });
  expect(puts().every(([, options]) => !options.body.includes('********'))).toBe(true);
  expect(h.get('notification-settings-status').textContent).toContain('已保存');
});

it('hides unsupported preferences and permits disabling every channel without clearing saved addresses', async () => {
  const h = notificationHarness();
  h.run('trade-app.js'); await settleUI();
  h.fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ notificationChannels: [], configured: {} }) });
  h.get('notification-settings-open').fire('click'); await settleUI();
  expect(h.get('notification-events').hidden).toBe(true);
  expect(h.get('notification-barkUrl').placeholder).toBe('未设置');
  h.get('notification-settings-form').fire('submit'); await settleUI();
  const put = h.fetchMock.mock.calls.find(([, options]) => options.method === 'PUT')!;
  expect(JSON.parse(put[1].body)).toEqual({ notificationChannels: [] });
});

it('POSTs one test push against saved settings and safely renders sent, failed and skipped channel results', async () => {
  const h = notificationHarness();
  h.run('trade-app.js'); h.get('notification-settings-open').fire('click'); await settleUI();
  const error = '<img src=x onerror=alert(1)>';
  let release!: (response: unknown) => void;
  h.fetchMock.mockImplementationOnce(() => new Promise(done => { release = done; }));
  h.get('notification-barkUrl').value = 'https://unsaved.example/device';
  h.get('notification-test').fire('click'); h.get('notification-test').fire('click');
  expect(h.get('notification-test').disabled).toBe(true);
  expect(h.get('notification-settings-save').disabled).toBe(true);
  release({ ok: true, status: 200, json: async () => ({ results: { discord: { status: 'sent' }, email: { status: 'failed', error }, bark: { status: 'skipped', error: 'Not configured' } } }) });
  await settleUI();
  const tests = h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/notifications/test');
  expect(tests).toHaveLength(1);
  expect(tests[0][1]).toMatchObject({ method: 'POST', body: '{}' });
  const rows = h.get('notification-test-results').children;
  expect(rows).toHaveLength(3);
  expect(rows.map(row => row.textContent)).toEqual(['discord sent', 'email failed · ' + error, 'bark skipped · Not configured']);
  expect(rows.flatMap(row => row.children).every(child => child.innerHTML === '')).toBe(true);
  expect(rows.map(row => row.children[1].className)).toEqual(['positive', 'negative', 'muted']);
  expect(h.get('notification-barkUrl').value).toContain('unsaved');
  expect(h.get('notification-test').disabled).toBe(false);
});

it('recovers from settings and test errors without losing replacements and rejects late results after logout', async () => {
  const h = notificationHarness();
  h.run('trade-app.js'); await settleUI();
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'Settings unavailable' }) });
  h.get('notification-settings-open').fire('click'); await settleUI();
  expect(h.get('notification-settings-status').textContent).toContain('Settings unavailable');
  expect(h.get('notification-settings-save').disabled).toBe(true);
  h.get('notification-settings-close').fire('click'); h.get('notification-settings-open').fire('click'); await settleUI();
  h.get('notification-barkUrl').value = 'new-device';
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Invalid settings' }) });
  h.get('notification-settings-form').fire('submit'); await settleUI();
  expect(h.get('notification-settings-status').textContent).toContain('Invalid settings');
  expect(h.get('notification-barkUrl').value).toBe('new-device');
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'Test unavailable' }) });
  h.get('notification-test').fire('click'); await settleUI();
  expect(h.get('notification-settings-status').textContent).toContain('Test unavailable');
  expect(h.get('notification-test').disabled).toBe(false);
  let release!: (response: unknown) => void;
  h.fetchMock.mockImplementationOnce(() => new Promise(done => { release = done; }));
  h.get('notification-test').fire('click');
  h.context.MarketAuth.clear();
  release({ ok: true, status: 200, json: async () => ({ results: { bark: { status: 'sent' } } }) }); await settleUI();
  expect(h.get('notification-settings').open).toBe(false);
  expect(h.get('notification-test-results').children).toHaveLength(0);
  expect(h.get('notification-barkUrl').value).toBe('');
  expect(h.get('notification-settings-save').disabled).toBe(true);
});

it('ignores a settings response from a closed dialog after it is reopened', async () => {
  const h = notificationHarness();
  h.run('trade-app.js'); await settleUI();
  let release!: (response: unknown) => void;
  h.fetchMock.mockImplementationOnce(() => new Promise(done => { release = done; }));
  h.get('notification-settings-open').fire('click');
  h.get('notification-settings-close').fire('click'); h.get('notification-settings-open').fire('click'); await settleUI();
  h.get('notification-settings').fire('close'); // A queued native close event from the previous open.
  release({ ok: true, status: 200, json: async () => ({ notificationChannels: [], configured: {} }) }); await settleUI();
  expect(h.get('notification-channel-bark').checked).toBe(true);
  expect(h.get('notification-settings-save').disabled).toBe(false);
});

function desktopAPI(h: ReturnType<typeof uiHarness>, permission = 'default') {
  const alerts: BrowserNotification[] = [];
  class BrowserNotification {
    static permission = permission;
    static requestPermission = jest.fn(async () => { BrowserNotification.permission = 'granted'; return 'granted'; });
    onclick?: () => void;
    onclose?: () => void;
    close = jest.fn();
    constructor(public title: string, public options: { body: string; tag: string }) { alerts.push(this); }
  }
  h.context.Notification = BrowserNotification;
  h.context.isSecureContext = true;
  h.context.focus = jest.fn();
  return { API: BrowserNotification, alerts };
}

it('requests desktop permission only on user interaction and notifies for live signal, order and protection events', async () => {
  const h = notificationHarness();
  const { API, alerts } = desktopAPI(h);
  h.run('trade-app.js'); await settleUI();
  const emit = (type: string, data: unknown) => h.sockets[0].onmessage({ data: JSON.stringify({ type, data }) });
  emit('signal', { signal: { id: 'before', symbol: 'AAPL' } });
  expect(API.requestPermission).not.toHaveBeenCalled(); expect(alerts).toHaveLength(0);
  h.get('desktop-notifications').checked = true; h.get('desktop-notifications').fire('change'); await settleUI();
  expect(API.requestPermission).toHaveBeenCalledTimes(1);
  expect(h.get('desktop-notifications').checked).toBe(true);
  expect(h.storage.get('mp_desktop_notifications')).toBe('true');
  emit('signal', { signal: { id: 's1', symbol: 'AAPL', direction: 'long', reasoning: 'New signal' } });
  emit('order', { id: 'o1', symbol: 'TSLA', direction: 'buy', status: 'filled' });
  emit('protection', { id: 'p1', symbol: 'NVDA', status: 'triggered' });
  emit('quote', { symbol: 'AAPL', market: 'us', price: 123 });
  emit('news', { newsItem: { id: 'news1', title: 'News' } }); emit('delivery', { id: 'd1' }); emit('signal', {});
  expect(alerts.map(alert => alert.title)).toEqual(['MarketPlayer · AI 信号', 'MarketPlayer · 订单回报', 'MarketPlayer · 持仓保护']);
  expect(alerts[0].options).toMatchObject({ body: 'AAPL · long · New signal', tag: 'market-player:signal:s1' });
  expect(alerts[1].options.body).toContain('TSLA · buy · filled');
  alerts[0].onclick!(); expect(h.context.focus).toHaveBeenCalled(); expect(alerts[0].close).toHaveBeenCalled();
  h.get('desktop-notifications').checked = false; h.get('desktop-notifications').fire('change'); await settleUI();
  emit('order', { id: 'o2', symbol: 'AAPL' }); expect(alerts).toHaveLength(3);
  expect(h.storage.get('mp_desktop_notifications')).toBe('false');
  h.context.MarketAuth.clear();
  expect(alerts[1].close).toHaveBeenCalled();
  emit('order', { id: 'old-account', symbol: 'AAPL' }); expect(alerts).toHaveLength(3);
});

it.each(['denied', 'default'])('handles %s desktop permission without displaying notifications', async permission => {
  const h = notificationHarness(); const { API, alerts } = desktopAPI(h, permission);
  API.requestPermission.mockImplementation(async () => permission);
  h.run('trade-app.js');
  h.get('desktop-notifications').checked = true; h.get('desktop-notifications').fire('change'); await settleUI();
  expect(h.get('desktop-notifications').checked).toBe(false);
  expect(API.requestPermission).toHaveBeenCalledTimes(permission === 'default' ? 1 : 0);
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'order', data: { id: 'o1' } }) });
  expect(alerts).toHaveLength(0);
  if (permission === 'denied') expect(h.get('desktop-notifications-status').textContent).toContain('已阻止');
});

it('restores the desktop toggle without a permission prompt and observes revoked permission', async () => {
  const h = notificationHarness(); h.storage.set('mp_desktop_notifications', 'true');
  const { API, alerts } = desktopAPI(h, 'granted');
  h.run('trade-app.js'); await settleUI();
  expect(h.get('desktop-notifications').checked).toBe(true); expect(API.requestPermission).not.toHaveBeenCalled();
  API.permission = 'denied'; h.events.focus({});
  expect(h.get('desktop-notifications').checked).toBe(false);
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'protection', data: { id: 'p1' } }) });
  expect(alerts).toHaveLength(0);
});

it('keeps trading usable when desktop notifications are unsupported, insecure or throw on construction', async () => {
  const h = notificationHarness(); h.run('trade-app.js'); await settleUI();
  expect(h.get('desktop-notifications').disabled).toBe(true);
  desktopAPI(h, 'granted'); h.context.isSecureContext = false; h.events.focus({});
  expect(h.get('desktop-notifications').disabled).toBe(true);
  const supported = notificationHarness(); supported.storage.set('mp_desktop_notifications', 'true');
  const { API } = desktopAPI(supported, 'granted');
  supported.context.Notification = Object.assign(function () { throw new TypeError('Unsupported constructor'); }, { permission: 'granted', requestPermission: API.requestPermission });
  supported.run('trade-app.js'); await settleUI();
  expect(() => supported.sockets[0].onmessage({ data: JSON.stringify({ type: 'order', data: { id: 'o1', symbol: 'AAPL', status: 'submitted' } }) })).not.toThrow();
  expect(supported.get('active-orders').textContent).toContain('AAPL');
});

it('exchanges Discord identity, shares storage, attaches bearer auth, and clears on 401 even without JSON', async () => {
  const h = uiHarness('', { mp_trade_jwt: 'old-token', mp_admin_token: 'old-admin' });
  const auth = h.context.MarketAuth;
  expect(auth.getToken()).toBe('old-token');
  expect([...h.storage.keys()]).toEqual(['mp_auth_token']);
  auth.mount(h.get('auth-form'));
  h.fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ token: 'new-token', role: 'user' }) });
  h.get('auth-form').querySelector('[name="discordUserId"]')!.value = '123456';
  await h.get('auth-form').fire('submit');
  expect(h.fetchMock.mock.calls[0]).toEqual(['/api/auth/token', expect.objectContaining({ method: 'POST', body: JSON.stringify({ discordUserId: '123456' }) })]);
  expect(h.storage.get('mp_auth_token')).toBe('new-token');
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });
  await auth.fetch('/api/admin/users');
  expect(h.fetchMock.mock.calls[1][1].headers.get('Authorization')).toBe('Bearer new-token');
  expect(auth.getToken()).toBe('new-token');
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 401 });
  await auth.fetch('/api/trade/overview');
  expect(auth.getToken()).toBe('');
  expect(h.storage.has('mp_auth_token')).toBe(false);
  h.events.storage({ key: 'mp_auth_token', newValue: 'other-tab-token' });
  expect(auth.getToken()).toBe('other-tab-token');
  await h.get('auth-form').querySelector('[data-auth-logout]')!.fire('click');
  expect(auth.getToken()).toBe('');
});

it('does not let an expired response clear a newly signed-in account', async () => {
  const h = uiHarness('', { mp_auth_token: 'first' });
  let resolve!: (response: unknown) => void;
  h.fetchMock.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const response = h.context.MarketAuth.fetch('/api/trade/overview');
  h.context.MarketAuth.setToken('second');
  resolve({ status: 401 });
  await response;
  expect(h.context.MarketAuth.getToken()).toBe('second');
});

it('hydrates recent news, merges live news, loads a linked signal and toggles complete order history with safe Mode B links', async () => {
  const h = uiHarness('?market=hk&symbol=00700&signalId=signal-1', { mp_auth_token: 'user-token' });
  const signal = { id: 'signal-1', symbol: '00700', market: 'hk', direction: 'long', status: 'generated', suggestedPositionPct: 7, stopLossPct: 3, takeProfitPct: 9, trailingStopPct: 2, entryPrice: 100 };
  const newsItem = { id: 'news-1', title: '<img src=x onerror=alert(1)>', aiSummary: 'Initial summary', market: 'hk', symbols: ['00700'] };
  const orders = ['filled', 'failed', 'cancelled', 'submitted', 'pending', 'partial_filled'].map((status, i) => ({ id: 'order-' + i, status, symbol: 'SYM' + i, market: 'us', quantity: 10, filledQuantity: status === 'filled' ? 10 : 0, orderRole: 'entry', deepLink: i === 0 ? 'longbridge://trade?symbol=AAPL' : i === 1 ? 'javascript:alert(1)' : null }));
  const overview = { accountSnapshot: {}, signals: [signal], deliveries: [{ id: 'delivery-1', signalId: signal.id, status: 'pending' }], orders, protections: [], recentNews: [newsItem] };
  let release!: (response: any) => void;
  h.fetchMock.mockImplementation(async (url: string) => url === '/api/trade/overview' ? new Promise(done => { release = done; }) : { ok: true, status: 200, json: async () => ({ candlesticks: [], quote: { market: 'hk', symbol: '00700', price: 100 } }) });
  h.run('trade-app.js');
  expect(h.get('market').value).toBe('hk'); expect(h.get('symbol').value).toBe('00700');
  expect(h.sockets[0].url.search).toBe('');
  expect(h.sockets[0].protocols).toEqual(['bearer', 'user-token']);
  const live = { newsItem: { ...newsItem, id: 'news-2', title: 'Live story' }, analysis: { summary: 'Live analysis' } };
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'news', data: live }) });
  release({ ok: true, status: 200, json: async () => overview });
  await settleUI();
  expect(h.get('news-feed').children).toHaveLength(2);
  expect(h.get('news-feed').textContent).toContain(newsItem.title);
  expect(h.get('news-feed').textContent).toContain('Live analysis');
  expect(h.get('news-feed').children.every(card => card.innerHTML === '')).toBe(true);
  expect(h.get('order-size').value).toBe(7);
  expect(h.get('stop-loss').value).toBe(97);
  expect(h.get('take-profit').value).toBe(109);
  expect(h.get('ticket-context').textContent).toContain('delivery');
  expect(h.get('active-orders').children).toHaveLength(3);
  const history = new UIElement(); history.dataset.orderView = 'history';
  h.get('order-tabs').fire('click', history);
  expect(h.get('active-orders').children).toHaveLength(6);
  const links = h.get('active-orders').children.flatMap(card => card.children).filter(child => child.tagName === 'a');
  expect(links.map(link => link.href)).toEqual(['longbridge://trade?symbol=AAPL']);
  expect(h.get('active-orders').textContent).toContain('failed');
  h.context.MarketAuth.clear();
  expect(h.get('active-orders').textContent).toContain('暂无订单历史');
  expect(h.get('news-feed').textContent).not.toContain(newsItem.title);
  expect(h.get('ticket-fields').disabled).toBe(true);
});

it('renders camelCase admin data and escapes API strings and unsafe URL schemes', async () => {
  const h = uiHarness('', { mp_auth_token: 'admin-token' });
  h.run('refresh-scheduler.js'); h.run('circuit-breaker.js');
  const bad = '\'"><img src=x onerror=alert(1)>';
  const now = new Date().toISOString();
  const rows = {
    '/api/admin/dashboard/news?limit=100': [{ id: bad, title: bad, source: bad, market: bad, aiSummary: bad, aiImpactAnalysis: bad, aiProcessed: true, createdAt: now, publishedAt: now, url: 'javascript:alert(1)' }],
    '/api/admin/dashboard/signals?limit=50': [{ id: bad, symbol: bad, market: 'hk', direction: 'long', reasoning: bad, status: 'sent', suggestedPositionPct: 8, stopLossPct: 3, takeProfitPct: 9, trailingStopPct: 2, deliveryCount: 4, completedCount: 2, expiresAt: '2099-01-01' }],
    '/api/admin/orders?limit=100': [{ id: bad, discordUsername: bad, symbol: bad, quantity: 10, filledQuantity: 6, orderRole: 'entry', deepLink: 'futunn://trade', referencePrice: 123, executedPrice: 124, retryCount: 2, failureType: bad, failureMessage: bad, status: 'failed' }],
    '/api/admin/users?limit=100': [{ discordUsername: bad, riskPreference: 'balanced', isActive: true, signalCount: 5, orderCount: 3, createdAt: now }],
    '/api/admin/costs': { today: { totalCostUsd: '1.25', callCount: 3 }, thisMonth: { totalCostUsd: '8.50', callCount: 20 }, byCallType: [{ callType: 'analysis', callCount: 3, totalCostUsd: '1.25' }] },
    '/api/admin/deliveries?limit=100': [{ id: bad, discordUsername: bad, sentAt: now, adjustedPositionPct: 8, riskCheckResult: { status: bad }, status: 'completed' }],
    '/api/admin/protections?limit=100': [{ discordUsername: bad, symbol: bad, direction: 'long', quantity: 8, entryPrice: 100, stopLossPrice: 97, takeProfitPrice: 109, trailingStopPct: 2, status: 'active', updatedAt: now }],
  } as Record<string, unknown>;
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200, json: async () => rows[url] || {} }));
  const html = readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');
  for (const [, source] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(source, h.context);
  await Promise.all(['News', 'Signals', 'Orders', 'Users', 'System', 'Deliveries', 'Protections'].map(panel => h.context['load' + panel + 'Panel']()));
  h.context.signalsToggleCard(bad); h.context.ordersToggleRow(bad); h.context._newsToggleRow(bad);
  for (const id of ['news-table-body', 'signals-list', 'orders-table-body', 'usr-table-body', 'dlv-table-body', 'protections-body']) {
    expect(h.get(id).innerHTML).not.toContain('<img');
    expect(h.get(id).innerHTML).toContain('&lt;img');
    expect(h.get(id).innerHTML).not.toContain('href="javascript:');
  }
  expect(h.get('signals-list').innerHTML).toContain('SL 3% / TP 9% / Trailing 2%');
  expect(h.get('signals-list').innerHTML).toContain('/dashboard/trade.html?market=hk&amp;symbol=');
  expect(h.get('signals-list').innerHTML).toContain('signalId=');
  expect(h.get('orders-table-body').innerHTML).toContain('6 / 10');
  expect(h.get('orders-table-body').innerHTML).toContain('futunn://trade');
  expect(h.get('orders-table-body').innerHTML).toContain('$123.00');
  expect(h.get('usr-stat-active').textContent).toBe('1');
  expect(h.get('sys-val-today-cost').textContent).toBe('$1.2500');
  expect(h.get('sys-val-today-calls').textContent).toBe('3');
  expect(h.get('news-stat-processed').textContent).toBe('1');
  h.get('protection-status').value = 'active'; await h.context.loadProtectionsPanel();
  expect(h.fetchMock).toHaveBeenCalledWith('/api/admin/protections?limit=100&status=active', expect.anything());
});


it('loads an admin dashboard signal outside personal deliveries without routing a direct order through delivery adjustment', async () => {
  const h = uiHarness('?market=us&symbol=AAPL&signalId=admin-signal', { mp_auth_token: 'admin-token' });
  const signal = { id: 'admin-signal', symbol: 'AAPL', market: 'us', direction: 'long', status: 'generated', suggestedPositionPct: 5, stopLossPct: 3, takeProfitPct: 10 };
  const overview = { accountSnapshot: {}, signals: [], deliveries: [], orders: [], protections: [], recentNews: [] };
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200, json: async () => url === '/api/trade/overview' ? overview : url.startsWith('/api/admin/dashboard/signals') ? [signal] : { candlesticks: [], quote: { market: 'us', symbol: 'AAPL', price: 100 } } }));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('ticket-context').textContent).toContain('直接下单');
  expect(h.get('stop-loss').value).toBe(97);
  expect(h.get('take-profit').value).toBe(110);
  expect(h.get('confirm-delivery').hidden).toBe(true);
  h.get('order-form').fire('submit'); await settleUI();
  const calls = h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/orders');
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0][1].body)).toMatchObject({ market: 'us', symbol: 'AAPL', direction: 'buy', positionPct: 5, stopLossPrice: 97, takeProfitPrice: 110 });
});
