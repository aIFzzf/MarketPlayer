import { once } from 'events';
import { AddressInfo } from 'net';
import { execFileSync, spawn } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import vm from 'vm';
import WebSocket from 'ws';
import { app, httpServer } from '../src/api/server';
import { BENCHMARKS, MARKET_LABELS } from '../src/services/market-data/benchmarks';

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

it('keeps notification deep links and dashboard bookmarks working', async () => {
  const path = '/trade.html?market=hk&symbol=700.HK&signalId=abc';
  const response = await fetch(base + path);
  expect(response.status).toBe(200);
  expect(response.url).toBe(base + '/dashboard' + path);
  expect((await fetch(base + '/dashboard.html')).status).toBe(200);
});

it('keeps research navigation aligned with the workbench and marks only the current page', async () => {
  const navigation = ['trade', 'decisions', 'committee'].map(page => {
    const html = readFileSync(path.join(root, 'public', page + '.html'), 'utf8');
    expect(html).toContain('href="/dashboard/topbar.css"');
    const links = html.match(/<div class="topbar-left">[\s\S]*?<\/nav>/)?.[0] ?? '';
    expect(links.match(/aria-current="page"/g)).toHaveLength(1);
    expect(links).toContain('class="active" href="/dashboard/' + page + '.html" aria-current="page"');
    return links.replace(' class="active"', '').replace(' aria-current="page"', '');
  });
  expect(new Set(navigation).size).toBe(1);
  expect((await fetch(base + '/dashboard/topbar.css')).status).toBe(200);
});

it('serves the trading workbench with v4 charts and reachable local assets', async () => {
  const response = await fetch(`${base}/dashboard/trade.html`);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/text\/html/);
  const html = await response.text();
  expect(html).toContain('src="/js/lightweight-charts.js"');
  const nav = html.slice(html.indexOf('<nav class="top-nav"'), html.indexOf('</nav>'));
  for (const page of ['decisions', 'committee']) {
    expect(nav).toContain('href="/dashboard/' + page + '.html"');
    expect((await fetch(base + '/dashboard/' + page + '.html')).status).toBe(200);
    expect((await fetch(base + '/js/' + page + '.js')).status).toBe(200);
  }
  expect(html).toContain('查看分析历史与评论');
  expect(html).not.toContain('unpkg.com');
  expect(readFileSync(path.join(root, 'public/js/lightweight-charts.js')))
    .toEqual(readFileSync(path.join(root, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js')));
  expect(require('lightweight-charts/package.json').version).toBe('4.2.0');
  for (const id of ['auth-form', 'benchmark-strip', 'benchmark-filters', 'benchmarks-status', 'macro-rate-spread', 'ticket-readonly', 'signal-feed', 'news-feed', 'price-chart', 'macd-chart', 'chip-overlay', 'order-form', 'active-orders', 'active-protections', 'order-tabs', 'login-email', 'overlay-ema20', 'overlay-ema120', 'indicator-kdj', 'kdj-pane', 'kdj-chart', 'show-markers', 'chart-legend', 'chart-reset-zoom']) {
    expect(html).toContain(`id="${id}"`);
  }
  expect(html).toContain('🌍 全球大盘 &amp; 大宗商品');
  const riskPanel = html.slice(html.indexOf('id="risk-modal"'), html.lastIndexOf('</dialog>'));
  for (const id of ['quant-backtest-results', 'quant-scan-run', 'quant-scan-results']) expect(riskPanel).toContain(`id="${id}"`);
  expect(riskPanel).toContain('🔍 扫描自选股策略');
  expect(html.indexOf('id="benchmark-strip"')).toBeGreaterThan(html.indexOf('</header>'));
  expect(html.indexOf('id="benchmark-strip"')).toBeLessThan(html.indexOf('id="auth-form"'));
  expect(html).toContain('<option value="index">大盘指数</option>');
  expect(html).toContain('<option value="commodity">大宗商品</option>');
  expect(html).toContain('<option value="fx">外汇</option>');
  for (const [market, label] of Object.entries(MARKET_LABELS)) {
    expect(html).toContain(`<option value="${market}">${label}</option>`);
  }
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

function chartHarness(width = 700, height = 420) {
  const series = () => ({ applyOptions: jest.fn(), setData: jest.fn(), setMarkers: jest.fn(), createPriceLine: jest.fn(() => ({ applyOptions: jest.fn() })), removePriceLine: jest.fn(), priceScale: () => ({ applyOptions: jest.fn() }), priceToCoordinate: (price: number) => 400 - price, coordinateToPrice: () => 123 });
  const candles = series();
  const volume = series();
  const dif = series();
  const dea = series();
  const histogram = series();
  const timeScale = () => ({ subscribeVisibleLogicalRangeChange: jest.fn(), setVisibleLogicalRange: jest.fn(), getVisibleLogicalRange: jest.fn(() => ({ from: 0, to: 50 })), fitContent: jest.fn() });
  const priceTime = timeScale();
  const macdTime = timeScale();
  const overlaySeries = Array.from({ length: 4 }, series);
  const emaSeries = Array.from({ length: 2 }, series);
  const kdjSeries = Array.from({ length: 3 }, series);
  const kdjTime = timeScale();
  const priceScaleOptions = jest.fn();
  const priceChart = { addLineSeries: jest.fn().mockImplementation(() => [...overlaySeries, ...emaSeries][priceChart.addLineSeries.mock.calls.length - 1]), addCandlestickSeries: jest.fn(() => candles), addHistogramSeries: () => volume, timeScale: () => priceTime, subscribeClick: jest.fn(), subscribeCrosshairMove: jest.fn(), resize: jest.fn(), remove: jest.fn(), priceScale: () => ({ width: () => 72, applyOptions: priceScaleOptions }) };
  const macdChart = { addLineSeries: jest.fn().mockReturnValueOnce(dif).mockReturnValueOnce(dea), addHistogramSeries: () => histogram, timeScale: () => macdTime, subscribeCrosshairMove: jest.fn(), priceScale: priceChart.priceScale, resize: jest.fn(), remove: jest.fn() };
  const kdjChart = { addLineSeries: jest.fn().mockImplementation(() => kdjSeries[kdjChart.addLineSeries.mock.calls.length - 1]), timeScale: () => kdjTime, subscribeCrosshairMove: jest.fn(), priceScale: priceChart.priceScale, resize: jest.fn(), remove: jest.fn() };
  const ctx = { scale: jest.fn(), fillRect: jest.fn(), fillStyle: '' };
  const host = { clientWidth: width, clientHeight: height };
  const macdHost = { clientWidth: width, clientHeight: height ? 165 : 0 };
  const kdjHost = { clientWidth: 0, clientHeight: 0 };
  const kdjPane = { hidden: true };
  const legend = { textContent: '' };
  const status = { textContent: '' };
  const canvas = { style: {}, getContext: () => ctx };
  const windowObject: Record<string, unknown> = { devicePixelRatio: 1, addEventListener: jest.fn(), removeEventListener: jest.fn() };
  const library = { createChart: jest.fn().mockReturnValueOnce(priceChart).mockReturnValueOnce(macdChart).mockReturnValueOnce(kdjChart), CrosshairMode: { Normal: 0 } };
  windowObject.LightweightCharts = library;
  let resize!: () => void;
  const observe = jest.fn(), disconnect = jest.fn();
  const context = vm.createContext({ window: windowObject, document: { getElementById: (id: string) => ({ 'chip-overlay': canvas, 'price-chart': host, 'macd-chart': macdHost, 'kdj-chart': kdjHost, 'kdj-pane': kdjPane, 'chart-legend': legend, 'chart-status': status }[id]) }, LightweightCharts: library, ResizeObserver: class { constructor(callback: () => void) { resize = callback; } observe = observe; disconnect = disconnect; }, requestAnimationFrame: jest.fn(), cancelAnimationFrame: jest.fn() });
  vm.runInContext(readFileSync(path.join(root, 'public/js/trade-chart.js'), 'utf8'), context);
  const TradeChart = windowObject.TradeChart as new (onPrice: (price: number) => void) => {
    setOverlays(options: unknown): void; setData(data: unknown): void; setQuote(quote: unknown): void; setLevels(levels: unknown, protections: unknown[]): void; setActivity(orders: unknown[], signals: unknown[]): void; drawChips(): void; clear(): void;
    setBacktestTrades(trades: unknown[]): void; setKDJVisible(visible: boolean): void; setMarkerVisibility(visible: boolean): void; resetZoom(): void; destroy(): void;
  };
  const onPrice = jest.fn();
  const chart = new TradeChart(onPrice);
  return { chart, candles, volume, dif, dea, histogram, overlaySeries, emaSeries, kdjSeries, priceChart, macdChart, kdjChart, priceTime, macdTime, kdjTime, priceScaleOptions, kdjHost, kdjPane, legend, observe, disconnect, ctx, onPrice, library, host, macdHost, status, resize, windowObject, TradeChart, context };
}

it('renders EMA overlays independently and keeps all 600 bars available for pan/zoom', () => {
  const h = chartHarness();
  const bars = Array.from({ length: 600 }, (_, i) => ({ timestamp: 1704067200 + i * 86400, open: 100, high: 110, low: 90, close: 105, volume: 500 }));
  const points = bars.map(bar => ({ timestamp: bar.timestamp, value: 105 }));
  const unordered = [...points.slice().reverse(), points[0], { timestamp: NaN, value: 5 }];
  h.chart.setData({ candlesticks: bars, ema: { 20: { series: unordered }, 120: { series: unordered } } });
  expect(h.candles.setData.mock.calls.at(-1)![0]).toHaveLength(600);
  for (const series of h.emaSeries) {
    const data = series.setData.mock.calls.at(-1)![0];
    expect(data).toHaveLength(600);
    expect(data[0]).toEqual({ time: bars[0].timestamp, value: 105 });
    expect(data[599].time).toBe(bars[599].timestamp);
  }
  h.chart.setOverlays({ ema20: true });
  expect(h.emaSeries[0].applyOptions).toHaveBeenLastCalledWith({ visible: true });
  expect(h.emaSeries[1].applyOptions).toHaveBeenLastCalledWith({ visible: false });
  h.chart.setOverlays({ ema120: true, ma20: true });
  h.chart.setData({ candlesticks: bars, ema: { 20: { series: points }, 120: { series: points } } });
  expect(h.emaSeries[1].applyOptions).toHaveBeenLastCalledWith({ visible: true });
  h.chart.setOverlays({ ema20: false });
  expect(h.emaSeries[0].applyOptions).toHaveBeenLastCalledWith({ visible: false });
  expect(h.overlaySeries[0].applyOptions).toHaveBeenLastCalledWith({ visible: true });
  expect(h.library.createChart.mock.calls[0][1]).toMatchObject({
    timeScale: { fixLeftEdge: false, fixRightEdge: false },
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true },
    handleScale: { mouseWheel: true, pinch: true, axisDoubleClickReset: true },
  });
  h.chart.clear();
  h.emaSeries.forEach(series => expect(series.setData).toHaveBeenLastCalledWith([]));
});

it('synchronizes all three panes in every direction, reveals/resizes KDJ and cleans up', () => {
  const h = chartHarness();
  const point = { timestamp: 1704067200, k: 60, d: 50, j: 80 };
  h.chart.setData({ candlesticks: [], kdj: { series: [point, { ...point, timestamp: NaN }, point] } });
  h.kdjSeries.forEach((series, index) => expect(series.setData).toHaveBeenLastCalledWith([{ time: point.timestamp, value: [60, 50, 80][index] }]));
  expect(h.kdjPane.hidden).toBe(true);
  expect(h.observe).toHaveBeenCalledWith(h.kdjHost);
  h.resize(); expect(h.kdjChart.resize).not.toHaveBeenCalled();
  Object.assign(h.kdjHost, { clientWidth: 800, clientHeight: 165 });
  h.chart.setKDJVisible(true);
  expect(h.kdjPane.hidden).toBe(false);
  expect(h.kdjChart.resize).toHaveBeenLastCalledWith(800, 165);
  expect(h.kdjTime.setVisibleLogicalRange).toHaveBeenLastCalledWith({ from: 0, to: 50 });
  for (const source of [h.priceTime, h.macdTime, h.kdjTime]) {
    const callback = source.subscribeVisibleLogicalRangeChange.mock.calls[0][0];
    const range = { from: -20, to: 100 };
    callback(range);
    for (const target of [h.priceTime, h.macdTime, h.kdjTime].filter(time => time !== source)) {
      expect(target.setVisibleLogicalRange).toHaveBeenLastCalledWith(range);
    }
    callback(null);
  }
  h.chart.setKDJVisible(false); expect(h.kdjPane.hidden).toBe(true);
  h.chart.clear(); h.kdjSeries.forEach(series => expect(series.setData).toHaveBeenLastCalledWith([]));
  h.chart.destroy();
  expect(h.disconnect).toHaveBeenCalled();
  for (const chart of [h.priceChart, h.macdChart, h.kdjChart]) expect(chart.remove).toHaveBeenCalled();
});

it('restores every technical, AI and order marker after hiding, including data received while hidden', () => {
  const h = chartHarness();
  const data = { candlesticks: [{ timestamp: 1704067200, open: 100, high: 110, low: 90, close: 105, volume: 500 }],
    technicalSignal: { chartMarkers: [{ timestamp: 1704067200, action: 'buy' }, { timestamp: 1704067200, action: 'sell' }] } };
  const signals = Array.from({ length: 40 }, (_, i) => ({ createdAt: '2024-01-01', direction: i % 2 ? 'sell' : 'buy' }));
  const orders = [{ createdAt: '2024-01-01', direction: 'buy', status: 'filled' }];
  h.chart.setData(data); h.chart.setActivity(orders, signals);
  const markers = h.candles.setMarkers.mock.calls.at(-1)![0];
  expect(markers).toHaveLength(43);
  h.chart.setMarkerVisibility(false);
  h.chart.setData(data); h.chart.setActivity(orders, signals);
  expect(h.candles.setMarkers).toHaveBeenLastCalledWith([]);
  h.chart.setMarkerVisibility(true);
  expect(h.candles.setMarkers).toHaveBeenLastCalledWith(markers);
  h.chart.clear(); h.chart.setMarkerVisibility(false); h.chart.setMarkerVisibility(true);
  expect(h.candles.setMarkers).toHaveBeenLastCalledWith([]);
});

it('shows historical OHLCV/date/change on crosshair, latest on exit, and resets every pane', () => {
  const h = chartHarness();
  const bars = [100, 110, 99].map((close, i) => ({ timestamp: 1704067200 + i * 86400, open: 100, high: 120, low: 90, close, volume: 500 + i }));
  h.chart.setData({ candlesticks: bars });
  expect(h.legend.textContent).toContain('2024-01-03');
  expect(h.legend.textContent).toContain('涨跌幅 -10.00%');
  for (const chart of [h.priceChart, h.macdChart, h.kdjChart]) {
    const hover = chart.subscribeCrosshairMove.mock.calls[0][0];
    hover({ time: bars[1].timestamp });
    for (const text of ['日期 2024-01-02', '开 O 100', '高 H 120', '低 L 90', '收 C 110', '量 V 501', '涨跌幅 +10.00%']) expect(h.legend.textContent).toContain(text);
    hover({ time: bars[0].timestamp }); expect(h.legend.textContent).toContain('涨跌幅 —');
    hover({}); expect(h.legend.textContent).toContain('2024-01-03');
    hover({ time: 1 }); expect(h.legend.textContent).toContain('2024-01-03');
  }
  h.chart.resetZoom();
  for (const time of [h.priceTime, h.macdTime, h.kdjTime]) expect(time.fitContent).toHaveBeenCalledTimes(2);
  expect(h.priceScaleOptions).toHaveBeenCalledWith({ autoScale: true });
  h.chart.setData({ candlesticks: [{ ...bars[0], close: 0, low: 0 }, bars[1]] });
  expect(h.legend.textContent).toContain('涨跌幅 —');
  h.chart.clear();
  expect(h.legend.textContent).toContain('日期 —');
  expect(h.legend.textContent).not.toMatch(/NaN|Infinity/);
});

it('maps MACD, volume, activity and live levels using the v4 chart API', () => {
  const { chart, candles, volume, dif, dea, histogram, overlaySeries, priceChart, priceTime, macdTime, ctx, onPrice } = chartHarness();
  chart.setData({ candlesticks: [{ timestamp: 1704067200, open: 100, high: 110, low: 95, close: 105, volume: 500 }], macd: { series: [{ timestamp: 1704067200, dif: 2, dea: 1, histogram: 2 }] }, chipDistribution: { bins: [{ price: 100, weight: .6 }, { price: 110, weight: .4 }] } });
  expect(priceChart.addCandlestickSeries).toHaveBeenCalledWith(expect.objectContaining({ upColor: '#ff7c8b', downColor: '#4bd9ac', wickUpColor: '#ff7c8b', wickDownColor: '#4bd9ac' }));
  expect(candles.setData).toHaveBeenLastCalledWith([{ time: 1704067200, open: 100, high: 110, low: 95, close: 105 }]);
  expect(volume.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 500, color: '#ff7c8b55' }]);
  expect(dif.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 2 }]);
  expect(dea.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 1 }]);
  expect(histogram.setData).toHaveBeenCalledWith([{ time: 1704067200, value: 2, color: '#ff7c8b99' }]);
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
  chart.setData({ candlesticks: [{ timestamp: 1704067200, open: 100, high: 110, low: 95, close: 105, volume: 500 }], ma: { 20: { series: [{ timestamp: 1704067200, value: 102 }] } }, bollinger: { series: [{ timestamp: 1704067200, middle: 102, upper: 112, lower: 92 }] }, technicalSignal: { chartMarkers: [{ timestamp: 1704067200, action: 'buy' }, { timestamp: 1704067200, action: 'sell' }] } });
  chart.setOverlays({ ma20: true, boll: true });
  expect(overlaySeries[0].setData).toHaveBeenLastCalledWith([{ time: 1704067200, value: 102 }]);
  expect(overlaySeries[2].setData).toHaveBeenLastCalledWith([{ time: 1704067200, value: 112 }]);
  expect(overlaySeries[3].setData).toHaveBeenLastCalledWith([{ time: 1704067200, value: 92 }]);
  overlaySeries.forEach(line => expect(line.applyOptions).toHaveBeenLastCalledWith({ visible: true }));
  expect(candles.setMarkers.mock.calls.at(-1)![0].map((marker: any) => marker.text)).toEqual(['tech_buy', 'tech_sell', '买入', '卖出']);
  chart.setOverlays({ ma20: false, boll: false });
  overlaySeries.forEach(line => expect(line.applyOptions).toHaveBeenLastCalledWith({ visible: false }));
  chart.clear();
  overlaySeries.forEach(line => expect(line.setData).toHaveBeenLastCalledWith([]));
  expect(candles.setData).toHaveBeenLastCalledWith([]);
  expect(candles.setMarkers).toHaveBeenLastCalledWith([]);
});

it('sorts and deduplicates candles and every indicator before calling v4 setData', () => {
  const { chart, candles, volume, dif, dea, histogram, overlaySeries } = chartHarness();
  const bar = { timestamp: 1704067200, open: 100, high: 110, low: 95, close: 105, volume: 500 };
  const indicator = { timestamp: bar.timestamp, dif: 2, dea: 1, histogram: 2, value: 102, middle: 102, upper: 112, lower: 92 };
  const candlesticks = [
    { ...bar, timestamp: bar.timestamp + 86400 }, { ...bar, close: 101 }, bar,
    { ...bar, open: 999 }, { ...bar, timestamp: null }, { ...bar, timestamp: NaN },
  ];
  const points = [
    { ...indicator, timestamp: bar.timestamp + 86400 }, { ...indicator, dif: 99 }, indicator,
    { ...indicator, timestamp: NaN }, { ...indicator, timestamp: bar.timestamp + 1, dif: null, value: null, upper: null },
  ];
  const before = JSON.stringify({ candlesticks, points });
  chart.setData({ candlesticks, macd: { series: points }, ma: { 20: { series: points } }, bollinger: { series: points } });
  for (const series of [candles, volume, dif, dea, histogram, ...overlaySeries]) {
    expect(series.setData.mock.calls.at(-1)![0].map((point: any) => point.time)).toEqual([bar.timestamp, bar.timestamp + 86400]);
  }
  expect(candles.setData.mock.calls.at(-1)![0][0].close).toBe(105);
  expect(dif.setData.mock.calls.at(-1)![0][0].value).toBe(2);
  expect(JSON.stringify({ candlesticks, points })).toBe(before);
});

it('creates independent sized options and resizes both panes after a hidden host becomes visible', () => {
  const { library, host, macdHost, resize, priceChart, macdChart } = chartHarness(0, 0);
  const priceOptions = library.createChart.mock.calls[0][1];
  const macdOptions = library.createChart.mock.calls[1][1];
  expect(priceOptions).toMatchObject({ width: 640, height: 420 });
  expect(macdOptions).toMatchObject({ width: 640, height: 165 });
  for (const key of ['layout', 'grid', 'rightPriceScale', 'timeScale', 'crosshair']) expect(priceOptions[key]).not.toBe(macdOptions[key]);
  resize();
  expect(priceChart.resize).not.toHaveBeenCalled(); expect(macdChart.resize).not.toHaveBeenCalled();
  Object.assign(host, { clientWidth: 800, clientHeight: 330 });
  Object.assign(macdHost, { clientWidth: 800, clientHeight: 165 });
  resize();
  expect(priceChart.resize).toHaveBeenCalledWith(800, 330);
  expect(macdChart.resize).toHaveBeenCalledWith(800, 165);
});

it('surfaces initialization, data, resize, overlay and asynchronous library errors in chart-status', () => {
  const h = chartHarness();
  h.candles.setData.mockImplementationOnce(() => { throw new Error('bad series'); });
  expect(() => h.chart.setData({ candlesticks: [] })).toThrow('bad series');
  expect(h.status.textContent).toContain('bad series');
  h.priceChart.resize.mockImplementationOnce(() => { throw new Error('bad size'); });
  h.resize(); expect(h.status.textContent).toContain('bad size');
  h.chart.drawChips = () => { throw new Error('bad overlay'); };
  h.context.requestAnimationFrame.mock.calls[0][0]();
  expect(h.status.textContent).toContain('bad overlay');
  const listener = (h.windowObject.addEventListener as jest.Mock).mock.calls[0][1];
  listener({ filename: 'http://localhost/js/lightweight-charts.js', error: new Error('canvas failed') });
  expect(h.status.textContent).toContain('canvas failed');
  h.library.createChart.mockImplementationOnce(() => { throw new Error('init failed'); });
  expect(() => new h.TradeChart(() => {})).toThrow('init failed');
  expect(h.status.textContent).toContain('init failed');
});

// Run the real production library and CSS when Chrome/Chromium is installed.
// Inspect actual candle-colored pixels, rather than only checking canvas existence.
const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((file): file is string => !!file && existsSync(file));
(chrome ? it : it.skip)('paints candles, EMA, MACD, KDJ and chips in Chrome, with markers, crosshair, zoom and resizing', async () => {
  const fixture = readFileSync(path.join(root, 'public/trade.html'), 'utf8')
    .replace(/<script defer src="\/js\/(?:auth|utils|trade-app)\.js"><\/script>/g, '')
    .replace('</body>', `<script>${readFileSync(path.join(__dirname, 'fixtures/trade-chart-browser.js'), 'utf8')}</script></body>`);
  app.get('/__trade-chart-render-test', (_req, res) => { res.type('html').send(fixture); });
  const profile = mkdtempSync(path.join(tmpdir(), 'market-player-chart-'));
  const browser = spawn(chrome!, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--window-size=1440,1400', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`,
    '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let socket: WebSocket | undefined;
  try {
    const debugUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timed out')), 5000);
      browser.once('error', error => { clearTimeout(timer); reject(error); });
      browser.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited: ${code}`)); });
      browser.stderr.on('data', chunk => {
        const url = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
        if (url) { clearTimeout(timer); resolve(url); }
      });
    });
    socket = new WebSocket(debugUrl);
    await once(socket, 'open');
    let nextId = 0;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    socket.on('message', raw => {
      const message = JSON.parse(String(raw));
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message)); else request.resolve(message.result);
    });
    const send = (method: string, params: object, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      socket!.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const { targetId } = await send('Target.createTarget', { url: `${base}/__trade-chart-render-test` });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    let result = '';
    const deadline = Date.now() + 10000;
    // Use real frames: virtual-time dump-dom can run timers before ResizeObserver/RAF.
    while (!result && Date.now() < deadline) {
      const evaluation = await send('Runtime.evaluate', {
        expression: "document.getElementById('render-result')?.textContent || ''", returnByValue: true,
      }, sessionId);
      result = evaluation.result?.value || '';
      if (!result) await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(result).toBe('PASS: candles, EMA, MACD, KDJ, markers, legend, zoom, chips, resize, clear/reload');
  } finally {
    socket?.close();
    const exited = once(browser, 'exit');
    browser.kill();
    if (browser.exitCode === null && browser.signalCode === null) await exited;
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Chrome helper may still be releasing temp cache. */ }
  }
}, 25000);


it('serves the archived panels under legacy with shared login and valid inline scripts', async () => {
  for (const file of readdirSync(path.join(root, 'public/legacy')).filter(name => name.endsWith('.html'))) {
    const response = await fetch(base + '/dashboard/legacy/' + file);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('src="/js/auth.js"');
    expect(html).not.toMatch(/await fetch\(/);
    for (const [, source] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new vm.Script(source)).not.toThrow();
  }
});

it('shares auth and removes legacy pages, credentials and root clutter', async () => {
  for (const page of ['dashboard', 'trade']) {
    const html = await (await fetch(`${base}/dashboard/${page}.html`)).text();
    expect(html).toContain('src="/js/auth.js"');
    expect(html).toContain('name="email"');
    expect(html).toContain('谷歌邮箱登录');
    expect(html).toContain('type="email"');
    expect(html).not.toContain('neozheng2336@gmail.com');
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
  min = '';
  step = '';
  open = false;
  private text = '';
  private classes = new Set<string>();
  classList = {
    add: jest.fn((...names: string[]) => { names.forEach(name => this.classes.add(name)); }),
    remove: jest.fn((...names: string[]) => { names.forEach(name => this.classes.delete(name)); }),
    toggle: jest.fn((name: string, force?: boolean) => {
      const next = force ?? !this.classes.has(name);
      if (next) this.classes.add(name); else this.classes.delete(name);
      return next;
    }),
    contains: (name: string) => this.classes.has(name),
  };
  constructor(public tagName = 'div') {}
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(' '); }
  append(...elements: UIElement[]) { this.children.push(...elements); }
  replaceChildren(...elements: UIElement[]) { this.text = ''; this.children = elements; }
  addEventListener(type: string, handler: (event: any) => unknown) { this.handlers[type] = handler; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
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
  for (const selector of ['[data-auth-status]', '[type="submit"]', '[name="email"]', '[data-auth-logout]']) {
    const el = new UIElement(); el.attributes.selector = selector; form.append(el);
  }
  get('rule-conditionType').value = 'price_above'; get('rule-dryRun').checked = true; get('rule-positionPct').value = '10';
  get('quant-condition-ema').checked = true; get('quant-backtest-mode').value = 'AND';
  get('quant-initial-capital').value = '100000'; get('quant-stop-loss').value = '3'; get('quant-take-profit').value = '8';
  get('quant-commission-bps').value = '5'; get('quant-slippage-bps').value = '5';
  get('direction').value = 'buy'; get('size-mode').value = 'positionPct'; get('order-size').value = '5';
  const storage = new Map(Object.entries(initial));
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
  const session = new Map<string, string>();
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
  const previewMock = jest.fn(async (_url: string, options?: any) => {
    const body = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => ({ ...body, previewToken: 'test-preview',
      requestedQuantity: body.quantity || 10, normalizedQuantity: body.quantity || 10, price: body.entryPrice || 100,
      estimatedNotional: 1000, riskCheck: { status: 'pass' }, expiresAt: new Date(Date.now() + 300000).toISOString() }) };
  });
  const fetchMock = jest.fn(async (url: string, options?: any): Promise<any> =>
    url === '/api/trade/orders/preview' ? previewMock(url, options) : { ok: true, status: 200, json: async () => ({}) });
  const chart = { pick: (_price: number, _id?: string) => {}, setBacktestTrades: jest.fn(), setOverlays: jest.fn(), setKDJVisible: jest.fn(), setMarkerVisibility: jest.fn(), resetZoom: jest.fn(), clear: jest.fn(), setActivity: jest.fn(), setLevels: jest.fn(), setData: jest.fn(), setQuote: jest.fn(), destroy: jest.fn(), priceChart: { timeScale: () => ({ getVisibleLogicalRange: () => null }) } };
  const body = new UIElement('body');
  const doc = { body, activeElement: body as UIElement, getElementById: get, createElement: (tag: string) => new UIElement(tag), querySelectorAll: () => [], addEventListener: jest.fn(), hidden: false };
  const context = vm.createContext({
    document: doc,
    location: { search, href: 'http://localhost/dashboard/trade.html' + search, protocol: 'http:', reload: jest.fn(), assign: jest.fn() },
    history: { replaceState: jest.fn() },
    localStorage, sessionStorage: { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => session.set(key, value), removeItem: (key: string) => session.delete(key) },
    addEventListener: (type: string, handler: (event: any) => unknown) => { events[type] = handler; },
    setTimeout: jest.fn(), clearTimeout: jest.fn(), setInterval: jest.fn(), clearInterval: jest.fn(),
    fetch: (url: string, options?: any) => fetchMock(url, options), confirm: jest.fn(() => true), Headers, URL, URLSearchParams, AbortController, WebSocket: Socket,
    TradeChart: class { constructor(pick: typeof chart.pick) { chart.pick = pick; return chart; } }, console,
  });
  context.window = context;
  const run = (script: string) => vm.runInContext(readFileSync(path.join(root, 'public/js', script), 'utf8'), context);
  run('auth.js'); run('utils.js'); run('news-quality-filter.js');
  return { get, context, run, storage, session, events, sockets, fetchMock, previewMock, chart };
}
const settleUI = () => new Promise(resolve => setImmediate(resolve));

it('wires EMA20/120, KDJ, marker visibility and reset controls without changing MA/BOLL controls', () => {
  const h = uiHarness(); h.run('trade-app.js');
  h.get('overlay-ema20').checked = true; h.get('overlay-ema20').fire('change');
  expect(h.chart.setOverlays).toHaveBeenLastCalledWith({ ema20: true, ema120: false });
  h.get('overlay-ema120').checked = true; h.get('overlay-ema120').fire('change');
  expect(h.chart.setOverlays).toHaveBeenLastCalledWith({ ema20: true, ema120: true });
  h.get('overlay-ema20').checked = false; h.get('overlay-ema20').fire('change');
  expect(h.chart.setOverlays).toHaveBeenLastCalledWith({ ema20: false, ema120: true });
  for (const visible of [true, false, true]) {
    h.get('indicator-kdj').checked = visible; h.get('indicator-kdj').fire('change');
    expect(h.chart.setKDJVisible).toHaveBeenLastCalledWith(visible);
    h.get('show-markers').checked = visible; h.get('show-markers').fire('change');
    expect(h.chart.setMarkerVisibility).toHaveBeenLastCalledWith(visible);
  }
  h.get('chart-reset-zoom').fire('click'); expect(h.chart.resetZoom).toHaveBeenCalledTimes(1);
});

it('keeps initialization errors visible through sign-in, refresh and logout', async () => {
  const h = benchmarkHarness();
  h.context.TradeChart = class { constructor() { throw new Error('library unavailable'); } };
  h.run('trade-app.js'); await settleUI();
  expect(h.get('chart-status').textContent).toContain('library unavailable');
  h.get('refresh').fire('click'); await settleUI();
  expect(h.get('chart-status').textContent).toContain('library unavailable');
  expect(h.fetchMock.mock.calls.some(([url]) => url.startsWith('/api/market/candlesticks'))).toBe(false);
  h.context.MarketAuth.clear();
  expect(h.get('chart-status').textContent).toContain('library unavailable');
});

it('reports chart setData errors without replacing them with a successful refresh status', async () => {
  const h = benchmarkHarness();
  h.chart.setData.mockImplementationOnce(() => { throw new Error('series rejected'); });
  h.run('trade-app.js'); await settleUI();
  expect(h.get('chart-status').textContent).toContain('series rejected');
  h.get('refresh').fire('click'); await settleUI();
  expect(h.get('chart-status').textContent).not.toContain('series rejected');
});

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
    if (url === '/api/trade/orders/preview') data = { previewToken: 'test-preview' };
    else if (url === '/api/market/benchmarks') data = benchmarkSnapshots();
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

it('resolves index aliases on deep links and form submission before requesting candles', async () => {
  const h = benchmarkHarness('?market=index&symbol=SPX');
  h.run('trade-app.js'); await settleUI();
  expect(h.get('symbol').value).toBe('^GSPC');
  h.get('symbol').value = ' dji ';
  h.get('symbol-form').fire('submit'); await settleUI();
  expect(h.get('symbol').value).toBe('^DJI');
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/market/candlesticks?symbol=%5EDJI&market=index&timeframe=1d')).toBe(true);
  expect(h.get('quote-price').textContent).toContain('105');
  expect(h.get('place-order').disabled).toBe(true);
});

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
    expect(h.get('entry-price').value).toBe(market === 'btc' ? 90000 : '');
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

it.each([['index', '^GSPC'], ['commodity', 'GC=F'], ['jp', '7203.T'], ['eu', 'SAP.DE'],
  ['kr', '005930.KS'], ['kr', '247540.KQ'], ['crypto', 'ETH-USD'], ['crypto', 'SOL-USD'],
  ['macro', '^TNX'], ['macro', '^IRX'], ['macro', 'DX-Y.NYB'],
  ['fx', 'JPY=X'], ['fx', 'EUR=X'], ['fx', 'EURUSD=X'], ['fx', 'CNY=X'],
])('guards %s deep links and programmatic order submission, then restores trading', async (market, symbol) => {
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
  h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(h.fetchMock).toHaveBeenCalledWith('/api/trade/orders', expect.objectContaining({ body: expect.stringContaining('"market":"us"') }));
});

it.each(Object.entries(MARKET_LABELS))('filters %s benchmarks with badges and loads each K-line chart', async (group, label) => {
  const h = benchmarkHarness();
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options?: any) => url === '/api/market/benchmarks'
    ? { ok: true, status: 200, json: async () => BENCHMARKS.map(item => ({ ...item,
      marketLabel: MARKET_LABELS[item.group], quote: { symbol: item.symbol, market: item.market, price: 100 }, changePct: 1,
    })) } : original(url, options));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('benchmark-strip').children).toHaveLength(BENCHMARKS.length);
  expect(h.get('benchmark-filters').children.map(filter => filter.textContent)).toEqual(['全部', ...Object.values(MARKET_LABELS)]);
  const filter = h.get('benchmark-filters').children.find(item => item.dataset.group === group)!;
  filter.fire('click');
  expect(h.get('benchmark-filters').children.find(item => item.dataset.group === group)!.attributes['aria-pressed']).toBe('true');
  const definitions = BENCHMARKS.filter(item => item.group === group);
  expect(h.get('benchmark-strip').children).toHaveLength(definitions.length);
  for (const [index, definition] of definitions.entries()) {
    const card = h.get('benchmark-strip').children[index];
    expect(card.dataset).toMatchObject({ group, marketLabel: label });
    expect(card.attributes['aria-label']).toContain(label);
    expect(card.children).toHaveLength(4); // Keep the established card structure.
    card.fire('click'); await settleUI();
    expect(h.get('symbol').value).toBe(definition.symbol);
    expect(h.get('market').value).toBe(definition.market);
    for (const timeframe of ['1d', '1w', '1m']) {
      const control = new UIElement('button'); control.dataset.timeframe = timeframe;
      h.get('timeframes').fire('click', control); await settleUI();
      expect(h.fetchMock).toHaveBeenCalledWith('/api/market/candlesticks?' + new URLSearchParams({
        symbol: definition.symbol, market: definition.market, timeframe,
      }), expect.objectContaining({ method: 'GET' }));
    }
    expect(h.get('ticket-fields').disabled).toBe(definition.market !== 'btc');
    expect(h.get('benchmark-strip').children[index].attributes['aria-pressed']).toBe('true');
  }
  h.get('refresh').fire('click'); await settleUI();
  expect(h.get('benchmark-strip').children).toHaveLength(definitions.length);
  h.get('benchmark-filters').children[0].fire('click');
  expect(h.get('benchmark-strip').children).toHaveLength(BENCHMARKS.length);
  const subscriptions = h.sockets[0].send.mock.calls.map(([raw]: [string]) => JSON.parse(raw));
  expect(subscriptions.every((item: { market: string }) => ['us', 'hk', 'a', 'btc'].includes(item.market))).toBe(true);
  h.context.MarketAuth.clear();
  expect(h.get('benchmark-strip').children).toHaveLength(0);
  expect(h.get('benchmark-filters').children[0].attributes['aria-pressed']).toBe('true');
});

it('renders Chinese macro/FX labels, yield units, FX precision and a signed rate spread without changing card structure', async () => {
  const h = benchmarkHarness();
  const original = h.fetchMock.getMockImplementation()!;
  const values: Record<string, number> = { '^TNX': 4.256, '^IRX': 4.5, 'DX-Y.NYB': 104.123,
    'JPY=X': 150.1234, 'EUR=X': 0.9234, 'EURUSD=X': 1.083, 'CNY=X': 7.1234 };
  let spreadValue: number | null = -24.4;
  let missing = false;
  const snapshots = () => BENCHMARKS.filter(item => item.group === 'macro').map(item => ({ ...item,
    quote: missing ? null : { symbol: item.symbol, market: item.market, price: values[item.symbol] }, changePct: null,
    ...(item.symbol === '^TNX' ? { rateSpread: { label: '10Y-3M 美债利差', value: spreadValue, unit: 'bp' } } : {}),
  }));
  h.fetchMock.mockImplementation(async (url: string, options?: any) => url === '/api/market/benchmarks'
    ? { ok: true, status: 200, json: async () => snapshots() } : original(url, options));
  h.run('trade-app.js'); await settleUI();
  const filter = h.get('benchmark-filters').children.find(item => item.dataset.group === 'macro')!;
  expect(filter.textContent).toBe('宏观/汇率');
  filter.fire('click');
  const cards = h.get('benchmark-strip').children;
  expect(cards.map(card => card.children[0].textContent)).toEqual(['10Y美债', '13周美债', '美元指数', '美元/日元', '美元/欧元', '欧元/美元', '中美汇率(USD/CNY)']);
  expect(cards.map(card => card.children[2].textContent)).toEqual(['4.256%', '4.5%', '104.123', '150.1234', '0.9234', '1.083', '7.1234']);
  for (const card of cards) {
    expect(card.children).toHaveLength(4);
    expect(card.attributes['aria-label']).toContain('宏观/汇率');
    expect(card.attributes.title).toBeTruthy();
  }
  expect(h.get('macro-rate-spread').hidden).toBe(false);
  expect(h.get('macro-rate-spread').textContent).toContain('10Y-3M 美债利差：-24.4 bp');
  h.get('benchmark-filters').children.find(item => item.dataset.group === 'us')!.fire('click');
  expect(h.get('macro-rate-spread').hidden).toBe(true);
  filter.fire('click');
  spreadValue = 25;
  h.get('refresh').fire('click'); await settleUI();
  expect(h.get('macro-rate-spread').textContent).toContain('+25 bp');
  spreadValue = null; missing = true;
  h.get('refresh').fire('click'); await settleUI();
  expect(h.get('macro-rate-spread').textContent).toContain('10Y-3M 美债利差：—');
  expect(h.get('macro-rate-spread').textContent).not.toContain('null');
  expect(h.get('benchmark-strip').children.every(card => card.children[2].textContent === '—')).toBe(true);
  h.context.MarketAuth.clear();
  expect(h.get('macro-rate-spread').hidden).toBe(true);
  expect(h.get('macro-rate-spread').textContent).toBe('');
});

it.each([4.256, 0, -0.125])('formats a %s%% macro yield from chart metadata on a direct link', async value => {
  const h = benchmarkHarness('?' + new URLSearchParams({ market: 'macro', symbol: '^TNX' }));
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options?: any) => {
    const response = await original(url, options);
    if (!url.startsWith('/api/market/candlesticks?')) return response;
    const data = await response.json();
    return { ...response, json: async () => ({ ...data, quote: { ...data.quote, price: value },
      display: { unit: 'percent', precision: 3 } }) };
  });
  h.run('trade-app.js'); await settleUI();
  expect(h.get('quote-price').textContent).toBe(value + '%');
  expect(h.get('ticket-fields').disabled).toBe(true);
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

function preMarketHarness() {
  const h = notificationHarness(), original = h.fetchMock.getMockImplementation()!;
  const settings = { enabledMarkets: [] as string[], strategyPrompt: 'saved', hkPrompt: 'specific' };
  const report = { title: '港股盘前', benchmarksCount: 2, sections: [], generatedAt: '2026-12-18T00:00:00Z' };
  const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
  const unavailable = { ok: false, status: 503, json: async () => ({ error: '存储不可用' }) };
  const read = jest.fn(async () => ok(settings));
  const save = jest.fn(async (patch: object) => ok(Object.assign(settings, patch)));
  const send = jest.fn(async () => ok({ report, results: { email: { status: 'sent' } } }));
  h.context.crypto = { randomUUID: jest.fn(() => '00000000-0000-4000-8000-000000000123') };
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url === '/api/trade/pre-market/settings') return options.method === 'PUT' ? save(JSON.parse(options.body)) : read();
    if (url.startsWith('/api/trade/pre-market/report?')) return ok(report);
    if (url === '/api/trade/pre-market/push') return send();
    return original(url, options);
  });
  return { ...h, settings, read, save, send, ok, report, unavailable };
}

it('P05 protects drafts on failed pre-market reads and confirms a lost PUT response by reading back the edited fields', async () => {
  const h = preMarketHarness();
  h.read.mockResolvedValueOnce(h.unavailable);
  h.run('trade-app.js'); await settleUI();
  h.get('pre-market-open').fire('click'); await settleUI();
  expect(h.get('pre-market-save-settings').disabled).toBe(true);
  expect(h.get('pre-market-status').textContent).toContain('存储不可用');
  h.get('pre-market-save-settings').fire('click'); expect(h.save).not.toHaveBeenCalled();
  h.get('pre-market-refresh').fire('click'); await settleUI();
  expect(h.get('pre-market-enable-us').checked).toBe(false);
  h.get('pre-market-strategy-prompt').value = 'draft';
  h.save.mockResolvedValueOnce(h.unavailable);
  h.get('pre-market-save-settings').fire('click'); await settleUI();
  expect(h.get('pre-market-status').textContent).toContain('保留草稿');
  expect(h.get('pre-market-strategy-prompt').value).toBe('draft');
  expect(h.save).toHaveBeenCalledWith({ strategyPrompt: 'draft' });
  h.save.mockImplementationOnce(async patch => {
    Object.assign(h.settings, patch);
    throw new Error('response lost');
  });
  h.get('pre-market-save-settings').fire('click'); await settleUI();
  expect(h.get('pre-market-status').textContent).toContain('重新读取并确认');
  h.get('pre-market-enable-us').checked = true;
  h.get('pre-market-save-settings').fire('click'); await settleUI();
  expect(h.save).toHaveBeenLastCalledWith({ enabledMarkets: ['us'] });
  h.get('pre-market-enable-us').checked = false;
  h.get('pre-market-strategy-prompt').value = '';
  h.get('pre-market-save-settings').fire('click'); await settleUI();
  expect(h.save).toHaveBeenLastCalledWith({ enabledMarkets: [], strategyPrompt: '' });
  expect(h.settings.hkPrompt).toBe('specific');
  expect(h.fetchMock).toHaveBeenCalledWith('/api/trade/pre-market/settings',
    expect.objectContaining({ method: 'PUT', signal: expect.any(AbortSignal) }));
});

it('P07/P10 previews disabled automatic markets without sending and reuses a manual request ID after an uncertain response', async () => {
  const h = preMarketHarness();
  h.run('trade-app.js'); await settleUI();
  h.get('pre-market-open').fire('click'); await settleUI();
  expect(h.fetchMock).toHaveBeenCalledWith('/api/trade/pre-market/report?market=hk', expect.objectContaining({ method: 'GET' }));
  expect(h.send).not.toHaveBeenCalled();
  expect(h.get('pre-market-push').disabled).toBe(false);
  h.send.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce(h.ok({
    report: h.report, results: { email: { status: 'unknown' } },
  }));
  h.get('pre-market-push').fire('click'); h.get('pre-market-push').fire('click'); await settleUI();
  expect(h.send).toHaveBeenCalledTimes(1);
  h.get('pre-market-push').fire('click'); await settleUI();
  expect(h.get('pre-market-status').textContent).toContain('结果待核对');
  expect(h.context.crypto.randomUUID).toHaveBeenCalledTimes(1);
  const bodies = h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/pre-market/push')
    .map(([, options]) => JSON.parse(options.body));
  expect(bodies).toEqual(Array(2).fill({ market: 'hk', requestId: '00000000-0000-4000-8000-000000000123' }));
  expect(h.save).not.toHaveBeenCalled();
});

const dailyReviewFixture = {
  generatedAt: '2026-12-10T00:00:00.000Z', title: '每日市场复盘 · 2026-12-10', benchmarksCount: 20,
  sections: ['全球大盘', '大宗商品', '美元与美债', '主要汇率', '重点快讯摘要'].map(title => ({ title,
    items: [title === '重点快讯摘要' ? '<img src=x onerror=alert(1)>' : title + '行情摘要'] })),
};
function dailyReviewHarness() {
  const h = notificationHarness(), original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url === '/api/trade/market-review' || url === '/api/trade/market-review/push') return {
      ok: true, status: 200, json: async () => options.method === 'POST'
        ? { review: dailyReviewFixture, results: { bark: { status: 'sent' }, email: { status: 'failed' }, discord: { status: 'skipped' } } }
        : dailyReviewFixture,
    };
    return original(url, options);
  });
  return h;
}

it('opens the daily review modal, safely renders all sections and pushes once with channel results', async () => {
  const html = readFileSync(path.join(root, 'public/trade.html'), 'utf8');
  expect(html.slice(html.indexOf('<section class="benchmarks"'), html.indexOf('id="benchmarks-content"'))).toContain('id="daily-review-open"');
  expect(html).toContain('<dialog id="daily-review-modal" class="management-modal" aria-labelledby="daily-review-title">');
  const h = dailyReviewHarness(); h.run('trade-app.js'); await settleUI();
  expect(h.get('daily-review-open').disabled).toBe(false);
  h.get('daily-review-open').fire('click');
  expect(h.get('daily-review-modal').open).toBe(true); expect(h.get('daily-review-push').disabled).toBe(true);
  await settleUI();
  const content = h.get('daily-review-sections');
  expect(content.children).toHaveLength(5);
  for (const section of dailyReviewFixture.sections) expect(content.textContent).toContain(section.title);
  expect(content.textContent).toContain('<img src=x onerror=alert(1)>'); expect(content.innerHTML).toBe('');
  expect(h.get('daily-review-generated').textContent).toContain('20');
  expect(h.get('daily-review-push').disabled).toBe(false);
  h.get('daily-review-push').fire('click'); h.get('daily-review-push').fire('click');
  await settleUI();
  expect(h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/market-review/push')).toHaveLength(1);
  expect(h.fetchMock).toHaveBeenCalledWith('/api/trade/market-review/push', expect.objectContaining({ method: 'POST', body: '{}' }));
  expect(h.get('daily-review-status').textContent).toBe('bark：已发送 · email：失败 · discord：已跳过');
  h.get('daily-review-close').fire('click'); expect(h.get('daily-review-modal').open).toBe(false);
  expect(content.children).toHaveLength(0);
});

it('loads daily review enabled by default and saves an explicit opt-out with other preferences intact', async () => {
  const h = notificationHarness(); h.run('trade-app.js'); await settleUI();
  h.get('notification-settings-open').fire('click'); await settleUI();
  expect(h.get('notification-event-daily_review').checked).toBe(true);
  h.get('notification-event-daily_review').checked = false;
  h.get('notification-settings-form').fire('submit'); await settleUI();
  const put = h.fetchMock.mock.calls.find(([url, options]) => url.endsWith('/notifications/settings') && options.method === 'PUT')!;
  expect(JSON.parse(put[1].body).notificationPreferences).toMatchObject({ events: { daily_review: false, news: false, protection: true }, minUrgency: 'high', bark: { group: 'Trades' } });
});

it('reports review fetch failures and supports closing and retrying', async () => {
  const h = dailyReviewHarness(); h.run('trade-app.js'); await settleUI();
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'Review unavailable' }) });
  h.get('daily-review-open').fire('click'); await settleUI();
  expect(h.get('daily-review-status').textContent).toContain('Review unavailable');
  expect(h.get('daily-review-push').disabled).toBe(true);
  h.get('daily-review-close').fire('click'); h.get('daily-review-open').fire('click'); await settleUI();
  expect(h.get('daily-review-push').disabled).toBe(false);
});

it.each(['load', 'push'] as const)('clears private review data on logout and ignores late %s responses', async phase => {
  const h = dailyReviewHarness(); h.run('trade-app.js'); await settleUI();
  if (phase === 'push') { h.get('daily-review-open').fire('click'); await settleUI(); }
  let finish!: (response: any) => void;
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/market-review' + (phase === 'push' ? '/push' : '')
    ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  h.get(phase === 'push' ? 'daily-review-push' : 'daily-review-open').fire('click'); await settleUI();
  h.context.MarketAuth.clear();
  finish({ ok: true, status: 200, json: async () => phase === 'push' ? { review: dailyReviewFixture, results: { bark: { status: 'sent' } } } : dailyReviewFixture });
  await settleUI();
  expect(h.get('daily-review-modal').open).toBe(false);
  expect(h.get('daily-review-open').disabled).toBe(true);
  expect(h.get('daily-review-sections').children).toHaveLength(0);
  expect(h.get('daily-review-status').textContent).toBe('');
});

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
  for (const event of ['news', 'signal', 'order', 'protection', 'daily_review']) expect(html).toContain(`id="notification-event-${event}" type="checkbox"`);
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
    notificationPreferences: { minUrgency: 'high', bark: { group: 'Trades' }, events: { news: false, signal: true, order: false, protection: true, daily_review: true, pre_market: true } },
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

it('exchanges email identity, shares storage, attaches bearer auth, and clears on 401 even without JSON', async () => {
  const h = uiHarness('', { mp_trade_jwt: 'old-token', mp_admin_token: 'old-admin' });
  const auth = h.context.MarketAuth;
  expect(auth.getToken()).toBe('old-token');
  expect([...h.storage.keys()]).toEqual(['mp_auth_token']);
  auth.mount(h.get('auth-form'));
  h.fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ token: 'new-token', role: 'user' }) });
  h.get('auth-form').querySelector('[name="email"]')!.value = '  Neozheng2336@GMAIL.com  ';
  await h.get('auth-form').fire('submit');
  expect(h.fetchMock.mock.calls[0]).toEqual(['/api/auth/token', expect.objectContaining({ method: 'POST', body: JSON.stringify({ email: 'neozheng2336@gmail.com' }) })]);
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

it('uses the admin token endpoint for dashboard email login', async () => {
  const h = uiHarness();
  h.context.MarketAuth.mount(h.get('auth-form'), { admin: true });
  h.fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ token: 'admin-token', role: 'admin' }) });
  h.get('auth-form').querySelector('[name="email"]')!.value = ' Neozheng2336@GMAIL.com ';
  await h.get('auth-form').fire('submit');
  expect(h.fetchMock).toHaveBeenCalledWith('/api/admin/token', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ email: 'neozheng2336@gmail.com' }),
  }));
  expect(h.context.MarketAuth.getToken()).toBe('admin-token');
  expect(readFileSync(path.join(root, 'public/dashboard.html'), 'utf8'))
    .toContain("MarketAuth.mount(document.getElementById('auth-form'), { admin: true })");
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

it('filters historical and live commentary immediately and restores it without another request', async () => {
  const html = readFileSync(path.join(root, 'public/trade.html'), 'utf8');
  expect(html).toMatch(/id="news-filter-commentary"[^>]*checked/);
  expect(html.indexOf('/js/news-quality-filter.js')).toBeLessThan(html.indexOf('/js/trade-app.js'));
  const h = uiHarness('', { mp_auth_token: 'user-token' });
  const historical = [
    { id: 'ordinary', title: 'Company appoints new chief executive' },
    { id: 'explainer', title: '为什么美联储历来独立于白宫 - WRAL' },
    { id: 'translated', title: '甲骨文股价上涨', content: '原始标题: Oracle stock... Analysts say... MarketWatch' },
    { id: 'pr', title: 'Allspring, Bessemer Trust commit to AI' },
    { id: 'deal', title: 'Canada Claims $11 Billion Value in G-7-Backed Critical Minerals Deal' },
  ];
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200,
    json: async () => url === '/api/trade/overview' ? { recentNews: historical } : {},
  }));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('news-feed').children).toHaveLength(1);
  expect(h.get('news-feed').textContent).toContain('Canada Claims');
  const requests = h.fetchMock.mock.calls.length;
  h.get('news-filter-commentary').checked = false;
  h.get('news-filter-commentary').fire('change');
  for (const item of historical) expect(h.get('news-feed').textContent).toContain(item.title);
  h.get('news-filter-commentary').checked = true;
  h.get('news-filter-commentary').fire('change');
  expect(h.get('news-feed').children).toHaveLength(1);
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'news', data: { newsItem: { id: 'live-opinion', title: 'Why Fed policy matters' } } }) });
  expect(h.get('news-feed').textContent).not.toContain('Why Fed');
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'news', data: { newsItem: { id: 'live-earnings', title: 'Apple raises earnings guidance' } } }) });
  expect(h.get('news-feed').textContent).toContain('Apple raises earnings');
  h.get('news-filter-commentary').checked = false;
  h.get('news-filter-commentary').fire('change');
  expect(h.get('news-feed').textContent).toContain('Why Fed');
  expect(h.fetchMock.mock.calls).toHaveLength(requests);
});

it('shows a useful empty state when all historical news is filtered', async () => {
  const h = uiHarness('', { mp_auth_token: 'user-token' });
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200,
    json: async () => url === '/api/trade/overview' ? { recentNews: [{ id: 'opinion', title: 'Opinion: Fed policy' }] } : {},
  }));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('news-feed').textContent).toBe('暂无高信号资讯');
  h.get('news-filter-commentary').checked = false;
  h.get('news-filter-commentary').fire('change');
  expect(h.get('news-feed').textContent).toContain('Opinion: Fed policy');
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
  h.get('news-filter-commentary').checked = false; h.get('news-filter-commentary').fire('change');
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
  expect(h.get('active-orders').textContent).toContain('委托失败');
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
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200, json: async () => url === '/api/trade/overview' ? overview : url.startsWith('/api/admin/dashboard/signals') ? [signal] : url === '/api/trade/orders/preview' ? { previewToken: 'admin-preview' } : { candlesticks: [], quote: { market: 'us', symbol: 'AAPL', price: 100 } } }));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('ticket-context').textContent).toContain('直接下单');
  expect(h.get('stop-loss').value).toBe(97);
  expect(h.get('take-profit').value).toBe(110);
  expect(h.get('confirm-delivery').hidden).toBe(true);
  h.get('order-form').fire('submit'); await settleUI();
  h.get('order-confirm-submit').fire('click'); await settleUI();
  const calls = h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/orders');
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0][1].body)).toMatchObject({ market: 'us', symbol: 'AAPL', direction: 'buy', positionPct: 5, stopLossPrice: 97, takeProfitPrice: 110 });
});

function managementHarness(watches: any[] = [{ id: 'watch-1', symbol: '00700', market: 'hk', quote: { symbol: '00700', market: 'hk', price: 400 }, changePct: 2 }]) {
  const h = uiHarness('', { mp_auth_token: 'g4b-user' });
  let rules: any[] = [];
  let manual: any[] = [];
  let broker = { connected: false, source: 'none', maskedAppKey: null as string | null, orderMode: 'B' };
  let risk: any = { riskPreference: 'balanced', customSinglePositionLimit: null, customTotalPositionLimit: 70, customSingleOrderLimit: 10, maxDailyLossPct: 4, defaultStopLossPct: 3, defaultTakeProfitPct: 9, maxOpenPositions: 8, riskLimits: { singlePositionLimit: 20 } };
  const analysis: any = { symbol: 'AAPL', market: 'us', timeframe: '1d', candlesticks: [], quote: { symbol: 'AAPL', market: 'us', price: 100 }, technicalSignal: { score: 82, bias: 'bullish', action: 'buy', reasons: ['<img src=x onerror=alert(1)>', 'MA20 上方'], suggestedEntryPrice: 100, suggestedStopLossPrice: 96, suggestedTakeProfitPrice: 112, chartMarkers: [] }, rsi: { latest: { value: 58 } }, bollinger: { latest: { lower: 95, middle: 100, upper: 105 } }, aiSynthesis: { status: 'completed', summary: '趋势向上，留意回撤' } };
  h.fetchMock.mockImplementation(async (url: string, options: any = {}) => {
    const method = options.method || 'GET', body = options.body ? JSON.parse(options.body) : undefined;
    let data: any = {};
    let status = 200;
    if (url === '/api/trade/overview') data = { accountSnapshot: {}, recentNews: [], signals: [], orders: [], protections: [], deliveries: [] };
    else if (url === '/api/market/benchmarks') data = [];
    else if (url.startsWith('/api/market/candlesticks')) data = { candlesticks: [] };
    else if (url === '/api/market/watchlist') {
      if (method === 'POST') watches.push({ ...body, id: 'watch-2' });
      data = method === 'POST' ? watches.at(-1) : watches;
    } else if (url.startsWith('/api/market/watchlist/')) { watches = watches.filter(row => !url.endsWith(row.id)); status = 204; }
    else if (url === '/api/market/news/refresh') data = { persistedCount: 2, cooldown: false, retryAfterMs: 15000, recentNews: [{ id: 'fast-news', title: '刚刚抓取的新闻：美联储宣布降息', market: 'us', symbols: ['AAPL'] }] };
    else if (url === '/api/market/analyze') data = analysis;
    else if (url === '/api/account/broker/longbridge') {
      if (method === 'POST') broker = { connected: true, source: 'user', maskedAppKey: '****1234', orderMode: body.orderMode };
      if (method === 'DELETE') broker = { connected: false, source: 'none', maskedAppKey: null, orderMode: 'B' };
      data = broker;
    } else if (url === '/api/account/summary') data = { brokerStatus: broker, accountSnapshot: { source: 'live', fetchedAt: '2026-12-06', positions: broker.connected ? [{ symbol: 'AAPL.US', currency: 'USD', quantity: 5, costPrice: 95, currentPrice: 100, unrealizedPnl: 25, positionPct: 12 }] : [] }, manualPositions: manual };
    else if (url === '/api/account/manual-positions') { manual = [{ ...body, id: 'manual-1' }]; data = manual[0]; }
    else if (url.startsWith('/api/account/manual-positions/')) { manual = []; status = 204; }
    else if (url === '/api/account/risk') { if (method === 'PUT') risk = { ...risk, ...body }; data = risk; }
    else if (url === '/api/rules') {
      if (method === 'POST') rules.push({ ...body, id: 'rule-1', enabled: true });
      data = method === 'POST' ? rules.at(-1) : rules;
    } else if (url === '/api/rules/evaluate-all') data = { results: rules.map(rule => ({ ruleId: rule.id, status: 'not_matched' })) };
    else if (url.endsWith('/evaluate')) data = { ruleId: 'rule-1', status: 'signal_created' };
    else if (url.startsWith('/api/rules/')) {
      if (method === 'PUT') rules = rules.map(rule => ({ ...rule, ...body }));
      if (method === 'DELETE') { rules = []; status = 204; }
    }
    return { ok: true, status, json: async () => { if (status === 204) throw new Error('no body'); return data; } };
  });
  return { ...h, analysis };
}
const descendants = (host: UIElement): UIElement[] => host.children.flatMap(child => [child, ...descendants(child)]);
function clickAction(h: ReturnType<typeof uiHarness>, host: string, action: string) {
  const target = descendants(h.get(host)).find(child => child.dataset.action === action);
  expect(target).toBeDefined(); target!.fire('click');
}
const requestBody = (h: ReturnType<typeof uiHarness>, url: string, method: string) => JSON.parse(h.fetchMock.mock.calls.find(([path, options]) => path === url && options.method === method)![1].body);

function confirmationHarness(preview: any = { previewToken: 'test-preview' }) {
  const h = benchmarkHarness();
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url === '/api/trade/orders/preview') return { ok: true, status: 200, json: async () => preview };
    if (url === '/api/trade/orders') return { ok: true, status: 200, json: async () => ({ id: 'confirmed-order', status: 'submitted', ...JSON.parse(options.body) }) };
    return original(url, options);
  });
  return h;
}
const placedOrders = (h: ReturnType<typeof uiHarness>) => h.fetchMock.mock.calls.filter(([url, options]) => url === '/api/trade/orders' && options.method === 'POST');

it('requires preview and explicit confirmation, discards canceled previews and submits the captured ticket once', async () => {
  const h = confirmationHarness({ previewToken: 'preview-1', quantity: 20, referencePrice: 100, estimatedNotional: 2000, lotSize: 10,
    riskCheck: { status: 'pass', gates: Array.from({ length: 5 }, (_, i) => ({ label: '检查 ' + i, status: 'pass' })) } });
  h.run('trade-app.js'); await settleUI();
  h.get('size-mode').value = 'quantity'; h.get('order-size').value = '23'; h.get('entry-price').value = '100';
  h.get('order-form').fire('submit'); h.get('order-form').fire('submit'); await settleUI();
  expect(requestBody(h, '/api/trade/orders/preview', 'POST')).toEqual({ broker: 'longbridge', orderType: 'LO', symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 23, entryPrice: 100 });
  expect(h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/orders/preview')).toHaveLength(1);
  expect(h.get('order-confirm-modal').open).toBe(true);
  expect(h.get('order-confirm-details').textContent).toContain('longbridge');
  expect(h.get('order-confirm-details').textContent).toContain('2,000');
  expect(h.get('order-confirm-details').textContent).toContain('20');
  expect(h.get('order-confirm-lot-note').textContent).toContain('每手 10');
  expect(h.get('order-confirm-risk-gates').children).toHaveLength(5);
  expect(h.get('order-confirm-risk-gates').textContent).toContain('通过');
  expect(placedOrders(h)).toHaveLength(0);
  h.get('order-confirm-cancel').fire('click'); h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(h.get('order-confirm-modal').open).toBe(false); expect(placedOrders(h)).toHaveLength(0);
  h.get('order-form').fire('submit'); await settleUI();
  h.get('order-size').value = '99'; h.get('direction').value = 'sell';
  h.get('order-confirm-submit').fire('click'); h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(placedOrders(h)).toHaveLength(1);
  expect(requestBody(h, '/api/trade/orders', 'POST')).toEqual({ broker: 'longbridge', orderType: 'LO', symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 23, entryPrice: 100, confirmed: true, previewToken: 'preview-1' });
  expect(h.get('order-confirm-modal').open).toBe(false);
});

it('renders partial previews with client values and unknown gates, and treats Escape as cancellation', async () => {
  const h = confirmationHarness({ previewToken: 'partial' }); h.run('trade-app.js'); await settleUI();
  h.get('size-mode').value = 'quantity'; h.get('order-size').value = '7';
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.get('order-confirm-details').textContent).toContain('AAPL');
  expect(h.get('order-confirm-details').textContent).toContain('105');
  expect(h.get('order-confirm-details').textContent).toContain('735');
  expect(h.get('order-confirm-risk-gates').children.every(gate => gate.textContent.includes('未提供'))).toBe(true);
  h.get('order-confirm-modal').fire('cancel'); h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(placedOrders(h)).toHaveLength(0);
});

it('prevents blocked confirmations and shows preview and submission failures without automatic retries', async () => {
  const h = confirmationHarness({ previewToken: 'blocked', riskCheck: { status: 'blocked', blockReasons: ['资金不足'] } }); h.run('trade-app.js'); await settleUI();
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.get('order-confirm-submit').disabled).toBe(true);
  expect(h.get('order-confirm-status').textContent).toContain('资金不足');
  h.get('order-confirm-submit').fire('click'); await settleUI(); expect(placedOrders(h)).toHaveLength(0);
  h.get('order-confirm-cancel').fire('click');
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/orders/preview'
    ? { ok: false, status: 503, json: async () => ({ error: '预览不可用' }) } : original(url, options));
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.get('notice').textContent).toContain('预览不可用'); expect(h.get('order-confirm-modal').open).toBe(false);
  expect(placedOrders(h)).toHaveLength(0);
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/orders/preview'
    ? { ok: true, status: 200, json: async () => ({ previewToken: 'expired' }) } : url === '/api/trade/orders'
      ? { ok: false, status: 409, json: async () => ({ error: '预览已过期' }) } : original(url, options));
  h.get('order-form').fire('submit'); await settleUI(); h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(h.get('order-confirm-status').textContent).toContain('预览已过期');
  expect(h.get('order-confirm-modal').open).toBe(true); expect(placedOrders(h)).toHaveLength(1);
});

it('discards previews that complete after logout and clears an open confirmation on logout', async () => {
  const h = confirmationHarness(); h.run('trade-app.js'); await settleUI();
  h.get('order-form').fire('submit'); await settleUI();
  h.context.MarketAuth.clear(); h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(h.get('order-confirm-modal').open).toBe(false); expect(placedOrders(h)).toHaveLength(0);
  const late = confirmationHarness(); const original = late.fetchMock.getMockImplementation()!;
  let finish!: (value: any) => void;
  late.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/orders/preview' ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  late.run('trade-app.js'); await settleUI(); late.get('order-form').fire('submit'); await settleUI();
  late.context.MarketAuth.clear(); finish({ ok: true, status: 200, json: async () => ({ previewToken: 'late' }) }); await settleUI();
  expect(late.get('order-confirm-modal').open).toBe(false); expect(placedOrders(late)).toHaveLength(0);
});

function backtestHarness() {
  const h = benchmarkHarness(), original = h.fetchMock.getMockImplementation()!;
  const trades = [{ entryTime: 1704067200, exitTime: 1704153600, entryPrice: 100, exitPrice: 110 }];
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/quant/backtest'
    ? { ok: true, status: 200, json: async () => ({ metrics: { totalReturnPct: 12.5, winRatePct: 60, maxDrawdownPct: 4.2,
      sharpeRatio: 1.8, benchmarkReturnPct: 8.1, alphaPct: 4.4, annualizedReturnPct: 15.6, tradeCount: 10 }, trades }) }
    : original(url, options));
  return { ...h, trades };
}

it.each(['AND', 'OR'])('runs a %s quant backtest, renders metrics and plots simulated trades', async mode => {
  const h = backtestHarness(); h.run('trade-app.js'); await settleUI();
  h.get('risk-modal').showModal(); h.get('quant-condition-macd').checked = true; h.get('quant-backtest-mode').value = mode;
  h.get('quant-initial-capital').value = '100000'; h.get('quant-stop-loss').value = '2.5'; h.get('quant-take-profit').value = '10';
  expect(h.get('quant-backtest-plot').disabled).toBe(true);
  h.get('quant-backtest-run').fire('click'); h.get('quant-backtest-run').fire('click'); await settleUI();
  expect(requestBody(h, '/api/trade/quant/backtest', 'POST')).toEqual({ symbol: 'AAPL', market: 'us', timeframe: '1d',
    strategy: { operator: mode, conditions: [{ type: 'ema_cross', direction: 'golden' }, { type: 'macd_cross', direction: 'golden' }] },
    commissionBps: 5, slippageBps: 5, initialCapital: 100000, stopLossPct: 2.5, takeProfitPct: 10 });
  expect(h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/quant/backtest')).toHaveLength(1);
  for (const metric of ['12.5%', '60%', '4.2%', '夏普比率', '1.8', '基准收益率', '8.1%', '超额收益 Alpha', '4.4%', '15.6%', '10']) expect(h.get('quant-backtest-results').textContent).toContain(metric);
  expect(h.get('quant-backtest-plot').disabled).toBe(false);
  h.get('quant-backtest-plot').fire('click');
  expect(h.chart.setBacktestTrades).toHaveBeenLastCalledWith(h.trades);
  expect(h.chart.setMarkerVisibility).toHaveBeenLastCalledWith(true);
  expect(h.get('show-markers').checked).toBe(true); expect(h.get('risk-modal').open).toBe(false);
  expect(h.get('notice').textContent).toContain('回测买卖点');
  h.get('symbol').value = 'TSLA'; h.get('market').value = 'us'; h.get('symbol-form').fire('submit'); await settleUI();
  expect(h.get('quant-backtest-plot').disabled).toBe(true); expect(h.get('quant-backtest-results').textContent).toBe('');
  expect(h.chart.setBacktestTrades).toHaveBeenLastCalledWith([]);
});

it('validates backtest inputs, reports failures and ignores results after logout', async () => {
  const h = backtestHarness(); h.run('trade-app.js'); await settleUI();
  h.get('quant-condition-ema').checked = false; h.get('quant-backtest-run').fire('click'); await settleUI();
  expect(h.get('quant-backtest-status').textContent).toContain('请选择策略条件');
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/trade/quant/backtest')).toBe(false);
  h.get('quant-condition-ema').checked = true;
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/quant/backtest'
    ? { ok: false, status: 503, json: async () => ({ error: '历史行情不可用' }) } : original(url, options));
  h.get('quant-backtest-run').fire('click'); await settleUI();
  expect(h.get('quant-backtest-status').textContent).toContain('历史行情不可用'); expect(h.get('quant-backtest-plot').disabled).toBe(true);
  let finish!: (value: any) => void;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/quant/backtest' ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  h.get('quant-backtest-run').fire('click'); await settleUI(); h.context.MarketAuth.clear();
  finish({ ok: true, status: 200, json: async () => ({ totalReturnPct: 99, trades: [] }) }); await settleUI();
  expect(h.get('quant-backtest-results').textContent).toBe(''); expect(h.get('quant-backtest-plot').disabled).toBe(true);
});

it('sends explicit zero costs and omits disabled stops/targets in the API strategy format', async () => {
  const h = backtestHarness(); h.run('trade-app.js'); await settleUI();
  h.get('quant-commission-bps').value = '0'; h.get('quant-slippage-bps').value = '0';
  h.get('quant-stop-loss').value = '0'; h.get('quant-take-profit').value = '0';
  h.get('quant-backtest-run').fire('click'); await settleUI();
  const body = requestBody(h, '/api/trade/quant/backtest', 'POST');
  expect(body).toMatchObject({ commissionBps: 0, slippageBps: 0, strategy: { conditions: [{ type: 'ema_cross', direction: 'golden' }] } });
  expect(body).not.toHaveProperty('stopLossPct'); expect(body).not.toHaveProperty('takeProfitPct');
});

function scanHarness(results: any[] = [
  { symbol: 'AAPL.US', market: 'us', status: 'signal', signals: [{ side: 'entry' }], notifications: { bark: { status: 'sent' } } },
  { symbol: '700.HK', market: 'hk', status: 'signal', signals: [{ side: 'exit' }] },
  { symbol: '<img onerror=alert(1)>', market: 'us', status: 'error', signals: [], error: 'Market data unavailable' },
  { symbol: 'MSFT.US', market: 'us', status: 'no_signal', signals: [] },
]) {
  const h = backtestHarness(), original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/quant/scan'
    ? { ok: true, status: 200, json: async () => ({ signalOnly: true, scannedCount: results.length, signalCount: 2, results }) }
    : original(url, options));
  return h;
}

it.each(['AND', 'OR'])('scans the watchlist using %s conditions and renders signal-only results safely', async operator => {
  const h = scanHarness(); h.run('trade-app.js'); await settleUI();
  h.get('quant-backtest-mode').value = operator; h.get('quant-condition-boll').checked = true;
  h.get('quant-scan-run').fire('click'); h.get('quant-scan-run').fire('click'); await settleUI();
  expect(requestBody(h, '/api/trade/quant/scan', 'POST')).toEqual({ timeframe: '1d', strategy: { operator,
    conditions: [{ type: 'ema_cross', direction: 'golden' }, { type: 'boll_breakout', band: 'upper', operator: 'cross_above' }] } });
  expect(h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/quant/scan')).toHaveLength(1);
  const host = h.get('quant-scan-results');
  for (const text of ['AAPL.US', '入场信号', '700.HK', '退出信号', '需手动确认', '无新信号', 'bark: sent', '<img onerror=alert(1)>']) expect(host.textContent).toContain(text);
  expect(host.innerHTML).toBe('');
  expect(h.get('quant-scan-status').textContent).toContain('不会自动下单');
  expect(h.get('quant-scan-run').disabled).toBe(false);
  expect(h.fetchMock.mock.calls.some(([url]) => /\/api\/trade\/orders/.test(url))).toBe(false);
  expect(h.context.confirm).not.toHaveBeenCalled();
  h.context.MarketAuth.clear();
  expect(h.get('quant-scan-results').textContent).toBe('');
  expect(h.get('quant-scan-run').disabled).toBe(true);
  h.get('quant-scan-run').fire('click'); await settleUI();
  expect(h.fetchMock.mock.calls.filter(([url]) => url === '/api/trade/quant/scan')).toHaveLength(1);
});

it('handles an empty scan and validates selected strategy before requesting', async () => {
  const h = scanHarness([]); h.run('trade-app.js'); await settleUI();
  h.get('quant-condition-ema').checked = false; h.get('quant-scan-run').fire('click'); await settleUI();
  expect(h.get('quant-scan-status').textContent).toContain('请选择策略条件');
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/trade/quant/scan')).toBe(false);
  h.get('quant-condition-ema').checked = true; h.get('quant-scan-run').fire('click'); await settleUI();
  expect(h.get('quant-scan-status').textContent).toContain('自选股为空');
});

it('reports scan failures, prevents conflicting operations, and discards a late scan after logout', async () => {
  const h = scanHarness(), original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/quant/scan'
    ? { ok: false, status: 503, json: async () => ({ error: 'Scanner unavailable' }) } : original(url, options));
  h.run('trade-app.js'); await settleUI();
  h.get('quant-scan-run').fire('click'); await settleUI();
  expect(h.get('quant-scan-status').textContent).toContain('Scanner unavailable');
  expect(h.get('quant-scan-run').disabled).toBe(false);
  let finish!: (value: any) => void;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/quant/scan'
    ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  h.get('quant-scan-run').fire('click'); await settleUI();
  expect(h.get('quant-scan-run').disabled).toBe(true);
  expect(h.get('quant-backtest-fields').disabled).toBe(true);
  h.get('quant-backtest-run').fire('click'); await settleUI();
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/trade/quant/backtest')).toBe(false);
  h.context.MarketAuth.clear();
  finish({ ok: true, status: 200, json: async () => ({ results: [{ symbol: 'LATE', status: 'signal', signals: [] }] }) });
  await settleUI();
  expect(h.get('quant-scan-results').textContent).toBe('');
  expect(h.get('quant-scan-status').textContent).toBe('');
  expect(h.get('quant-scan-run').disabled).toBe(true);
});

it('merges sorted backtest markers with existing activity and technical markers and clears them on symbol reset', () => {
  const h = chartHarness();
  const start = 1704067200;
  const bars = [0, 1, 2].map(i => ({ timestamp: start + i * 86400, open: 100, high: 110, low: 90, close: 105 }));
  const data = { candlesticks: bars, technicalSignal: { chartMarkers: [{ timestamp: start, action: 'buy' }] } };
  h.chart.setData(data);
  h.chart.setActivity([{ createdAt: new Date(start * 1000).toISOString(), direction: 'buy', status: 'filled' }], []);
  h.chart.setBacktestTrades([{ entryTime: start + 86400 + 60, exitTime: (start + 172800) * 1000 },
    { time: new Date(start * 1000).toISOString(), side: 'buy' }, { time: 'bad date', side: 'sell' }, { timestamp: start - 1, action: 'buy' }]);
  const markers = h.candles.setMarkers.mock.calls.at(-1)![0];
  expect(markers.map((marker: any) => marker.text)).toEqual(['tech_buy', '回测买入', '买入', '回测买入', '回测卖出']);
  expect(markers.map((marker: any) => marker.time)).toEqual([start, start, start, start + 86400, start + 172800]);
  h.chart.setMarkerVisibility(false); expect(h.candles.setMarkers).toHaveBeenLastCalledWith([]);
  h.chart.setMarkerVisibility(true); expect(h.candles.setMarkers).toHaveBeenLastCalledWith(markers);
  h.chart.setData(data); expect(h.candles.setMarkers).toHaveBeenLastCalledWith(markers);
  h.chart.clear(); h.chart.setData({ candlesticks: bars }); expect(h.candles.setMarkers).toHaveBeenLastCalledWith([]);
});

const legacyAccount = { broker: 'longbridge', totalAssets: 1000, availableCash: 400, totalPositionPct: 60, currency: 'USD', source: 'cache', fetchedAt: '2026-12-06' };
const multiAccountSummary = () => ({
  accountSnapshot: legacyAccount,
  aggregatedAccount: { totalAssets: 6000, availableCash: 2400, totalPositionPct: 60, currency: 'USD', source: 'live', fetchedAt: '2026-12-07', accounts: [
    { ...legacyAccount, cashByCurrency: { USD: 200, HKD: { availableCash: 1500 }, CNY: { amount: 300 } } },
    { broker: 'futu', totalAssets: 2000, availableCash: 800, currency: 'HKD', cashByCurrency: [{ currency: 'HKD', availableCash: 700 }, { currency: 'USD', amount: 100 }] },
  ] },
  brokerStatus: { connected: true }, futuStatus: { connected: false, oauthNeedsReauth: true }, binanceStatus: { connected: true },
  binanceSnapshot: { broker: 'binance', totalAssets: 3000, availableCash: 1200, currency: 'USDT', cashByCurrency: { USDT: 1200, BTC: { balance: 0.00001234 } } },
});
function multiAccountHarness(summary: any = multiAccountSummary(), initial: Record<string, string> = {}) {
  const h = benchmarkHarness('', { mp_auth_token: 'accounts-user', ...initial });
  const original = h.fetchMock.getMockImplementation()!;
  const signal = { id: 'account-signal', symbol: 'AAPL', market: 'us', direction: 'long', status: 'active', entryPrice: 100 };
  h.fetchMock.mockImplementation(async (url: string, options: any = {}) => {
    let data: any;
    if (url === '/api/account/summary') {
      if (summary instanceof Error) return { ok: false, status: 503, json: async () => ({ error: summary.message }) };
      data = summary;
    } else if (url === '/api/trade/overview') data = { accountSnapshot: legacyAccount, signals: [signal], deliveries: [{ id: 'account-delivery', signalId: signal.id, status: 'pending' }], orders: [], protections: [], recentNews: [] };
    else if (url.startsWith('/api/account/broker/') && !url.endsWith('/start')) data = url.endsWith('/futu') ? summary.futuStatus || {} : url.endsWith('/binance') ? summary.binanceStatus || {} : summary.brokerStatus || {};
    else if (url === '/api/trade/orders' || url.endsWith('/adjust') || url.endsWith('/confirm')) data = { id: 'account-order', symbol: 'AAPL', market: 'us', direction: 'buy', status: 'submitted', ...JSON.parse(options.body) };
    else return original(url, options);
    return { ok: true, status: 200, json: async () => data };
  });
  return { ...h, setSummary(value: any) { summary = value; } };
}
const brokerCard = (h: ReturnType<typeof uiHarness>, broker: string) => h.get('broker-account-cards').children.find(card => card.dataset.broker === broker)!;

it('preserves account IDs and adds multi-account management, breakdown and trading broker controls', () => {
  const html = readFileSync(path.join(root, 'public/trade.html'), 'utf8');
  expect(html).toMatch(/id="broker-open"[^>]*>💼 多账户管理<\/button>/);
  for (const id of ['net-assets', 'available-cash', 'position-pct', 'ws-status', 'account-source', 'broker-accounts-breakdown', 'active-trading-broker', 'order-active-broker']) {
    expect([...html.matchAll(new RegExp(`id="${id}"`, 'g'))]).toHaveLength(1);
  }
  expect(html).toMatch(/<select id="active-trading-broker"[^>]*>.*value="longbridge".*value="futu".*value="binance"/);
  expect(html.indexOf('id="broker-accounts-breakdown"')).toBeGreaterThan(html.indexOf('id="account-source"'));
  expect(html.indexOf('id="broker-accounts-breakdown"')).toBeGreaterThan(html.indexOf('id="account-drawer"'));
  expect(html.indexOf('id="account-drawer"')).toBeGreaterThan(html.indexOf('</main>'));
});

it('uses aggregated totals and preserves the live market-feed status while accounts refresh', async () => {
  const h = multiAccountHarness(); h.run('trade-app.js'); await settleUI();
  expect(h.get('net-assets').textContent).toBe('6,000 USD');
  expect(h.get('available-cash').textContent).toBe('2,400 USD');
  expect(h.get('position-pct').textContent).toBe('60%');
  expect(h.get('account-source').textContent).toContain('多账户汇总 · live');
  expect(h.get('ws-status').textContent).toBe('连接中');
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'ready' }) }); await settleUI();
  expect(h.get('ws-status').textContent).toBe('已连接');
  h.get('refresh').fire('click'); await settleUI();
  expect(h.get('net-assets').textContent).toBe('6,000 USD');
  expect(h.get('ws-status').textContent).toBe('已连接');
});

it('falls back to accountSnapshot when aggregation is absent or the summary service fails', async () => {
  const h = multiAccountHarness({ accountSnapshot: { ...legacyAccount, totalAssets: 2000, availableCash: 1000, totalPositionPct: 50 } });
  h.run('trade-app.js'); await settleUI();
  expect(h.get('net-assets').textContent).toBe('2,000 USD');
  expect(h.get('available-cash').textContent).toBe('1,000 USD');
  expect(h.get('position-pct').textContent).toBe('50%');
  expect(h.get('account-source').textContent).toContain('longbridge · cache');
  h.setSummary(new Error('Summary unavailable')); h.get('refresh').fire('click'); await settleUI();
  expect(h.get('net-assets').textContent).toBe('1,000 USD');
  expect(h.get('available-cash').textContent).toBe('400 USD');
  expect(h.get('position-pct').textContent).toBe('60%');
});

it.each(['array', 'map'])('renders all broker cards, statuses and currency pills from %s accounts', async shape => {
  const summary: any = multiAccountSummary();
  if (shape === 'map') summary.aggregatedAccount.accounts = Object.fromEntries(summary.aggregatedAccount.accounts.map((account: any) => [account.broker, { snapshot: account }]));
  const h = multiAccountHarness(summary); h.run('trade-app.js'); await settleUI();
  expect(h.get('broker-account-cards').children).toHaveLength(3);
  for (const [broker, label, assets, cash, currencies] of [
    ['longbridge', '长桥', '1,000 USD', '400 USD', ['USD 200', 'HKD 1,500', 'CNY 300']],
    ['futu', '富途牛牛', '2,000 HKD', '800 HKD', ['HKD 700', 'USD 100']],
    ['binance', '币安', '3,000 USDT', '1,200 USDT', ['USDT 1,200', 'BTC 0.00001234']],
  ] as const) {
    const card = brokerCard(h, broker);
    for (const text of [label, assets, cash]) expect(card.textContent).toContain(text);
    expect(descendants(card).filter(el => el.className === 'currency-pill').map(el => el.textContent)).toEqual(currencies);
  }
  expect(brokerCard(h, 'longbridge').textContent).toContain('已连接');
  expect(brokerCard(h, 'futu').textContent).toContain('需重新授权');
  expect(brokerCard(h, 'binance').textContent).toContain('已连接');
});

it('shows unavailable balances cleanly and handles disconnected brokers and malformed currency entries', async () => {
  const h = multiAccountHarness({ brokerStatus: { connected: false }, futuStatus: { connected: false }, binanceStatus: { connected: false }, accountSnapshot: { ...legacyAccount, cashByCurrency: [null, {}, { currency: 'USD', availableCash: 0 }] } });
  h.run('trade-app.js'); await settleUI();
  expect(brokerCard(h, 'longbridge').textContent).toContain('USD 0');
  for (const broker of ['futu', 'binance']) {
    const card = brokerCard(h, broker);
    for (const text of ['未连接', '净资产 —', '可用现金 —', '暂无币种明细']) expect(card.textContent).toContain(text);
  }
});

it('syncs the selector, ticket, storage and quick-switch highlight and sends the selected order broker', async () => {
  const h = multiAccountHarness(undefined, { mp_active_trading_broker: 'futu' }); h.run('trade-app.js'); await settleUI();
  const expectBroker = (broker: string, label: string) => {
    expect(h.get('active-trading-broker').value).toBe(broker);
    expect(h.get('order-active-broker').dataset.broker).toBe(broker);
    expect(h.get('order-active-broker').textContent).toContain(label);
    expect(h.storage.get('mp_active_trading_broker')).toBe(broker);
    for (const card of h.get('broker-account-cards').children) {
      expect(card.className.includes('is-active')).toBe(card.dataset.broker === broker);
      expect(descendants(card).find(el => el.className.includes('broker-quick-switch'))!.attributes['aria-pressed']).toBe(String(card.dataset.broker === broker));
    }
  };
  expectBroker('futu', '富途牛牛');
  h.get('active-trading-broker').value = 'binance'; h.get('active-trading-broker').fire('change');
  expectBroker('binance', '币安');
  descendants(brokerCard(h, 'longbridge')).find(el => el.className.includes('broker-quick-switch'))!.fire('click');
  expectBroker('longbridge', '长桥');
  descendants(brokerCard(h, 'binance')).find(el => el.className.includes('broker-quick-switch'))!.fire('click');
  h.get('order-form').fire('submit'); await settleUI();
  h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(requestBody(h, '/api/trade/orders', 'POST')).toMatchObject({ broker: 'binance', symbol: 'AAPL', market: 'us', direction: 'buy', positionPct: 5 });
  expectBroker('binance', '币安');
  const reloaded = multiAccountHarness(undefined, Object.fromEntries(h.storage)); reloaded.run('trade-app.js'); await settleUI();
  expect(reloaded.get('active-trading-broker').value).toBe('binance');
  h.storage.set('mp_active_trading_broker', 'futu'); h.events.storage({ key: 'mp_active_trading_broker', newValue: 'futu' });
  expectBroker('futu', '富途牛牛');
});

it('passes the active broker through delivery Adjust and Confirm orders', async () => {
  const h = multiAccountHarness(undefined, { mp_active_trading_broker: 'futu' }); h.run('trade-app.js'); await settleUI();
  const click = h.context.document.addEventListener.mock.calls.find(([type]: [string]) => type === 'click')[1];
  const target = new UIElement('button'); target.dataset = { action: 'adjust', id: 'account-delivery' };
  click({ target });
  h.get('order-form').fire('submit'); await settleUI();
  expect(requestBody(h, '/api/trade/deliveries/account-delivery/adjust', 'POST').broker).toBe('futu');
  h.get('active-trading-broker').value = 'binance'; h.get('active-trading-broker').fire('change');
  h.get('confirm-delivery').fire('click'); await settleUI();
  expect(requestBody(h, '/api/trade/deliveries/account-delivery/confirm', 'POST').broker).toBe('binance');
});

it('validates stored broker preferences and clears balances and disables switching on logout', async () => {
  const h = multiAccountHarness(undefined, { mp_active_trading_broker: 'unsupported' }); h.run('trade-app.js'); await settleUI();
  expect(h.get('active-trading-broker').value).toBe('longbridge');
  h.get('active-trading-broker').value = 'futu'; h.get('active-trading-broker').fire('change');
  h.context.MarketAuth.clear();
  expect(h.get('active-trading-broker').disabled).toBe(true);
  expect(h.get('active-trading-broker').value).toBe('futu');
  expect(h.get('net-assets').textContent).toBe('—');
  expect(h.get('broker-account-cards').textContent).not.toContain('6,000');
  expect(descendants(h.get('broker-account-cards')).filter(el => el.className.includes('broker-quick-switch')).every(el => el.disabled)).toBe(true);
});

it('provides account, risk, analysis, watchlist and news controls in the production page', () => {
  const html = readFileSync(path.join(root, 'public/trade.html'), 'utf8');
  for (const id of ['watchlist-add', 'watchlist-items', 'stock-search-form', 'stock-search', 'stock-search-submit', 'stock-search-results', 'stock-search-status', 'news-refresh', 'analyze', 'analysis-include-ai', 'analysis-fill', 'overlay-ma20', 'overlay-boll', 'broker-open', 'broker-modal', 'broker-form', 'broker-holdings', 'manual-position-form', 'risk-open', 'risk-modal', 'risk-form', 'rule-form', 'rules-list', 'rules-evaluate-all']) expect(html).toContain(`id="${id}"`);
  for (const key of ['appKey', 'appSecret', 'accessToken']) expect(html).toContain(`id="broker-${key}" type="password"`);
  expect(html).toContain('id="rule-dryRun" type="checkbox" checked');
  expect(html.indexOf('id="news-feed"')).toBeLessThan(html.indexOf('推荐与信号'));
  expect(html.indexOf('id="news-feed"')).toBeLessThan(html.indexOf('id="signal-feed"'));
  for (const id of ['rule-nl-open', 'rule-nl-text', 'rule-nl-parse', 'rule-nl-preview', 'rule-trailingStopPct']) expect(html).toContain(`id="${id}"`);
});

it('previews a natural language rule, fills every form field, then saves and evaluates it', async () => {
  const h = managementHarness();
  const original = h.fetchMock.getMockImplementation()!;
  const rule = { name: '苹果超卖', symbol: 'AAPL.US', market: 'us', conditionType: 'rsi_oversold', conditionParams: { threshold: 30 },
    actionType: 'auto_order', direction: 'buy', positionPct: 10, stopLossPct: 3, takeProfitPct: 8, trailingStopPct: 2, dryRun: true };
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/rules/parse-nl'
    ? { ok: true, status: 200, json: async () => ({ rule, explanation: '<b>RSI 低于30</b>', warnings: ['模拟执行'] }) }
    : original(url, options));
  h.run('trade-app.js'); await settleUI();
  h.get('rule-nl-open').fire('click'); await settleUI();
  expect(h.get('risk-modal').open).toBe(true);
  h.get('rule-nl-text').value = '苹果 RSI低于30止损3%止盈8%移动止损2%自动买入10%';
  h.get('rule-nl-parse').fire('click'); h.get('rule-nl-parse').fire('click'); await settleUI();
  expect(h.fetchMock.mock.calls.filter(([url]) => url === '/api/rules/parse-nl')).toHaveLength(1);
  expect(requestBody(h, '/api/rules/parse-nl', 'POST')).toEqual({ text: h.get('rule-nl-text').value });
  const call = h.fetchMock.mock.calls.find(([url]) => url === '/api/rules/parse-nl')!;
  expect(new Headers(call[1].headers).get('Authorization')).toBe('Bearer g4b-user');
  for (const key of ['name', 'symbol', 'market', 'conditionType', 'actionType', 'direction', 'positionPct', 'stopLossPct', 'takeProfitPct', 'trailingStopPct'] as const) expect(h.get('rule-' + key).value).toBe(String(rule[key]));
  expect(h.get('rule-threshold').value).toBe('30'); expect(h.get('rule-dryRun').checked).toBe(true);
  expect(h.get('rule-nl-preview').textContent).toContain('<b>RSI 低于30</b>');
  expect(h.get('rule-nl-preview').innerHTML).toBe('');
  expect(h.fetchMock.mock.calls.some(([url, options]) => url === '/api/rules' && options.method === 'POST')).toBe(false);
  h.get('rule-form').fire('submit'); await settleUI();
  expect(requestBody(h, '/api/rules', 'POST')).toEqual(rule);
  clickAction(h, 'rules-list', 'rule-evaluate'); await settleUI();
  expect(h.get('rules-status').textContent).toContain('signal_created');
});

it('shows parser failures, preserves the form, and ignores previews arriving after logout', async () => {
  const h = managementHarness(); const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/rules/parse-nl'
    ? { ok: false, status: 400, json: async () => ({ error: '未识别触发条件' }) } : original(url, options));
  h.run('trade-app.js'); await settleUI();
  h.get('rule-name').value = '保留'; h.get('rule-nl-text').value = '随便买点';
  h.get('rule-nl-parse').fire('click'); await settleUI();
  expect(h.get('rule-nl-preview').textContent).toContain('未识别触发条件'); expect(h.get('rule-name').value).toBe('保留');
  expect(h.get('rule-nl-parse').disabled).toBe(false);
  let release!: (response: any) => void;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/rules/parse-nl'
    ? new Promise(resolve => { release = resolve; }) : original(url, options));
  h.get('rule-nl-parse').fire('click'); h.context.MarketAuth.clear();
  release({ ok: true, status: 200, json: async () => ({ rule: {}, explanation: 'stale' }) }); await settleUI();
  expect(h.get('rule-nl-preview').textContent).toBe(''); expect(h.get('rule-name').value).toBe('');
  expect(h.get('rule-nl-parse').disabled).toBe(true); expect(h.get('rule-nl-open').disabled).toBe(true);
});

it('sorts overview, refresh and live news by publication time, with undated articles last', async () => {
  const h = managementHarness(); const original = h.fetchMock.getMockImplementation()!;
  const article = (id: string, publishedAt?: string) => ({ id, title: id, publishedAt, createdAt: '2026-12-06', market: 'us', symbols: ['AAPL'] });
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url === '/api/trade/overview') return { ok: true, status: 200, json: async () => ({ recentNews: [article('unknown'), article('old', '2026-12-04'), article('new', '2026-12-06')] }) };
    if (url === '/api/market/news/refresh') return { ok: true, status: 200, json: async () => ({ recentNews: [article('middle', '2026-12-05')], retryAfterMs: 15000 }) };
    return original(url, options);
  });
  h.run('trade-app.js'); await settleUI();
  h.get('news-filter-commentary').checked = false; h.get('news-filter-commentary').fire('change');
  const titles = () => h.get('news-feed').children.map(card => {
    expect(card.children[0].textContent).toContain('事件');
    return card.children.find(child => child.className === 'feed-title')!.textContent;
  });
  expect(titles()).toEqual(['new', 'old', 'unknown']);
  h.get('news-refresh').fire('click'); await settleUI();
  expect(titles()).toEqual(['new', 'middle', 'old', 'unknown']);
  h.sockets.at(-1).onmessage({ data: JSON.stringify({ type: 'news', data: { newsItem: article('late-arrival', '2026-12-03') } }) });
  expect(titles()).toEqual(['new', 'middle', 'old', 'late-arrival', 'unknown']);
  h.sockets.at(-1).onmessage({ data: JSON.stringify({ type: 'news', data: { newsItem: article('new', '2026-12-06') } }) });
  expect(titles()).toEqual(['new', 'middle', 'old', 'late-arrival', 'unknown']);
});

const searchedStock = { symbol: '9988.HK', name: 'Alibaba Group', market: 'hk', exchange: 'HKEX', type: 'EQUITY' };
function stockSearchHarness(results = [searchedStock], fallback = false, watches?: any[]) {
  const h = managementHarness(watches);
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url.startsWith('/api/market/search?')
    ? { ok: true, status: 200, json: async () => ({ results, fallback }) } : original(url, options));
  return h;
}

it('searches by company name, adds the chosen stock and immediately loads its chart with authentication', async () => {
  const h = stockSearchHarness(); h.run('trade-app.js'); await settleUI();
  h.get('stock-search').value = '阿里 & Alibaba'; h.get('stock-search-form').fire('submit'); await settleUI();
  const search = h.fetchMock.mock.calls.find(([url]) => url.startsWith('/api/market/search?'))!;
  expect(new URL(search[0], 'http://localhost').searchParams.get('q')).toBe('阿里 & Alibaba');
  expect(new Headers(search[1].headers).get('authorization')).toBe('Bearer g4b-user');
  expect(h.get('stock-search-results').hidden).toBe(false);
  expect(h.get('stock-search-results').textContent).toContain('Alibaba Group');
  expect(h.get('stock-search-results').textContent).toContain('+ 加入自选');
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(requestBody(h, '/api/market/watchlist', 'POST')).toEqual({ symbol: '9988.HK', market: 'hk', alias: 'Alibaba Group' });
  expect(h.get('watchlist-items').textContent).toContain('Alibaba Group');
  expect(h.get('symbol').value).toBe('9988.HK'); expect(h.get('market').value).toBe('hk');
  expect(h.fetchMock.mock.calls.some(([url]) => url.startsWith('/api/market/candlesticks?symbol=9988.HK&market=hk'))).toBe(true);
  expect(h.get('stock-search-results').textContent).toContain('查看自选');
  expect(h.get('stock-search-status').textContent).toContain('已加入自选 · 9988.HK');
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(h.fetchMock.mock.calls.filter(([url, options]) => url === '/api/market/watchlist' && options.method === 'POST')).toHaveLength(1);
});

it.each([
  ['腾讯', '700.HK', 'hk'], ['茅台', '600519.SH', 'a'], ['阿里', 'BABA.US', 'us'],
  ['阿里巴巴', '9988.HK', 'hk'], ['比特币', 'BTC-USD', 'btc'], ['以太坊', 'ETH-USD', 'crypto'],
  ['丰田', '7203.T', 'jp'], ['三星', '005930.KS', 'kr'],
])('adds offline Chinese search %s and synchronizes the watchlist, selection, ticket and K-line', async (term, symbol, market) => {
  const stock = { ...searchedStock, symbol, market, name: term };
  const h = stockSearchHarness([stock], true, []);
  const original = h.fetchMock.getMockImplementation()!;
  const chartData = { symbol, market, candlesticks: [{ time: 1700000000, open: 100, high: 110, low: 90, close: 105, volume: 1000 }], quote: { symbol, market, price: 105 } };
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url.startsWith('/api/market/candlesticks?') && new URL(url, 'http://localhost').searchParams.get('symbol') === symbol) {
      return { ok: true, status: 200, json: async () => chartData };
    }
    return original(url, options);
  });
  h.run('trade-app.js'); await settleUI();
  h.get('stock-search').value = term; h.get('stock-search-form').fire('submit'); await settleUI();
  expect(h.get('stock-search-status').textContent).toContain('本地常用股票');
  h.get('entry-price').value = '999'; h.get('stop-loss').value = '888';
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(requestBody(h, '/api/market/watchlist', 'POST')).toEqual({ symbol, market, alias: term });
  expect(h.get('watchlist-items').children).toHaveLength(1);
  expect(h.get('watchlist-items').textContent).toContain(term);
  expect(descendants(h.get('watchlist-items')).find(el => el.dataset.action === 'watch-load')!.attributes['aria-pressed']).toBe('true');
  expect(h.get('symbol').value).toBe(symbol); expect(h.get('market').value).toBe(market);
  expect(h.get('watchlist-add').disabled).toBe(true);
  expect(h.get('watchlist-add').textContent).toContain('已加入自选');
  expect(h.get('stock-search-status').textContent).toContain('已加入自选 · ' + symbol);
  expect(h.get('entry-price').value).toBe(['us', 'hk', 'a', 'btc'].includes(market) ? 105 : ''); expect(h.get('stop-loss').value).toBe('');
  expect(h.get('quote-price').textContent).toBe('105');
  expect(h.get('chart-status').textContent).toContain(symbol + ' · 1d');
  expect(h.chart.setData).toHaveBeenLastCalledWith(chartData);
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(h.fetchMock.mock.calls.filter(([url, options]) => url === '/api/market/watchlist' && options.method === 'POST')).toHaveLength(1);
});

it('renders a saved search result before quote refresh finishes and ignores the previous K-line response', async () => {
  const h = stockSearchHarness(undefined, true, []);
  const original = h.fetchMock.getMockImplementation()!;
  let releaseChart!: (response: any) => void;
  let releaseWatchlist!: (response: any) => void;
  let refreshing = false;
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url.startsWith('/api/market/candlesticks?symbol=AAPL&')) return new Promise(resolve => { releaseChart = resolve; });
    if (url === '/api/market/watchlist' && options.method === 'GET' && refreshing) return new Promise(resolve => { releaseWatchlist = resolve; });
    return original(url, options);
  });
  h.run('trade-app.js'); await settleUI();
  const oldChartRequest = h.fetchMock.mock.calls.find(([url]) => url.startsWith('/api/market/candlesticks?symbol=AAPL&'))!;
  h.get('stock-search').value = '阿里'; h.get('stock-search-form').fire('submit'); await settleUI();
  refreshing = true;
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(releaseWatchlist).toBeDefined();
  expect(h.get('watchlist-items').textContent).toContain('Alibaba Group');
  expect(h.get('symbol').value).toBe('9988.HK');
  expect(h.get('stock-search-status').textContent).toContain('已加入自选');
  expect(oldChartRequest[1].signal.aborted).toBe(true);
  const chartCalls = h.chart.setData.mock.calls.length;
  releaseChart({ ok: true, status: 200, json: async () => ({ candlesticks: [], quote: { symbol: 'AAPL', market: 'us', price: 999 } }) });
  await settleUI();
  expect(h.chart.setData).toHaveBeenCalledTimes(chartCalls);
  expect(h.get('quote-price').textContent).not.toBe('999');
  releaseWatchlist({ ok: true, status: 200, json: async () => [{ id: 'watch-2', ...searchedStock, alias: searchedStock.name, quote: null }] });
  await settleUI();
  expect(h.get('watchlist-items').children).toHaveLength(1);
  expect(descendants(h.get('stock-search-results')).find(el => el.dataset.action === 'stock-search-add')!.disabled).toBe(false);
});

it('recognizes existing canonical watchlist symbols and views them without another add', async () => {
  const h = stockSearchHarness([{ ...searchedStock, symbol: '700.HK', name: 'Tencent' }]);
  h.run('trade-app.js'); await settleUI();
  h.get('stock-search').value = 'Tencent'; h.get('stock-search-form').fire('submit'); await settleUI();
  expect(h.get('stock-search-results').textContent).toContain('查看自选');
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(h.get('symbol').value).toBe('700.HK'); expect(h.get('market').value).toBe('hk');
  expect(h.fetchMock.mock.calls.some(([url, options]) => url === '/api/market/watchlist' && options.method === 'POST')).toBe(false);
});

it('serializes search adds and switches charts after persistence even if refreshing quotes fails', async () => {
  const h = stockSearchHarness(); h.run('trade-app.js'); await settleUI();
  h.get('stock-search').value = '9988'; h.get('stock-search-form').fire('submit'); await settleUI();
  const original = h.fetchMock.getMockImplementation()!;
  let release!: (value: any) => void;
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url === '/api/market/watchlist') {
      if (options.method === 'POST') return new Promise(resolve => { release = resolve; });
      return { ok: false, status: 503, json: async () => ({ error: 'Quotes unavailable' }) };
    }
    return original(url, options);
  });
  const add = descendants(h.get('stock-search-results')).find(el => el.dataset.action === 'stock-search-add')!;
  add.fire('click'); add.fire('click');
  expect(h.get('symbol').value).toBe('AAPL');
  expect(h.get('stock-search-status').textContent).toContain('正在加入自选 · 9988.HK');
  expect(h.get('stock-search-results').textContent).toContain('加入中…');
  expect(descendants(h.get('stock-search-results')).find(el => el.dataset.action === 'stock-search-add')!.attributes['aria-busy']).toBe('true');
  expect(descendants(h.get('stock-search-results')).find(el => el.dataset.action === 'stock-search-add')!.disabled).toBe(true);
  release({ ok: true, status: 201, json: async () => ({ id: 'watch-2', ...searchedStock, alias: searchedStock.name }) }); await settleUI();
  expect(h.fetchMock.mock.calls.filter(([url, options]) => url === '/api/market/watchlist' && options.method === 'POST')).toHaveLength(1);
  expect(h.get('symbol').value).toBe('9988.HK');
  expect(h.get('watchlist-items').textContent).toContain('Alibaba Group');
  expect(h.get('watchlist-status').textContent).toContain('Quotes unavailable');
  expect(h.get('stock-search-status').textContent).toContain('已加入自选 · 9988.HK；列表刷新失败');
  expect(h.get('stock-search-results').textContent).toContain('查看自选');
  expect(descendants(h.get('stock-search-results')).find(el => el.dataset.action === 'stock-search-add')!.disabled).toBe(false);
});

it('debounces typing, safely displays provider names, and reports offline or empty results', async () => {
  const malicious = '<img src=x onerror=alert(1)>';
  const h = stockSearchHarness([{ ...searchedStock, name: malicious }], true);
  h.run('trade-app.js'); await settleUI();
  h.get('stock-search').value = 'Alibaba'; h.get('stock-search').fire('input');
  expect(h.fetchMock.mock.calls.some(([url]) => url.startsWith('/api/market/search?'))).toBe(false);
  const timer = h.context.setTimeout.mock.calls.find((call: any[]) => call[1] === 300);
  timer[0](); await settleUI();
  expect(h.get('stock-search-results').textContent).toContain(malicious);
  expect(descendants(h.get('stock-search-results')).some(el => el.tagName === 'img')).toBe(false);
  expect(h.get('stock-search-status').textContent).toContain('本地常用股票');
  h.fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ results: [], fallback: false }) });
  h.get('stock-search-form').fire('submit'); await settleUI();
  expect(h.get('stock-search-results').hidden).toBe(true);
  expect(h.get('stock-search-status').textContent).toContain('未找到');
});

it('ignores older searches, cancels pending results on input, and clears search on logout', async () => {
  const h = stockSearchHarness(); h.run('trade-app.js'); await settleUI();
  let release!: (response: any) => void;
  h.fetchMock.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  h.get('stock-search').value = 'older'; h.get('stock-search-form').fire('submit');
  const pending = h.fetchMock.mock.calls.at(-1)![1].signal;
  h.get('stock-search').value = 'Alibaba'; h.get('stock-search-form').fire('submit'); await settleUI();
  expect(pending.aborted).toBe(true);
  release({ ok: true, status: 200, json: async () => ({ results: [{ ...searchedStock, name: 'Older result' }] }) }); await settleUI();
  expect(h.get('stock-search-results').textContent).toContain('Alibaba Group');
  expect(h.get('stock-search-results').textContent).not.toContain('Older result');
  for (const logout of [false, true]) {
    h.fetchMock.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    h.get('stock-search-form').fire('submit');
    if (logout) h.context.MarketAuth.clear();
    else { h.get('stock-search').value = ''; h.get('stock-search').fire('input'); }
    release({ ok: true, status: 200, json: async () => ({ results: [searchedStock] }) }); await settleUI();
    expect(h.get('stock-search-results').children).toHaveLength(0);
    expect(h.get('stock-search-status').textContent).toBe('');
    h.get('stock-search').value = 'Alibaba';
  }
  expect(h.get('stock-search').disabled).toBe(true);
});

it('keeps search and add errors recoverable without changing the selected symbol', async () => {
  const h = stockSearchHarness(); h.run('trade-app.js'); await settleUI();
  h.get('stock-search').value = 'Alibaba';
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'Search unavailable' }) });
  h.get('stock-search-form').fire('submit'); await settleUI();
  expect(h.get('stock-search-status').textContent).toContain('Search unavailable');
  expect(h.get('stock-search-submit').disabled).toBe(false);
  h.get('stock-search-form').fire('submit'); await settleUI();
  h.fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'Add unavailable' }) });
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(h.get('watchlist-status').textContent).toContain('Add unavailable');
  expect(h.get('stock-search-status').textContent).toContain('Add unavailable · 请重试');
  expect(h.get('symbol').value).toBe('AAPL');
  expect(descendants(h.get('stock-search-results')).find(el => el.dataset.action === 'stock-search-add')!.disabled).toBe(false);
  clickAction(h, 'stock-search-results', 'stock-search-add'); await settleUI();
  expect(h.get('symbol').value).toBe('9988.HK');
  expect(h.get('stock-search-status').textContent).toContain('已加入自选 · 9988.HK');
  h.context.MarketAuth.clear(); h.fetchMock.mockClear();
  h.get('stock-search-form').fire('submit'); await settleUI();
  expect(h.fetchMock).not.toHaveBeenCalled();
});

it('ignores a search add response arriving after logout', async () => {
  const h = stockSearchHarness(); h.run('trade-app.js'); await settleUI();
  h.get('stock-search').value = 'Alibaba'; h.get('stock-search-form').fire('submit'); await settleUI();
  let release!: (response: any) => void;
  h.fetchMock.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  clickAction(h, 'stock-search-results', 'stock-search-add');
  const pending = h.fetchMock.mock.calls.at(-1)![1].signal;
  h.context.MarketAuth.clear();
  const requestsAtLogout = h.fetchMock.mock.calls.length;
  release({ ok: true, status: 201, json: async () => ({ id: 'watch-2', ...searchedStock }) }); await settleUI();
  expect(pending.aborted).toBe(true);
  expect(h.get('symbol').value).toBe('AAPL');
  expect(h.get('watchlist-items').children).toHaveLength(0);
  expect(h.get('stock-search-results').children).toHaveLength(0);
  expect(h.fetchMock).toHaveBeenCalledTimes(requestsAtLogout);
});

it('loads, adds, removes and selects watchlist symbols with authenticated requests', async () => {
  const h = managementHarness(); h.run('trade-app.js'); await settleUI();
  expect(h.get('watchlist-items').textContent).toContain('00700');
  h.get('watchlist-add').fire('click'); await settleUI();
  expect(requestBody(h, '/api/market/watchlist', 'POST')).toEqual({ symbol: 'AAPL', market: 'us' });
  expect(h.get('watchlist-add').disabled).toBe(true);
  clickAction(h, 'watchlist-items', 'watch-load'); await settleUI();
  expect(h.get('symbol').value).toBe('00700'); expect(h.get('market').value).toBe('hk');
  expect(h.get('quote-price').textContent).toBe('400');
  clickAction(h, 'watchlist-items', 'watch-remove'); await settleUI();
  expect(h.get('watchlist-items').textContent).not.toContain('00700');
  expect(h.get('watchlist-add').disabled).toBe(false);
  const call = h.fetchMock.mock.calls.find(([url]) => url === '/api/market/watchlist/watch-1');
  expect(call![1].method).toBe('DELETE');
  expect(new Headers(call![1].headers).get('Authorization')).toBe('Bearer g4b-user');
});

it('refreshes recentNews immediately, prevents duplicate requests and releases the 15 second cooldown', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(100000);
  try {
    const h = managementHarness(); h.context.Date = Date; h.run('trade-app.js'); await settleUI();
    h.get('news-refresh').fire('click'); h.get('news-refresh').fire('click'); await settleUI();
    expect(h.get('news-feed').textContent).toContain('刚刚抓取的新闻');
    expect(h.get('news-refresh').disabled).toBe(true);
    expect(h.get('news-refresh').textContent).toContain('15s');
    h.get('news-refresh').fire('click'); await settleUI();
    expect(h.fetchMock.mock.calls.filter(([url]) => url === '/api/market/news/refresh')).toHaveLength(1);
    now.mockReturnValue(115001);
    const tick = h.context.setTimeout.mock.calls.find(([, delay]: any[]) => delay === 1000)[0]; tick();
    expect(h.get('news-refresh').disabled).toBe(false);
    const original = h.fetchMock.getMockImplementation()!;
    h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/market/news/refresh' ? { ok: true, status: 200, json: async () => ({ cooldown: true, retryAfterMs: 4000, recentNews: [] }) } : original(url, options));
    h.get('news-refresh').fire('click'); await settleUI();
    expect(h.get('news-refresh-status').textContent).toContain('冷却中'); expect(h.get('news-refresh').textContent).toContain('4s');
  } finally { now.mockRestore(); }
});

it('analyzes the selected timeframe with optional AI, toggles overlays and fills a direct order ticket', async () => {
  const h = managementHarness(); h.run('trade-app.js'); await settleUI();
  h.get('analysis-include-ai').checked = true;
  h.get('analyze').fire('click'); await settleUI();
  expect(requestBody(h, '/api/market/analyze', 'POST')).toEqual({ symbol: 'AAPL', market: 'us', timeframe: '1d', includeAi: true });
  expect(h.get('analysis-result').textContent).toContain('82 / 100');
  for (const value of ['bullish', 'RSI(14) 58', 'BOLL', 'MA20 上方', '趋势向上']) expect(h.get('analysis-result').textContent).toContain(value);
  expect(descendants(h.get('analysis-result')).every(el => el.innerHTML === '')).toBe(true);
  h.get('overlay-ma20').checked = true; h.get('overlay-ma20').fire('change');
  h.get('overlay-boll').checked = true; h.get('overlay-boll').fire('change');
  expect(h.chart.setOverlays).toHaveBeenLastCalledWith({ ma20: true, boll: true });
  h.get('analysis-fill').fire('click');
  expect(h.get('entry-price').value).toBe(100); expect(h.get('stop-loss').value).toBe(96); expect(h.get('take-profit').value).toBe(112);
  expect(h.get('direction').value).toBe('buy'); expect(h.get('ticket-context').textContent).toContain('直接下单');
  expect(h.get('rr-preview').textContent).toContain('1 : 3');
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/trade/orders')).toBe(false);
  h.analysis.technicalSignal.action = 'hold'; h.get('analyze').fire('click'); await settleUI();
  expect(h.get('analysis-fill').disabled).toBe(true);
  h.analysis.technicalSignal.action = 'sell'; h.analysis.technicalSignal.suggestedStopLossPrice = 104; h.analysis.technicalSignal.suggestedTakeProfitPrice = 88;
  h.get('analyze').fire('click'); await settleUI(); h.get('analysis-fill').fire('click');
  expect(h.get('direction').value).toBe('sell'); expect(h.get('stop-loss').value).toBe(104);
  h.get('symbol').value = '^GSPC'; h.get('market').value = 'index'; h.get('symbol-form').fire('submit'); await settleUI();
  expect(h.get('analysis-fill').disabled).toBe(true); expect(h.get('analysis-result').textContent).toBe('');
});

it('binds and disconnects Longbridge without echoing secrets and manages live and manual holdings', async () => {
  const h = managementHarness(); h.run('trade-app.js'); await settleUI();
  h.get('broker-open').fire('click'); await settleUI();
  expect(h.get('broker-modal').open).toBe(true); expect(h.get('broker-status').textContent).toContain('尚未绑定');
  for (const key of ['appKey', 'appSecret', 'accessToken']) h.get('broker-' + key).value = 'secret-' + key;
  h.get('broker-orderMode').value = 'A'; h.get('broker-form').fire('submit'); await settleUI();
  expect(requestBody(h, '/api/account/broker/longbridge', 'POST')).toEqual({ appKey: 'secret-appKey', appSecret: 'secret-appSecret', accessToken: 'secret-accessToken', orderMode: 'A' });
  for (const key of ['appKey', 'appSecret', 'accessToken']) expect(h.get('broker-' + key).value).toBe('');
  expect(h.get('broker-status').textContent).toContain('****1234'); expect(h.get('broker-status').textContent).not.toContain('secret-');
  expect(h.get('broker-holdings').children[0].children.map(el => el.textContent)).toEqual(['AAPL.US / USD', '5', '95', '100', '25', '12']);
  h.get('manual-symbol').value = 'TSLA'; h.get('manual-market').value = 'us'; h.get('manual-quantity').value = '3'; h.get('manual-avgCost').value = '220';
  h.get('manual-position-form').fire('submit'); await settleUI();
  expect(requestBody(h, '/api/account/manual-positions', 'POST')).toEqual({ symbol: 'TSLA', market: 'us', quantity: 3, avgCost: 220 });
  expect(h.get('manual-positions').textContent).toContain('TSLA');
  clickAction(h, 'manual-positions', 'manual-remove'); await settleUI(); expect(h.get('manual-positions').children).toHaveLength(0);
  h.get('broker-disconnect').fire('click'); await settleUI();
  expect(h.get('broker-status').textContent).toContain('尚未绑定'); expect(h.get('broker-holdings').children).toHaveLength(0);
  h.get('broker-accessToken').value = 'unsaved'; h.get('broker-close').fire('click'); expect(h.get('broker-accessToken').value).toBe('');
});

it('loads and saves nullable risk overrides, creates rules, evaluates, toggles and deletes them', async () => {
  const h = managementHarness(); h.run('trade-app.js'); await settleUI();
  h.get('risk-open').fire('click'); await settleUI();
  expect(h.get('risk-modal').open).toBe(true); expect(h.get('risk-customSinglePositionLimit').value).toBe('');
  h.get('risk-riskPreference').value = 'aggressive'; h.get('risk-customSinglePositionLimit').value = '25'; h.get('risk-maxDailyLossPct').value = ''; h.get('risk-form').fire('submit'); await settleUI();
  expect(requestBody(h, '/api/account/risk', 'PUT')).toMatchObject({ riskPreference: 'aggressive', customSinglePositionLimit: 25, maxDailyLossPct: null, maxOpenPositions: 8 });
  expect(h.get('risk-status').textContent).toContain('已保存');
  h.get('rule-name').value = '<img src=x>'; h.get('rule-symbol').value = 'AAPL'; h.get('rule-market').value = 'us'; h.get('rule-threshold').value = '101'; h.get('rule-actionType').value = 'auto_order'; h.get('rule-direction').value = 'buy'; h.get('rule-stopLossPct').value = '3'; h.get('rule-takeProfitPct').value = '9';
  h.get('rule-form').fire('submit'); await settleUI();
  expect(requestBody(h, '/api/rules', 'POST')).toEqual({ name: '<img src=x>', symbol: 'AAPL', market: 'us', conditionType: 'price_above', conditionParams: { price: 101 }, actionType: 'auto_order', direction: 'buy', positionPct: 10, stopLossPct: 3, takeProfitPct: 9, dryRun: true });
  expect(h.get('rules-list').textContent).toContain('<img src=x>'); expect(descendants(h.get('rules-list')).every(el => el.innerHTML === '')).toBe(true);
  clickAction(h, 'rules-list', 'rule-evaluate'); await settleUI(); expect(h.get('rules-status').textContent).toContain('signal_created');
  h.get('rules-evaluate-all').fire('click'); await settleUI(); expect(h.get('rules-status').textContent).toContain('not_matched');
  clickAction(h, 'rules-list', 'rule-toggle'); await settleUI(); expect(h.get('rules-list').textContent).toContain('已停用');
  expect(requestBody(h, '/api/rules/rule-1', 'PUT')).toEqual({ enabled: false });
  clickAction(h, 'rules-list', 'rule-toggle'); await settleUI(); expect(h.get('rules-list').textContent).toContain('已启用');
  clickAction(h, 'rules-list', 'rule-delete'); await settleUI(); expect(h.get('rules-list').textContent).toContain('暂无交易规则');
  h.get('rule-conditionType').value = 'macd_golden_cross'; h.get('rule-conditionType').fire('change'); expect(h.get('rule-threshold').disabled).toBe(true);
  h.get('rule-form').fire('submit'); await settleUI();
  const createCalls = h.fetchMock.mock.calls.filter(([url, options]) => url === '/api/rules' && options.method === 'POST');
  expect(JSON.parse(createCalls.at(-1)![1].body).conditionParams).toEqual({});
});

it('ignores stale stock analysis after switching symbols and clears management state on logout', async () => {
  const h = managementHarness(); h.run('trade-app.js'); await settleUI();
  h.get('broker-open').fire('click'); h.get('risk-open').fire('click'); await settleUI();
  let release!: (response: any) => void;
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/market/analyze' ? new Promise(resolve => { release = resolve; }) : original(url, options));
  h.get('analyze').fire('click');
  h.get('symbol').value = 'TSLA'; h.get('market').value = 'us'; h.get('symbol-form').fire('submit'); await settleUI();
  release({ ok: true, status: 200, json: async () => h.analysis }); await settleUI();
  expect(h.get('analysis-result').textContent).toBe(''); expect(h.get('analysis-fill').disabled).toBe(true);
  h.get('analyze').fire('click');
  h.context.MarketAuth.clear();
  release({ ok: true, status: 200, json: async () => h.analysis }); await settleUI();
  for (const id of ['broker-modal', 'risk-modal']) expect(h.get(id).open).toBe(false);
  for (const id of ['watchlist-items', 'broker-holdings', 'rules-list', 'analysis-result']) expect(h.get(id).children).toHaveLength(0);
  for (const id of ['broker-open', 'risk-open', 'watchlist-add', 'news-refresh', 'analyze', 'analysis-fill', 'risk-fields', 'rule-fields', 'broker-fields']) expect(h.get(id).disabled).toBe(true);
});

it('keeps binding usable when holdings fail, clears rejected credentials and recovers on retry', async () => {
  const h = managementHarness();
  const original = h.fetchMock.getMockImplementation()!;
  let holdingsFail = true, loginFail = true;
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (url === '/api/account/summary' && holdingsFail) return { ok: false, status: 502, json: async () => ({ error: 'Holdings unavailable' }) };
    if (url === '/api/account/broker/longbridge' && options.method === 'POST' && loginFail) return { ok: false, status: 502, json: async () => ({ error: 'Credential verification failed' }) };
    return original(url, options);
  });
  h.run('trade-app.js'); await settleUI(); h.get('broker-open').fire('click'); await settleUI();
  expect(h.get('holdings-status').textContent).toContain('Holdings unavailable'); expect(h.get('broker-fields').disabled).toBe(false);
  h.get('broker-appKey').value = 'replacement'; h.get('broker-appSecret').value = 'replacement'; h.get('broker-accessToken').value = 'replacement';
  h.get('broker-form').fire('submit'); await settleUI();
  expect(h.get('broker-status').textContent).toContain('Credential verification failed');
  expect(h.get('broker-accessToken').value).toBe(''); expect(h.get('broker-fields').disabled).toBe(false);
  holdingsFail = false; loginFail = false;
  h.get('broker-orderMode').value = 'C'; h.get('broker-form').fire('submit'); await settleUI();
  expect(h.get('broker-status').textContent).toContain('Mode C'); expect(h.get('broker-holdings').children).toHaveLength(1);
});

it('recovers feature errors and sends score and RSI rule thresholds under the correct keys', async () => {
  const h = managementHarness();
  const original = h.fetchMock.getMockImplementation()!;
  const failing = new Set(['/api/market/watchlist', '/api/market/news/refresh', '/api/market/analyze', '/api/account/risk', '/api/rules']);
  h.fetchMock.mockImplementation(async (url: string, options: any) => failing.has(url) ? { ok: false, status: 503, json: async () => ({ error: 'Temporarily unavailable' }) } : original(url, options));
  h.run('trade-app.js'); await settleUI();
  h.get('news-refresh').fire('click'); h.get('analyze').fire('click'); h.get('risk-open').fire('click'); await settleUI();
  for (const id of ['watchlist-status', 'news-refresh-status', 'analysis-status', 'risk-status', 'rules-status']) expect(h.get(id).textContent).toContain('Temporarily unavailable');
  for (const id of ['news-refresh', 'analyze', 'watchlist-add']) expect(h.get(id).disabled).toBe(false);
  expect(h.get('risk-fields').disabled).toBe(true); expect(h.get('rule-fields').disabled).toBe(true);
  failing.clear(); h.get('risk-open').fire('click'); h.get('refresh').fire('click'); await settleUI();
  expect(h.get('watchlist-items').textContent).toContain('00700'); expect(h.get('rule-fields').disabled).toBe(false);
  for (const [type, key, value] of [['tech_score_above', 'score', 75], ['rsi_oversold', 'threshold', 30]] as const) {
    h.get('rule-conditionType').value = type; h.get('rule-conditionType').fire('change');
    h.get('rule-threshold').value = String(value); h.get('rule-form').fire('submit'); await settleUI();
    const calls = h.fetchMock.mock.calls.filter(([url, options]) => url === '/api/rules' && options.method === 'POST');
    expect(JSON.parse(calls.at(-1)![1].body).conditionParams).toEqual({ [key]: value });
  }
  h.get('rule-dryRun').checked = false; h.context.MarketAuth.clear(); expect(h.get('rule-dryRun').checked).toBe(true);
});

it('drops account and rules responses that arrive after logout', async () => {
  const h = managementHarness(); h.run('trade-app.js'); await settleUI();
  const pending: Array<() => void> = [];
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    if (['/api/account/broker/longbridge', '/api/account/summary', '/api/account/risk', '/api/rules'].includes(url)) return new Promise(resolve => pending.push(async () => resolve(await original(url, options))));
    return original(url, options);
  });
  h.get('broker-open').fire('click'); h.get('risk-open').fire('click');
  h.context.MarketAuth.clear(); pending.forEach(release => release()); await settleUI();
  expect(h.get('broker-status').textContent).toBe(''); expect(h.get('risk-status').textContent).toBe('');
  expect(h.get('broker-fields').disabled).toBe(true); expect(h.get('risk-fields').disabled).toBe(true); expect(h.get('rule-fields').disabled).toBe(true);
});

function oauthHarness(search = '', connected = false, needsReauth = false) {
  const h = uiHarness(search, { mp_auth_token: 'oauth-user', 'broker-auto-redirect': 'true', 'broker-oauth-region': 'cn' });
  h.fetchMock.mockImplementation(async (url: string) => {
    let data: any = {};
    if (url === '/api/account/broker/longbridge') data = { connected, oauthNeedsReauth: needsReauth, authType: 'oauth_mcp', region: 'cn' };
    else if (url === '/api/account/broker/longbridge/oauth/start') data = { authorizeUrl: 'https://mcp.longbridge.cn/authorize?state=test' };
    else if (url === '/api/trade/overview') data = { accountSnapshot: { totalAssets: 1000, positions: [] }, signals: [], deliveries: [], orders: [], protections: [], recentNews: [] };
    else if (url === '/api/market/watchlist' || url === '/api/market/benchmarks') data = [];
    else if (url.startsWith('/api/market/candlesticks')) data = { candlesticks: [] };
    return { ok: true, status: 200, json: async () => data };
  });
  return h;
}
it.each([[false, false], [true, true]])('automatically redirects disconnected or expired OAuth logins once (%s, %s)', async (connected, needsReauth) => {
  const h = oauthHarness('', connected, needsReauth); h.run('trade-app.js'); await settleUI();
  expect(h.context.location.assign).toHaveBeenCalledWith('https://mcp.longbridge.cn/authorize?state=test');
  expect(h.session.get('mp_longbridge_oauth_attempt')).toBe('pending');
  expect(requestBody(h, '/api/account/broker/longbridge/oauth/start', 'POST')).toEqual({ region: 'cn' });
  h.context.MarketAuth.clear(); h.context.MarketAuth.setToken('reopened-user'); await settleUI();
  expect(h.context.location.assign).toHaveBeenCalledTimes(1);
});
it('loads a valid OAuth account without prompts or another authorization', async () => {
  const h = oauthHarness('', true); h.run('trade-app.js'); await settleUI();
  expect(h.context.location.assign).not.toHaveBeenCalled();
  expect(h.get('net-assets').textContent).toContain('1,000');
  expect(h.get('broker-modal').open).toBe(false);
});
it.each(['?longbridge_oauth=error&reason=denied', '?longbridge_oauth=success', ''])('guards callback returns and previous attempts from redirect loops: %s', async search => {
  const h = oauthHarness(search); h.session.set('mp_longbridge_oauth_attempt', 'pending');
  h.run('trade-app.js'); await settleUI(); expect(h.context.location.assign).not.toHaveBeenCalled();
  if (search.includes('error')) expect(h.get('notice').textContent).toContain('授权未完成');
  if (search) expect(h.context.history.replaceState).toHaveBeenCalledWith(null, '', '/dashboard/trade.html');
  h.get('broker-oauth-start').fire('click'); await settleUI();
  expect(h.context.location.assign).toHaveBeenCalledTimes(1);
});
it('persists OAuth preferences and keeps automatic redirects opt-in', async () => {
  const h = oauthHarness(); h.storage.delete('broker-auto-redirect');
  h.run('trade-app.js'); await settleUI(); expect(h.context.location.assign).not.toHaveBeenCalled();
  h.get('broker-auto-redirect').checked = true; h.get('broker-auto-redirect').fire('change');
  h.get('broker-oauth-region').value = 'global'; h.get('broker-oauth-region').fire('change');
  expect(h.storage.get('broker-auto-redirect')).toBe('true'); expect(h.storage.get('broker-oauth-region')).toBe('global');
  expect(h.get('broker-appKey')).toBeDefined(); expect(h.get('broker-form')).toBeDefined();
});
it('guards failed automatic OAuth start requests and does not redirect after logout', async () => {
  const h = oauthHarness(); const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url.endsWith('/oauth/start')
    ? { ok: false, status: 502, json: async () => ({ error: 'Provider unavailable' }) } : original(url, options));
  h.run('trade-app.js'); await settleUI();
  expect(h.context.location.assign).not.toHaveBeenCalled(); expect(h.session.get('mp_longbridge_oauth_attempt')).toBe('pending');
  expect(h.get('broker-status').textContent).toContain('Provider unavailable');
});

it('ignores a pending OAuth redirect result when the user signs out', async () => {
  const h = oauthHarness(); const original = h.fetchMock.getMockImplementation()!;
  let finish!: (value: any) => void;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url.endsWith('/oauth/start')
    ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  h.run('trade-app.js'); await settleUI(); h.context.MarketAuth.clear();
  finish({ ok: true, status: 200, json: async () => ({ authorizeUrl: 'https://mcp.longbridge.cn/authorize' }) });
  await settleUI(); expect(h.context.location.assign).not.toHaveBeenCalled();
});

function futuOAuthHarness(search = '', connected = false, oauthNeedsReauth = false) {
  const h = oauthHarness(search);
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any = {}) => {
    let data: any;
    if (url === '/api/account/broker/futu') {
      if (options.method === 'DELETE') connected = false;
      const status = { connected, source: connected || oauthNeedsReauth ? 'user' : 'none', authType: 'oauth_mcp', oauthNeedsReauth };
      data = options.method === 'DELETE' ? { futuStatus: status } : status;
    } else if (url === '/api/account/broker/futu/oauth/start') data = { authorizeUrl: 'https://webapi.futunn.com/oauth2/authorize/confirm?state=futu' };
    else return original(url, options);
    return { ok: true, status: 200, json: async () => data };
  });
  // Keep the Longbridge auto-login preference to prove a Futu callback suppresses it.
  if (!search) h.storage.set('broker-auto-redirect', 'false');
  return h;
}

it('connects Futu from its own button and disconnects without changing Longbridge', async () => {
  const h = futuOAuthHarness('', true); h.run('trade-app.js'); await settleUI();
  expect(h.get('broker-futu-status').textContent).toContain('富途已连接');
  expect(h.get('broker-futu-disconnect').disabled).toBe(false);
  h.get('broker-futu-oauth-start').fire('click'); await settleUI();
  expect(requestBody(h, '/api/account/broker/futu/oauth/start', 'POST')).toEqual({});
  expect(h.context.location.assign).toHaveBeenCalledWith('https://webapi.futunn.com/oauth2/authorize/confirm?state=futu');
  h.get('broker-futu-disconnect').fire('click'); await settleUI();
  expect(h.fetchMock.mock.calls.some(([url, options]) => url === '/api/account/broker/futu' && options.method === 'DELETE')).toBe(true);
  expect(h.get('broker-futu-status').textContent).toContain('尚未绑定富途');
  expect(h.fetchMock.mock.calls.some(([url, options]) => url === '/api/account/broker/longbridge' && options.method === 'DELETE')).toBe(false);
  h.context.MarketAuth.clear();
  expect(h.get('broker-futu-oauth-start').disabled).toBe(true);
  expect(h.get('broker-futu-disconnect').disabled).toBe(true);
  expect(h.get('broker-futu-status').textContent).toBe('');
});

it.each(['success', 'failure'])('starts Futu OAuth while status is pending and ignores its late %s', async outcome => {
  const h = futuOAuthHarness(), original = h.fetchMock.getMockImplementation()!;
  let finish!: (value: any) => void;
  let linkAtNavigation: UIElement | undefined;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/account/broker/futu'
    ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  h.context.location.assign.mockImplementation((destination: string) => {
    linkAtNavigation = h.get('broker-futu-status').children.find(child => child.tagName === 'a' && child.href === destination);
    throw new Error('Webview blocked navigation');
  });
  h.run('trade-app.js'); await settleUI();
  expect(h.get('broker-futu-oauth-start').disabled).toBe(false);
  h.get('broker-futu-oauth-start').fire('click'); await settleUI();
  expect(requestBody(h, '/api/account/broker/futu/oauth/start', 'POST')).toEqual({});
  expect(h.context.location.assign).toHaveBeenCalledTimes(1);
  const link = h.get('broker-futu-status').children.find(child => child.tagName === 'a');
  expect(link).toBe(linkAtNavigation);
  expect(link).toMatchObject({ textContent: '打开富途授权页 ↗', href: 'https://webapi.futunn.com/oauth2/authorize/confirm?state=futu', target: '_blank', rel: 'noopener noreferrer' });
  finish({ ok: outcome === 'success', status: outcome === 'success' ? 200 : 502,
    json: async () => outcome === 'success' ? { connected: false } : { error: 'Status unavailable' } });
  await settleUI();
  expect(h.get('broker-futu-status').children).toContain(link);
  expect(h.get('broker-futu-oauth-start').disabled).toBe(false);
});

it('allows Futu OAuth after a failed status read', async () => {
  const h = futuOAuthHarness(), original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/account/broker/futu'
    ? { ok: false, status: 502, json: async () => ({ error: 'Status unavailable' }) } : original(url, options));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('broker-futu-status').textContent).toContain('Status unavailable');
  expect(h.get('broker-futu-oauth-start').disabled).toBe(false);
  h.get('broker-futu-oauth-start').fire('click'); await settleUI();
  expect(h.context.location.assign).toHaveBeenCalledWith('https://webapi.futunn.com/oauth2/authorize/confirm?state=futu');
  expect(h.get('broker-futu-status').children.find(child => child.tagName === 'a')?.textContent).toBe('打开富途授权页 ↗');
});

it.each(['success', 'error'])('handles Futu OAuth %s feedback and prevents Longbridge auto-redirect on callback', async result => {
  const h = futuOAuthHarness('?futu_oauth=' + result + '&reason=authorization_failed');
  h.run('trade-app.js'); await settleUI();
  expect(h.context.location.assign).not.toHaveBeenCalled();
  expect(h.context.history.replaceState).toHaveBeenCalledWith(null, '', '/dashboard/trade.html');
  expect(h.get('notice').textContent).toContain(result === 'success' ? '富途 OAuth 授权成功' : '富途授权未完成');
});

it('shows Futu reauthorization and ignores OAuth results after logout', async () => {
  const h = futuOAuthHarness('', true, true), original = h.fetchMock.getMockImplementation()!;
  let finish!: (value: any) => void;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/account/broker/futu/oauth/start'
    ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('broker-futu-status').textContent).toContain('富途授权已失效');
  h.get('broker-futu-oauth-start').fire('click'); await settleUI(); h.context.MarketAuth.clear();
  finish({ ok: true, status: 200, json: async () => ({ authorizeUrl: 'https://webapi.futunn.com/oauth2/authorize/confirm' }) });
  await settleUI(); expect(h.context.location.assign).not.toHaveBeenCalled();
});
function binanceOauthHarness(search = '', connected = false) {
  const h = oauthHarness(search, true);
  const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => {
    let data: any;
    if (url === '/api/account/broker/binance') data = options.method === 'DELETE'
      ? { binanceStatus: { connected: false, source: 'none' } }
      : { connected, source: connected ? 'user' : 'none', oauthNeedsReauth: false };
    else if (url === '/api/account/broker/binance/oauth/start') data = { authorizeUrl: 'https://accounts.binance.com/authorize?state=test' };
    else return original(url, options);
    return { ok: true, status: 200, json: async () => data };
  });
  return h;
}
it('connects Binance on one click while keeping Longbridge OAuth controls available', async () => {
  const h = binanceOauthHarness(); h.run('trade-app.js'); await settleUI();
  expect(h.get('broker-binance-status').textContent).toContain('尚未绑定');
  expect(h.context.location.assign).not.toHaveBeenCalled();
  h.get('broker-binance-oauth-start').fire('click'); await settleUI();
  expect(requestBody(h, '/api/account/broker/binance/oauth/start', 'POST')).toEqual({});
  expect(h.context.location.assign).toHaveBeenCalledWith('https://accounts.binance.com/authorize?state=test');
  expect(h.get('broker-oauth-start').disabled).toBe(false);
});
it('disconnects Binance on one click and disables its disconnect button after logout', async () => {
  const h = binanceOauthHarness('', true); h.run('trade-app.js'); await settleUI();
  expect(h.get('broker-binance-disconnect').disabled).toBe(false);
  h.get('broker-binance-disconnect').fire('click'); await settleUI();
  expect(h.fetchMock).toHaveBeenCalledWith('/api/account/broker/binance', expect.objectContaining({ method: 'DELETE' }));
  expect(h.get('broker-binance-status').textContent).toContain('尚未绑定');
  expect(h.get('broker-binance-disconnect').disabled).toBe(true);
  h.context.MarketAuth.clear();
  expect(h.get('broker-binance-oauth-start').disabled).toBe(true);
});
it.each(['success', 'error'])('handles Binance OAuth %s returns and removes query flags', async result => {
  const h = binanceOauthHarness('?binance_oauth=' + result); h.run('trade-app.js'); await settleUI();
  expect(h.context.history.replaceState).toHaveBeenCalledWith(null, '', '/dashboard/trade.html');
  expect(h.get('notice').textContent).toContain(result === 'success' ? '币安 OAuth 授权成功' : '币安授权未完成');
  expect(h.context.location.assign).not.toHaveBeenCalled();
});
it('ignores Binance OAuth results that arrive after logout', async () => {
  const h = binanceOauthHarness(); const original = h.fetchMock.getMockImplementation()!;
  let finish!: (value: any) => void;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/account/broker/binance/oauth/start'
    ? new Promise(resolve => { finish = resolve; }) : original(url, options));
  h.run('trade-app.js'); await settleUI();
  h.get('broker-binance-oauth-start').fire('click'); await settleUI(); h.context.MarketAuth.clear();
  finish({ ok: true, status: 200, json: async () => ({ authorizeUrl: 'https://accounts.binance.com/authorize' }) });
  await settleUI(); expect(h.context.location.assign).not.toHaveBeenCalled();
});


it('previews normalized order terms and requires a second explicit user confirmation', async () => {
  const h = multiAccountHarness(); const original = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any) => url === '/api/trade/orders/preview'
    ? { ok: true, status: 200, json: async () => ({ previewToken: 'bound-preview',
      broker: 'longbridge', symbol: 'AAPL.US', direction: 'buy', requestedQuantity: 10.9, normalizedQuantity: 10,
      price: 100, estimatedNotional: 1000, lotRuleNote: 'Whole shares', adjustmentWarnings: ['Rounded down'],
      riskCheck: { status: 'pass' }, expiresAt: '2026-12-08T01:00:00Z' }) }
    : original(url, options));
  h.run('trade-app.js'); await settleUI();
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.fetchMock).toHaveBeenCalledWith('/api/trade/orders/preview', expect.objectContaining({ method: 'POST' }));
  expect(h.get('order-confirm-modal').open).toBe(true);
  expect(h.get('order-confirm-details').textContent).toContain('10');
  expect(h.get('order-confirm-lot-note').textContent).toContain('数量按券商每手单位调整');
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/trade/orders')).toBe(false);
  h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(requestBody(h, '/api/trade/orders', 'POST')).toMatchObject({ previewToken: 'bound-preview', confirmed: true });
});
it.each(['cancelled', 'blocked', 'invalid'])('never submits a direct order when its preview is %s', async scenario => {
  const h = multiAccountHarness(); h.run('trade-app.js'); await settleUI();
  if (scenario === 'cancelled') h.context.confirm.mockReturnValue(false);
  if (scenario === 'blocked') h.previewMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({
    previewToken: 'blocked', normalizedQuantity: 10, price: 100, riskCheck: { status: 'blocked', blockReasons: ['Daily loss limit'] } }) });
  if (scenario === 'invalid') h.previewMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/trade/orders')).toBe(false);
});

it('merges live revisions with historical sources in chronological order', async () => {
  const h = uiHarness('', { mp_auth_token: 'user-token' });
  const item = { id: 'a', eventKey: 'event', title: 'Apple raises earnings guidance', source: 'FirstWire', publishedAt: '2026-12-12T10:00:00Z' };
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200,
    json: async () => url === '/api/trade/overview' ? { recentNews: [{ ...item, timeline: [item] }] } : {},
  }));
  h.run('trade-app.js'); await settleUI();
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'news', data: { newsItem:
    { ...item, id: 'b', source: 'SecondWire', publishedAt: '2026-12-12T11:00:00Z' } } }) });
  const feed = h.get('news-feed');
  expect(feed.children).toHaveLength(1);
  expect(feed.textContent).toMatch(/2 篇报道.*FirstWire.*SecondWire/s);
});

it.each(['buy', 'sell'])('draws %s levels and confirms only the captured prices and normalized size', async direction => {
  const h = confirmationHarness({ previewToken: 'drawn', normalizedQuantity: 8, price: 100, riskCheck: { status: 'pass' } });
  h.run('trade-app.js'); await settleUI();
  h.get('direction').value = direction;
  h.get('size-mode').value = 'quantity'; h.get('order-size').value = '9';
  const sign = direction === 'buy' ? 1 : -1;
  const stop = 100 - sign * 5, profit = 100 + sign * 10;
  h.chart.pick(88);
  expect(h.get('entry-price').value).toBe(105);
  h.get('draw-entry-price').fire('click'); h.chart.pick(100);
  h.get('draw-stop-loss').fire('click'); h.chart.pick(100 - sign * 4);
  h.get('draw-take-profit').fire('click'); h.chart.pick(profit);
  h.chart.pick(stop, 'stop-loss');
  expect(h.get('rr-preview').textContent).toContain('1 : 2');
  h.get('order-form').fire('submit'); await settleUI();
  expect(placedOrders(h)).toHaveLength(0);
  const details = h.get('order-confirm-details').textContent;
  expect(details).toContain('止损 ' + stop);
  expect(details).toContain('预估盈亏 -40');
  expect(details).toContain('预估盈亏 80');
  expect(h.get('order-confirm-protection').textContent).toContain('不自动平仓');
  expect(h.get('order-confirm-submit').textContent).toBe(direction === 'buy' ? '确认买入' : '确认卖出');
  h.chart.pick(111, 'entry-price');
  h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(requestBody(h, '/api/trade/orders', 'POST')).toMatchObject({ direction, entryPrice: 100,
    stopLossPrice: stop, takeProfitPrice: profit, confirmed: true, previewToken: 'drawn' });
});

it('ignores invalid levels, clears lines, and cannot reuse a drawing on an index', async () => {
  const h = confirmationHarness(); h.run('trade-app.js'); await settleUI();
  h.get('draw-stop-loss').fire('click'); h.chart.pick(120);
  expect(h.get('entry-price').value).toBe(105);
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.fetchMock.mock.calls.some(([url]) => url.endsWith('/preview'))).toBe(false);
  h.get('clear-lines').fire('click');
  expect(h.get('stop-loss').value).toBe('');
  h.get('draw-stop-loss').fire('click'); h.chart.pick(90);
  h.get('market').value = 'index'; h.get('symbol').value = 'DJI';
  h.get('symbol-form').fire('submit'); await settleUI();
  expect(h.get('draw-stop-loss').disabled).toBe(true);
  h.chart.pick(100, 'stop-loss');
  expect(h.get('stop-loss').value).toBe('');
  expect(placedOrders(h)).toHaveLength(0);
});

it('does not send an adjusted delivery when the chart confirmation is canceled', async () => {
  const h = multiAccountHarness(); h.run('trade-app.js'); await settleUI();
  const click = h.context.document.addEventListener.mock.calls.find(([type]: [string]) => type === 'click')[1];
  const target = new UIElement('button'); target.dataset = { action: 'adjust', id: 'account-delivery' };
  click({ target });
  h.get('draw-stop-loss').fire('click'); h.chart.pick(95);
  h.context.confirm.mockReturnValue(false);
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.context.confirm).toHaveBeenCalledWith(expect.stringContaining('止损 95'));
  expect(h.fetchMock.mock.calls.some(([url]) => url.endsWith('/adjust'))).toBe(false);
});

it('rejects a direct preview without a token even after the confirm action', async () => {
  const h = confirmationHarness({}); h.run('trade-app.js'); await settleUI();
  h.get('order-form').fire('submit'); await settleUI();
  h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(h.get('notice').textContent).toContain('缺少预览凭证');
  expect(placedOrders(h)).toHaveLength(0);
});

it('groups matching headlines across markets and keeps changed numbers and both sources', async () => {
  const h = uiHarness('', { mp_auth_token: 'user-token' });
  const row = { title: 'Apple reports revenue growth of 10%', publishedAt: '2026-12-12T11:00:00Z' };
  const recentNews = [
    { ...row, id: 'us', eventKey: 'first', source: 'WireOne', market: 'us' },
    { ...row, id: 'hk', eventKey: 'second', source: 'WireTwo', market: 'hk' },
    { ...row, id: 'new', title: 'Apple reports revenue growth of 11%', source: 'WireThree' },
    { ...row, id: 'demo', url: 'https://example.com/news/1', source: 'DemoWire' },
  ];
  h.fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200,
    json: async () => url === '/api/trade/overview' ? { recentNews } : {} }));
  h.run('trade-app.js'); await settleUI();
  expect(h.get('news-filter-count').textContent).toBe('精选 2 个事件');
  expect(h.get('news-feed').textContent).toMatch(/2 篇报道.*WireOne.*WireTwo.*11%/s);
  h.get('news-filter-commentary').checked = false; h.get('news-filter-commentary').fire('change');
  expect(h.get('news-feed').textContent).not.toContain('DemoWire');
});

it('toggles buy/sell and LO/MO controls, auto-fills limit price, hides price on MO, and reflects order type in confirmation', async () => {
  const h = confirmationHarness({
    previewToken: 'mo-preview', orderType: 'MO', normalizedQuantity: 10, price: 105, estimatedNotional: 1050,
    lotRuleNote: 'US whole shares', adjustmentWarnings: ['市价单将按市场最优价成交，实际成交价可能存在滑点'],
    riskCheck: { status: 'pass', gates: Array.from({ length: 5 }, (_, i) => ({ label: '检查 ' + i, status: 'pass' })) },
  });
  h.run('trade-app.js'); await settleUI();

  // Default state: LO + buy, auto-filled limit price from latest quote (105), sensible step & min
  expect(h.get('direction').value).toBe('buy');
  expect(h.get('direction-buy').attributes['aria-pressed']).toBe('true');
  expect(h.get('direction-sell').attributes['aria-pressed']).toBe('false');
  expect(h.get('order-type-lo').attributes['aria-pressed']).toBe('true');
  expect(h.get('order-type-mo').attributes['aria-pressed']).toBe('false');
  expect(h.get('entry-price-label').textContent).toBe('限价');
  expect(h.get('entry-price').value).toBe(105);
  expect(h.get('entry-price').min).toBe('0');
  expect(h.get('entry-price').step).toBe('0.01');
  expect(h.get('entry-price-wrap').hidden).toBe(false);
  expect(h.get('market-price-hint').hidden).toBe(true);
  expect(h.get('place-order').textContent).toBe('预览 · 限价买入');
  expect(h.get('place-order').className).toContain('btn-buy');
  expect(h.chart.setLevels).toHaveBeenLastCalledWith(expect.objectContaining({ entryPrice: 105, direction: 'buy' }), []);

  // Reject 0 or sub-tick price on LO and never draw 0 on chart
  h.get('entry-price').value = '0.000001';
  h.get('order-form').fire('input');
  expect(h.chart.setLevels).toHaveBeenLastCalledWith(expect.objectContaining({ entryPrice: 105 }), []);
  h.get('order-form').fire('submit'); await settleUI();
  expect(h.get('notice').textContent).toContain('最小变动价位');
  expect(h.fetchMock.mock.calls.some(([url]) => url === '/api/trade/orders/preview')).toBe(false);

  // Switch to sell + MO: hides & disables price input, shows market hint, updates button label & red style
  h.get('direction-sell').fire('click');
  expect(h.get('direction').value).toBe('sell');
  expect(h.get('direction-sell').attributes['aria-pressed']).toBe('true');
  expect(h.get('place-order').textContent).toBe('预览 · 限价卖出');
  expect(h.get('place-order').className).toContain('btn-sell');

  h.get('order-type-mo').fire('click');
  expect(h.get('order-type').value).toBe('MO');
  expect(h.get('order-type-mo').attributes['aria-pressed']).toBe('true');
  expect(h.get('entry-price-wrap').hidden).toBe(true);
  expect(h.get('entry-price').disabled).toBe(true);
  expect(h.get('market-price-hint').hidden).toBe(false);
  expect(h.get('market-price-hint').textContent).toContain('105');
  expect(h.get('place-order').textContent).toBe('预览 · 市价卖出');
  expect(h.get('draw-entry-price').disabled).toBe(true);
  expect(h.chart.setLevels).toHaveBeenLastCalledWith(expect.objectContaining({ entryPrice: 105, direction: 'sell' }), []);

  // Submit MO preview & verify payload omits entryPrice and modal shows MO details
  h.get('size-mode').value = 'quantity'; h.get('order-size').value = '10';
  h.get('order-form').fire('submit'); await settleUI();
  const previewBody = requestBody(h, '/api/trade/orders/preview', 'POST');
  expect(previewBody).toEqual({ broker: 'longbridge', orderType: 'MO', symbol: 'AAPL', market: 'us', direction: 'sell', quantity: 10 });
  expect(previewBody).not.toHaveProperty('entryPrice');
  expect(h.get('order-confirm-modal').open).toBe(true);
  expect(h.get('order-confirm-details').textContent).toContain('市价单 (MO)');
  expect(h.get('order-confirm-details').textContent).toContain('卖出 / 做空');
  expect(h.get('order-confirm-details').textContent).toContain('预估 105');
  expect(h.get('order-confirm-lot-note').textContent).toContain('滑点');
  expect(h.get('order-confirm-submit').textContent).toBe('确认卖出');
  expect(h.get('order-confirm-submit').className).toContain('btn-sell');

  // Confirm MO order
  h.get('order-confirm-submit').fire('click'); await settleUI();
  expect(requestBody(h, '/api/trade/orders', 'POST')).toEqual({
    broker: 'longbridge', orderType: 'MO', symbol: 'AAPL', market: 'us', direction: 'sell', quantity: 10, confirmed: true, previewToken: 'mo-preview',
  });

  // Switch back to LO & buy: price input re-enabled and step='any' on btc market
  h.get('order-type-lo').fire('click');
  h.get('direction-buy').fire('click');
  expect(h.get('entry-price-wrap').hidden).toBe(false);
  expect(h.get('entry-price').disabled).toBe(false);
  expect(h.get('place-order').textContent).toBe('预览 · 限价买入');
  h.get('benchmark-strip').children[2].fire('click'); await settleUI();
  expect(h.get('market').value).toBe('btc');
  expect(h.get('entry-price').step).toBe('any');
  expect(h.get('entry-price').value).toBe(90000);
});

it('keeps the account drawer closed by default and toggles via pill, ticket button, backdrop, Escape and A shortcut', async () => {
  expect(existsSync(path.join(root, 'public/trade-layout-preview.html'))).toBe(false);
  const h = multiAccountHarness(); h.run('trade-app.js'); await settleUI();
  const drawer = h.get('account-drawer');
  const backdrop = h.get('account-drawer-backdrop');
  const trigger = h.get('account-drawer-open');
  const keydown = h.context.document.addEventListener.mock.calls.find(([type]: [string]) => type === 'keydown')[1];

  // Closed by default
  expect(drawer.attributes['aria-hidden']).toBe('true');
  expect(drawer.classList.contains('open')).toBe(false);
  expect(backdrop.classList.contains('open')).toBe(false);
  expect(trigger.attributes['aria-expanded']).toBe('false');

  // Toggle open & close via topbar pill
  trigger.fire('click');
  expect(drawer.attributes['aria-hidden']).toBe('false');
  expect(drawer.classList.contains('open')).toBe(true);
  expect(backdrop.classList.contains('open')).toBe(true);
  expect(trigger.attributes['aria-expanded']).toBe('true');

  h.get('account-drawer-close').fire('click');
  expect(drawer.attributes['aria-hidden']).toBe('true');
  expect(drawer.classList.contains('open')).toBe(false);

  // Open via ticket switch-account button, close via backdrop
  h.get('ticket-switch-account').fire('click');
  expect(drawer.classList.contains('open')).toBe(true);
  backdrop.fire('click');
  expect(drawer.classList.contains('open')).toBe(false);

  // Open via A shortcut when focus is not in an input, close via Escape
  keydown({ key: 'a', target: new UIElement('BODY') });
  expect(drawer.classList.contains('open')).toBe(true);
  keydown({ key: 'Escape', target: new UIElement('BODY') });
  expect(drawer.classList.contains('open')).toBe(false);

  // Ignore A shortcut when focus is inside INPUT / TEXTAREA / SELECT
  for (const tag of ['INPUT', 'TEXTAREA', 'SELECT']) {
    keydown({ key: 'A', target: new UIElement(tag) });
    expect(drawer.classList.contains('open')).toBe(false);
  }
});

it('synchronizes topbar account pill, privacy masking and compact authenticated header state', async () => {
  const h = multiAccountHarness();
  h.get('login-email').value = 'neozheng2336@gmail.com';
  h.run('trade-app.js'); await settleUI();

  // Compact auth state when signed in
  expect(h.context.document.body.classList.contains('is-authenticated')).toBe(true);
  expect(h.get('topbar-user').hidden).toBe(false);
  expect(h.get('topbar-user-email').textContent).toBe('neozheng2336@gmail.com');

  // Topbar pill sync with aggregated account, active broker and WebSocket status
  expect(h.get('pill-net-assets').textContent).toBe('6,000 USD');
  expect(h.get('pill-position-pct').textContent).toBe('60%');
  expect(h.get('pill-active-broker').textContent).toBe('长桥');
  expect(h.get('pill-ws-dot').dataset.status).toBe('connecting');

  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'ready' }) }); await settleUI();
  expect(h.get('pill-ws-dot').dataset.status).toBe('connected');

  // Switching active broker updates topbar pill broker tag
  h.get('active-trading-broker').value = 'futu';
  h.get('active-trading-broker').fire('change');
  expect(h.get('pill-active-broker').textContent).toBe('富途牛牛');

  // Privacy mask toggle masks and unmasks monetary fields
  expect(h.get('privacy-mask-toggle').attributes['aria-pressed']).toBeUndefined();
  h.get('privacy-mask-toggle').fire('click');
  expect(h.get('privacy-mask-toggle').attributes['aria-pressed']).toBe('true');
  expect(h.get('privacy-mask-toggle').textContent).toBe('🙈');
  expect(h.get('pill-net-assets').textContent).toBe('****');
  expect(h.get('net-assets').textContent).toBe('****');
  expect(h.get('available-cash').textContent).toBe('****');
  expect(brokerCard(h, 'longbridge').textContent).toContain('****');
  expect(brokerCard(h, 'longbridge').textContent).not.toContain('1,000');

  h.get('privacy-mask-toggle').fire('click');
  expect(h.get('privacy-mask-toggle').attributes['aria-pressed']).toBe('false');
  expect(h.get('privacy-mask-toggle').textContent).toBe('👁');
  expect(h.get('pill-net-assets').textContent).toBe('6,000 USD');
  expect(h.get('net-assets').textContent).toBe('6,000 USD');
  expect(h.get('available-cash').textContent).toBe('2,400 USD');
  expect(brokerCard(h, 'longbridge').textContent).toContain('1,000 USD');

  // Topbar logout clears session and restores logged-out authbar state
  h.get('topbar-logout').fire('click');
  expect(h.context.document.body.classList.contains('is-authenticated')).toBe(false);
  expect(h.get('topbar-user').hidden).toBe(true);
  expect(h.get('pill-net-assets').textContent).toBe('—');
  expect(h.get('pill-position-pct').textContent).toBe('—');
  expect(h.get('pill-ws-dot').dataset.status).toBe('disconnected');
});

it('keeps waiting and triggered protections visible and prevents another close until the residual is confirmed', async () => {
  const h = multiAccountHarness();
  const baseFetch = h.fetchMock.getMockImplementation()!;
  const active = { id: 'p1', symbol: 'AAPL', market: 'us', status: 'active', quantity: 100, entryOrderId: 'entry' };
  const waiting = { ...active, id: 'p2', symbol: 'TSLA', status: 'pending_entry' };
  let stage = 'initial';
  let closes = 0;
  h.fetchMock.mockImplementation(async (url: string, options = {}) => {
    if (url === '/api/trade/protections/p1/close') {
      closes++;
      stage = 'disconnected';
      return { ok: true, status: 202, json: async () => ({
        closeRequested: true, protectionId: 'p1', orderId: 'exit-1', status: 'submitted',
      }) };
    }
    if (url !== '/api/trade/overview') return baseFetch(url, options);
    if (stage === 'disconnected') throw new Error('overview disconnected');
    const cleared = stage === 'cleared';
    const exit = { id: 'exit-1', orderRole: 'exit', symbol: 'AAPL', market: 'us', quantity: 100,
      status: cleared || stage === 'dispute' ? 'cancelled' : 'reconciliation', reviewRequired: stage === 'dispute',
      filledQuantity: cleared ? 20 : 0, protectionId: active.id };
    const protection = stage === 'initial' ? active : { ...active, takeProfitOrderId: exit.id,
      quantity: cleared ? 80 : 100, status: stage === 'review' ? 'triggered' : 'active' };
    return { ok: true, status: 200, json: async () => ({
      orders: stage === 'initial' ? [] : [exit], protections: [protection, waiting], recentNews: [],
    }) };
  });
  h.run('trade-app.js'); await settleUI();
  const panel = h.get('active-protections');
  const close = () => panel.children.flatMap(card => card.children).filter(button => button.dataset.action === 'close');
  const click = h.context.document.addEventListener.mock.calls.find(([type]: [string]) => type === 'click')[1];
  expect(panel.textContent).toContain('TSLA · 等待入场成交');
  expect(close()).toHaveLength(1);
  const target = close()[0];
  click({ target }); click({ target });
  await settleUI();
  expect(close()[0].disabled).toBe(true);
  click({ target });
  expect(closes).toBe(1);
  // Even a snapshot with a stale active protection must respect its unresolved exit.
  stage = 'stale';
  h.get('refresh').fire('click'); await settleUI();
  expect(close()[0].disabled).toBe(true);
  stage = 'review';
  h.get('refresh').fire('click'); await settleUI();
  expect(panel.textContent).toContain('请先核对券商结果');
  expect(panel.textContent).toContain('平仓单号 exit-1');
  expect(close()).toHaveLength(0);
  click({ target });
  expect(closes).toBe(1);
  stage = 'dispute';
  h.get('refresh').fire('click'); await settleUI();
  expect(close()[0].disabled).toBe(true);
  expect(panel.textContent).toContain('请先核对券商结果');
  stage = 'cleared';
  h.get('refresh').fire('click'); await settleUI();
  expect(panel.textContent).toContain('数量 80');
  expect(close()[0].disabled).toBe(false);
  expect(closes).toBe(1);
});

it('renders reconciliation unlock actions and resolves locked orders via API', async () => {
  const calls: Array<{ url: string; body?: string }> = [];
  let orderStatus = 'reconciliation';
  const h = multiAccountHarness();
  const baseFetch = h.fetchMock.getMockImplementation()!;
  h.fetchMock.mockImplementation(async (url: string, options: any = {}) => {
    calls.push({ url, body: options?.body ? String(options.body) : undefined });
    if (url === '/api/trade/overview') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          accountSnapshot: { broker: 'longbridge', totalAssets: 10000, availableCash: 5000, positions: [], totalPositionPct: 0, source: 'live' },
          signals: [],
          deliveries: [],
          orders: [{ id: 'rec-order-1', version: 3, symbol: 'AAPL.US', market: 'us', direction: 'buy', quantity: 10, filledQuantity: 0, status: orderStatus, orderRole: 'entry', createdAt: new Date().toISOString() }],
          protections: [],
          recentNews: [],
        }),
      };
    }
    if (url === '/api/trade/orders/rec-order-1/resolve-reconciliation') {
      const parsed = JSON.parse(String(options?.body || '{}'));
      orderStatus = parsed.resolution;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'rec-order-1', version: 3, symbol: 'AAPL.US', market: 'us', direction: 'buy', quantity: 10, filledQuantity: 0, status: orderStatus, orderRole: 'entry' }),
      };
    }
    return baseFetch(url, options);
  });
  h.context.confirm.mockReturnValue(true);
  h.run('trade-app.js'); await settleUI();

  const activeOrders = h.get('active-orders');
  const inputs: UIElement[] = [];
  const buttons: UIElement[] = [];
  const collect = (node: any) => {
    if (!node) return;
    if (String(node.tagName || '').toLowerCase() === 'button') buttons.push(node);
    if (String(node.tagName || '').toLowerCase() === 'input') inputs.push(node);
    for (const child of node.children || []) collect(child);
  };
  collect(activeOrders);
  const cancelBtn = buttons.find(btn => btn.textContent === '标记已撤单/解锁');
  const filledBtn = buttons.find(btn => btn.textContent === '标记已成交/解锁');
  expect(cancelBtn).toBeDefined();
  expect(filledBtn).toBeDefined();
  expect(cancelBtn!.dataset.action).toBe('resolve-reconciliation-cancelled');
  expect(filledBtn!.dataset.action).toBe('resolve-reconciliation-filled');

  const click = h.context.document.addEventListener.mock.calls.find(([type]: [string]) => type === 'click')[1];
  click({ target: cancelBtn });
  await settleUI();
  expect(calls.some(c => c.url.endsWith('/resolve-reconciliation'))).toBe(false);
  expect(inputs).toHaveLength(2);
  inputs[0].value = '0';
  inputs[1].value = 'receipt-01';
  click({ target: cancelBtn });
  await settleUI();
  const resolveCall = calls.find(c => c.url === '/api/trade/orders/rec-order-1/resolve-reconciliation');
  expect(resolveCall).toBeDefined();
  expect(JSON.parse(resolveCall!.body!)).toEqual({ resolution: 'cancelled', version: 3, filledQuantity: 0, evidenceRef: 'receipt-01' });
});
