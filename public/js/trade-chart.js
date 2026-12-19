/* global LightweightCharts */
(function () {
  'use strict';

  const reportError = error => {
    const status = document.getElementById('chart-status');
    if (status) status.textContent = '图表渲染失败 · ' + (error?.message || String(error));
  };

  const getSymbolKey = () => {
    const market = String(document.getElementById('market')?.value || 'us').trim().toLowerCase();
    const symbol = String(document.getElementById('symbol')?.value || '').trim().toUpperCase();
    return symbol ? `${market}:${symbol}` : '';
  };

  const getActiveTimeframe = data => {
    const fromData = typeof data?.timeframe === 'string' ? data.timeframe.trim() : '';
    if (fromData) return fromData;
    const activeBtn = typeof document.querySelector === 'function'
      ? document.querySelector('#timeframes [data-timeframe][aria-pressed="true"]')
      : null;
    return activeBtn?.getAttribute?.('data-timeframe') || activeBtn?.dataset?.timeframe || '1d';
  };

  // Also protect cached/other-provider data and each independently supplied indicator.
  // A Map keeps the last valid revision without mutating the response arrays.
  const orderedPoints = (points, fields, valid = () => true) => {
    const unique = new Map();
    for (const point of points || []) {
      if (!point || point.timestamp == null) continue;
      const timestamp = Number(point.timestamp);
      if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
      const normalized = { ...point, timestamp };
      if (!fields.every(key => point[key] != null && Number.isFinite(normalized[key] = Number(point[key])))) continue;
      if (!valid(normalized)) continue;
      unique.set(timestamp, normalized);
    }
    return [...unique.values()].sort((a, b) => a.timestamp - b.timestamp);
  };

  class OrderLevels {
    constructor(chart, onPrice) {
      this.chart = chart;
      this.host = document.getElementById('level-overlay');
      this.handles = [
        ['entry-price', 'entryPrice', '入场'],
        ['stop-loss', 'stopLossPrice', '止损', 'loss-zone'],
        ['take-profit', 'takeProfitPrice', '止盈', 'profit-zone'],
      ].map(([id, key, label, zone]) => {
        const button = document.getElementById('handle-' + id);
        const band = zone && document.getElementById(zone);
        button.title = '拖动调整' + label + '价，或点击后在图上重新定位';
        button.addEventListener('pointerdown', event => {
          if (this.drag || event.button !== 0 || !this.levels.editable) return;
          button.setPointerCapture(event.pointerId);
          this.drag = { id, pointer: event.pointerId, start: event.clientY, value: Number(this.levels[key]) };
        });
        const move = event => {
          const drag = this.drag;
          if (!drag || drag.pointer !== event.pointerId || drag.id !== id) return;
          const delta = event.clientY - drag.start;
          if (!drag.moved && Math.abs(delta) < 3) return;
          drag.moved = true;
          const y = chart.candles.priceToCoordinate(drag.value) + delta;
          const value = chart.candles.coordinateToPrice(Math.max(0, Math.min(chart.host.clientHeight, y)));
          if (value > 0) drag.price = Number(value.toFixed(6));
          this.draw();
        };
        button.addEventListener('pointermove', move);
        button.addEventListener('pointerup', event => {
          move(event);
          const drag = this.drag;
          if (!drag || drag.pointer !== event.pointerId || drag.id !== id) return;
          this.drag = null;
          if (drag.price > 0) onPrice(drag.price, id);
          else if (!drag.moved) document.getElementById('draw-' + id).click();
        });
        button.addEventListener('lostpointercapture', event => {
          if (this.drag?.pointer === event.pointerId) this.drag = null;
        });
        button.addEventListener('click', event => {
          if (event.detail === 0) document.getElementById('draw-' + id).click();
        });
        return { id, key, label, button, band };
      });
      this.levels = {};
    }

    draw() {
      const { candles, priceChart, bars } = this.chart;
      const levels = this.levels;
      if (!levels.editable) this.drag = null;
      const points = this.handles.map(({ id, key }) => {
        const price = this.drag?.id === id && this.drag.price ? this.drag.price : Number(levels[key]);
        const y = bars.length && price > 0 ? candles.priceToCoordinate(price) : null;
        return { price, y };
      });
      const axis = priceChart.priceScale('right').width();
      const signature = JSON.stringify([points, axis, levels.editable, levels.direction, this.drag?.id]);
      if (signature === this.signature) return;
      this.signature = signature;
      this.host.style.right = axis + 'px';
      const entry = points[0];
      this.handles.forEach(({ button, band, label, id }, i) => {
        const { price, y } = points[i];
        button.hidden = !levels.editable || y == null;
        if (!button.hidden) {
          button.textContent = label + ' ' + Number(price.toFixed(6));
          button.style.top = y + 'px';
          button.classList.toggle('dragging', this.drag?.id === id);
        }
        if (!band) return;
        const sign = (levels.direction === 'sell' ? -1 : 1) * (i === 1 ? -1 : 1);
        band.hidden = y == null || entry.y == null || (price - entry.price) * sign <= 0;
        if (!band.hidden) {
          band.style.top = Math.min(entry.y, y) + 'px';
          band.style.height = Math.abs(entry.y - y) + 'px';
        }
      });
    }
  }

  // v4 uses separate charts for panes. Keep their logical time ranges in sync.
  window.TradeChart = class TradeChart {
    constructor(onPrice) {
      try { this.initialize(onPrice); } catch (error) {
        this.destroy();
        reportError(error);
        throw error;
      }
    }

    initialize(onPrice) {
      if (!window.LightweightCharts) throw new Error('图表库加载失败，请刷新页面重试。');
      this.host = document.getElementById('price-chart');
      this.macdHost = document.getElementById('macd-chart');
      this.kdjHost = document.getElementById('kdj-chart');
      this.kdjPane = document.getElementById('kdj-pane');
      this.legend = document.getElementById('chart-legend');
      this.canvas = document.getElementById('chip-overlay');
      this.bars = [];
      this.lines = [];
      this.orders = [];
      this.signals = [];
      this.chips = null;
      this.technicalMarkers = [];
      this.backtestMarkers = [];
      this.markersVisible = true;
      this.overlayOptions = { ma20: false, boll: false, ema20: false, ema120: false };
      // v4 may mutate options. Give each chart its own nested options and size;
      // hidden/not-yet-laid-out hosts must never create a zero-sized canvas.
      const options = (host, height) => ({
        width: host.clientWidth || host.parentElement?.clientWidth || 640,
        height: host.clientHeight || height,
        layout: { background: { color: '#131d2b' }, textColor: '#94a6bd', fontSize: 11 },
        grid: { vertLines: { color: '#1d2a3c' }, horzLines: { color: '#1d2a3c' } },
        rightPriceScale: { borderColor: '#263548', minimumWidth: 72 },
        timeScale: { borderColor: '#263548', rightOffset: 5, fixLeftEdge: false, fixRightEdge: false },
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
        crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
      });
      this.priceChart = LightweightCharts.createChart(this.host, options(this.host, 420));
      this.macdChart = LightweightCharts.createChart(this.macdHost, options(this.macdHost, 165));
      this.kdjChart = LightweightCharts.createChart(this.kdjHost, options(this.kdjHost, 165));
      this.panes = [[this.priceChart, this.host], [this.macdChart, this.macdHost], [this.kdjChart, this.kdjHost]];
      this.candles = this.priceChart.addCandlestickSeries({ upColor: '#4bd9ac', downColor: '#ff7c8b', borderVisible: false, wickUpColor: '#4bd9ac', wickDownColor: '#ff7c8b' });
      this.candles.priceScale().applyOptions({ scaleMargins: { top: .08, bottom: .25 } });
      const overlayLine = color => this.priceChart.addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: false });
      this.ma20 = overlayLine('#edbb6b');
      this.boll = { middle: overlayLine('#a99aff'), upper: overlayLine('#7099bb'), lower: overlayLine('#7099bb') };
      this.ema20 = overlayLine('#4bd9ac');
      this.ema120 = overlayLine('#ff92d0');
      this.volume = this.priceChart.addHistogramSeries({ priceScaleId: 'volume', priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false });
      this.volume.priceScale().applyOptions({ scaleMargins: { top: .8, bottom: 0 } });
      this.dif = this.macdChart.addLineSeries({ color: '#82adff', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
      this.dea = this.macdChart.addLineSeries({ color: '#edbb6b', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
      this.histogram = this.macdChart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false });
      this.kdj = Object.fromEntries([['k', '#82adff'], ['d', '#edbb6b'], ['j', '#c49aff']].map(([key, color]) =>
        [key, this.kdjChart.addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false })]));
      this.quoteLine = this.candles.createPriceLine({ price: 1, color: '#94a6bd', lineWidth: 1, lineStyle: 2, title: '实时', lineVisible: false, axisLabelVisible: false });
      let syncing = false;
      this.panes.forEach(([source]) => source.timeScale().subscribeVisibleLogicalRangeChange(range => {
        if (!range || syncing) return;
        syncing = true;
        try {
          this.panes.forEach(([target]) => { if (source !== target) target.timeScale().setVisibleLogicalRange(range); });
          this.scheduleRedraw();
        } catch (error) { reportError(error); } finally { syncing = false; }
      }));
      this.panes.forEach(([chart]) => chart.subscribeCrosshairMove(param => this.updateLegend(param.time)));
      if (document.getElementById('level-overlay')) this.orderLevels = new OrderLevels(this, onPrice);
      const drawingCanvas = document.getElementById('drawing-overlay');
      if (window.TradeDrawings && drawingCanvas) {
        this.drawings = new window.TradeDrawings.DrawingController({
          priceChart: this.priceChart,
          candles: this.candles,
          host: this.host,
          wrap: this.host.parentElement,
          canvas: drawingCanvas,
          toolbar: document.getElementById('drawing-toolbar'),
          toggleBtn: document.getElementById('draw-toolbar-toggle'),
          floatBar: document.getElementById('drawing-float-bar'),
          getBars: () => this.bars,
          onRequestRedraw: () => this.scheduleRedraw(),
        });
        const initialSymbolKey = getSymbolKey();
        if (initialSymbolKey) this.drawings.setSymbolKey(initialSymbolKey);
        if (typeof this.drawings.setTimeframe === 'function') {
          this.drawings.setTimeframe(getActiveTimeframe());
        }
      }
      this.priceChart.subscribeClick(param => {
        if (this.drawings?.shouldBlockChartClick?.()) return;
        if (!param.point) return;
        const price = this.candles.coordinateToPrice(param.point.y);
        if (price > 0) onPrice(Number(price.toFixed(6)));
      });
      this.resizeObserver = new ResizeObserver(() => {
        try {
          for (const [chart, host] of this.panes) {
            // Retain the last usable size while hidden; the observer retries on reveal.
            if (host.clientWidth > 0 && host.clientHeight > 0) chart.resize(host.clientWidth, host.clientHeight);
          }
          this.chipSignature = '';
          this.scheduleRedraw();
        } catch (error) { reportError(error); }
      });
      this.resizeObserver.observe(this.host);
      this.resizeObserver.observe(this.macdHost);
      this.resizeObserver.observe(this.kdjHost);
      this.frameId = null;
      this.redrawDirty = false;
      this.onHostInteraction = event => {
        if (event.type === 'pointermove' && !event.buttons) return;
        this.scheduleRedraw();
      };
      this.hostInteractionEvents = ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'dblclick'];
      if (typeof this.host?.addEventListener === 'function') {
        this.hostInteractionEvents.forEach(type => this.host.addEventListener(type, this.onHostInteraction, { passive: true }));
      }
      this.scheduleRedraw();
      // Canvas painting inside the library happens asynchronously, outside setData.
      this.onChartError = event => {
        if (/\/(?:lightweight-charts|trade-chart)\.js(?:[?:]|$)/.test(event.filename || '')
          || /lightweight-charts\.js/.test(event.error?.stack || '')) reportError(event.error || event.message);
      };
      window.addEventListener('error', this.onChartError);
    }

    scheduleRedraw() {
      this.redrawDirty = true;
      if (this.frameId != null) return;
      this.frameId = requestAnimationFrame(() => {
        this.frameId = null;
        if (!this.redrawDirty) return;
        this.redrawDirty = false;
        try {
          this.drawChips();
          this.drawings?.draw();
          this.orderLevels?.draw();
        } catch (error) { reportError(error); }
      });
    }

    setData(data) {
      try { this.applyData(data); } catch (error) {
        reportError(error);
        throw error;
      }
    }

    applyData(data) {
      this.bars = orderedPoints(data.candlesticks, ['open', 'high', 'low', 'close'],
        bar => bar.high >= bar.low && bar.open >= bar.low && bar.open <= bar.high && bar.close >= bar.low && bar.close <= bar.high);
      this.barIndexes = new Map(this.bars.map((bar, index) => [bar.timestamp, index]));
      this.candles.setData(this.bars.map(bar => ({ time: bar.timestamp, open: Number(bar.open), high: Number(bar.high), low: Number(bar.low), close: Number(bar.close) })));
      this.volume.setData(this.bars.map(bar => ({ time: bar.timestamp, value: Number.isFinite(Number(bar.volume)) ? Math.max(0, Number(bar.volume)) : 0, color: bar.close >= bar.open ? '#4bd9ac55' : '#ff7c8b55' })));
      const macd = orderedPoints(data.macd?.series, ['dif', 'dea', 'histogram']);
      this.dif.setData(macd.map(point => ({ time: point.timestamp, value: point.dif })));
      this.dea.setData(macd.map(point => ({ time: point.timestamp, value: point.dea })));
      this.histogram.setData(macd.map(point => ({ time: point.timestamp, value: point.histogram, color: point.histogram >= 0 ? '#4bd9ac99' : '#ff7c8b99' })));
      this.ma20.setData(orderedPoints(data.ma?.[20]?.series, ['value']).map(point => ({ time: point.timestamp, value: point.value })));
      for (const period of [20, 120]) {
        this['ema' + period].setData(orderedPoints(data.ema?.[period]?.series, ['value']).map(point => ({ time: point.timestamp, value: point.value })));
      }
      const kdj = orderedPoints(data.kdj?.series, ['k', 'd', 'j']);
      Object.entries(this.kdj).forEach(([key, series]) => series.setData(kdj.map(point => ({ time: point.timestamp, value: point[key] }))));
      const boll = orderedPoints(data.bollinger?.series, ['middle', 'upper', 'lower']);
      Object.entries(this.boll).forEach(([key, series]) => series.setData(boll.map(point => ({ time: point.timestamp, value: point[key] }))));
      this.technicalMarkers = data.technicalSignal?.chartMarkers || [];
      this.chips = data.chipDistribution;
      this.chipSignature = '';
      if (this.drawings) {
        const symbolKey = getSymbolKey();
        if (symbolKey) this.drawings.setSymbolKey(symbolKey);
        if (typeof this.drawings.setTimeframe === 'function') {
          this.drawings.setTimeframe(getActiveTimeframe(data));
        }
        this.drawings.onDataChanged();
      }
      this.resetZoom();
      this.updateLegend();
      this.renderMarkers();
      this.scheduleRedraw();
    }

    setOverlays(options) {
      Object.assign(this.overlayOptions, options);
      this.ma20.applyOptions({ visible: this.overlayOptions.ma20 });
      this.ema20.applyOptions({ visible: this.overlayOptions.ema20 });
      this.ema120.applyOptions({ visible: this.overlayOptions.ema120 });
      Object.values(this.boll).forEach(series => series.applyOptions({ visible: this.overlayOptions.boll }));
      this.scheduleRedraw();
    }

    setKDJVisible(visible) {
      // Resizing a previously hidden chart can itself emit a range change.
      const range = this.priceChart.timeScale().getVisibleLogicalRange();
      this.kdjPane.hidden = !visible;
      if (visible) {
        const { clientWidth, clientHeight } = this.kdjHost;
        if (clientWidth > 0 && clientHeight > 0) this.kdjChart.resize(clientWidth, clientHeight);
        if (range) this.kdjChart.timeScale().setVisibleLogicalRange(range);
      }
      this.scheduleRedraw();
    }

    setMarkerVisibility(visible) {
      this.markersVisible = Boolean(visible);
      this.renderMarkers();
    }

    resetZoom() {
      this.panes.forEach(([chart]) => {
        chart.priceScale('right').applyOptions({ autoScale: true });
        chart.timeScale().fitContent();
      });
      this.scheduleRedraw();
    }

    updateLegend(time) {
      if (!this.legend) return;
      const index = this.barIndexes?.get(time) ?? this.bars.length - 1;
      const bar = this.bars[index];
      if (!bar) { this.legend.textContent = '日期 — · 开 O — · 高 H — · 低 L — · 收 C — · 量 V — · 涨跌幅 —'; return; }
      const number = value => Number.isFinite(Number(value)) && value != null ? Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 6 }) : '—';
      const previous = this.bars[index - 1]?.close;
      const change = previous ? (bar.close - previous) / Math.abs(previous) * 100 : null;
      const date = new Date(bar.timestamp * 1000).toISOString().slice(0, 10);
      this.legend.textContent = '日期 ' + date + ' · 开 O ' + number(bar.open) + ' · 高 H ' + number(bar.high)
        + ' · 低 L ' + number(bar.low) + ' · 收 C ' + number(bar.close) + ' · 量 V ' + number(bar.volume)
        + ' · 涨跌幅 ' + (change === null ? '—' : (change >= 0 ? '+' : '') + change.toFixed(2) + '%');
    }

    setQuote(quote) {
      if (!(Number(quote?.price) > 0)) return;
      this.lastPrice = Number(quote.price);
      this.quoteLine.applyOptions({ price: this.lastPrice, lineVisible: true, axisLabelVisible: true });
      this.chipSignature = '';
      this.scheduleRedraw();
    }

    setLevels(levels, protections) {
      if (this.orderLevels) this.orderLevels.levels = levels;
      this.lines.forEach(line => this.candles.removePriceLine(line));
      this.lines = [];
      const prices = [];
      const add = (value, title, color, lineStyle) => {
        if (!(Number(value) > 0)) return;
        prices.push(Number(value));
        this.lines.push(this.candles.createPriceLine({ price: Number(value), title, color, lineStyle, lineWidth: 1, axisLabelVisible: true }));
      };
      for (const p of protections) {
        add(p.entryPrice, '持仓 Entry', '#9aabbe', 1);
        add(p.stopLossPrice, '保护 SL', '#ff7c8b', 1);
        add(p.takeProfitPrice, '保护 TP', '#4bd9ac', 1);
      }
      add(levels.entryPrice, 'Entry', '#82adff', 0);
      add(levels.stopLossPrice, 'SL', '#ff7c8b', 2);
      add(levels.takeProfitPrice, 'TP', '#4bd9ac', 2);
      // PriceLines do not affect v4 autoscaling; keep ticket/protection levels visible.
      this.candles.applyOptions({ autoscaleInfoProvider: original => {
        const info = original();
        if (!info || !prices.length) return info;
        return { ...info, priceRange: { minValue: Math.min(info.priceRange.minValue, ...prices), maxValue: Math.max(info.priceRange.maxValue, ...prices) } };
      } });
      this.scheduleRedraw();
    }

    setActivity(orders, signals) {
      this.orders = orders;
      this.signals = signals;
      this.renderMarkers();
    }

    setBacktestTrades(trades) {
      const markers = [];
      const add = (value, direction) => {
        if (value == null || value === '') return;
        let timestamp = typeof value === 'number' ? value : /^\d+(\.\d+)?$/.test(value) ? Number(value) : Date.parse(value) / 1000;
        if (timestamp > 1e12) timestamp /= 1000;
        if (Number.isFinite(timestamp) && timestamp > 0 && ['buy', 'sell'].includes(direction)) markers.push({ timestamp, direction });
      };
      for (const trade of Array.isArray(trades) ? trades : []) {
        if (!trade) continue;
        // Accept individual fills/markers as well as completed entry/exit trades.
        const entry = trade.entryTime ?? trade.entryTimestamp ?? trade.buyTime;
        const exit = trade.exitTime ?? trade.exitTimestamp ?? trade.sellTime;
        if (entry != null || exit != null) {
          const short = trade.direction === 'short' || trade.direction === 'sell';
          add(entry, short ? 'sell' : 'buy'); add(exit, short ? 'buy' : 'sell');
        } else add(trade.timestamp ?? trade.time ?? trade.createdAt, trade.action ?? trade.side ?? trade.direction);
      }
      this.backtestMarkers = markers;
      this.renderMarkers();
    }

    renderMarkers() {
      if (!this.markersVisible || !this.bars.length) { this.candles.setMarkers([]); return; }
      const last = this.bars[this.bars.length - 1].timestamp;
      const markers = [];
      const add = (item, isSignal) => {
        const timestamp = new Date(item.createdAt).getTime() / 1000;
        if (!Number.isFinite(timestamp) || timestamp < this.bars[0].timestamp) return;
        // Events map to the bar containing them, including weekly/monthly bars.
        let time = last;
        for (let i = this.bars.length - 1; i >= 0; i--) {
          if (this.bars[i].timestamp <= timestamp) { time = this.bars[i].timestamp; break; }
        }
        const buy = item.direction === 'buy' || item.direction === 'long';
        const role = item.orderRole;
        markers.push({ time, position: buy ? 'belowBar' : 'aboveBar', color: isSignal ? '#82adff' : buy ? '#4bd9ac' : '#ff7c8b', shape: buy ? 'arrowUp' : 'arrowDown', text: isSignal ? 'AI建议' : role === 'stop_loss' ? '止损' : role === 'take_profit' ? '止盈' : buy ? '买入' : '卖出' });
      };
      this.technicalMarkers.forEach(item => {
        if (!Number.isFinite(item.timestamp) || item.timestamp < this.bars[0].timestamp || item.timestamp > last) return;
        const time = this.bars.slice().reverse().find(bar => bar.timestamp <= item.timestamp).timestamp;
        const buy = item.action === 'buy';
        markers.push({ time, position: buy ? 'belowBar' : 'aboveBar', color: buy ? '#edbb6b' : '#c49aff', shape: buy ? 'arrowUp' : 'arrowDown', text: buy ? 'tech_buy' : 'tech_sell' });
      });
      this.backtestMarkers.forEach(item => {
        if (item.timestamp < this.bars[0].timestamp || item.timestamp > last) return;
        const time = this.bars.slice().reverse().find(bar => bar.timestamp <= item.timestamp).timestamp;
        const buy = item.direction === 'buy';
        markers.push({ time, position: buy ? 'belowBar' : 'aboveBar', color: buy ? '#f5c66e' : '#c49aff', shape: buy ? 'arrowUp' : 'arrowDown', text: buy ? '回测买入' : '回测卖出' });
      });
      this.signals.forEach(item => add(item, true));
      this.orders.filter(item => ['filled', 'partial_filled', 'submitted'].includes(item.status)).forEach(item => add(item, false));
      this.candles.setMarkers(markers.sort((a, b) => a.time - b.time));
    }

    drawChips() {
      const width = this.host.clientWidth;
      const height = this.host.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      const bins = this.chips?.bins || [];
      const coordinates = bins.map(bin => this.candles.priceToCoordinate(Number(bin.price)));
      const signature = JSON.stringify([width, height, dpr, coordinates, this.lastPrice]);
      if (signature === this.chipSignature) return;
      this.chipSignature = signature;
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
      this.canvas.style.width = width + 'px';
      this.canvas.style.height = height + 'px';
      const ctx = this.canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(dpr, dpr);
      // Reserve the actual price axis width: bars share candle price coordinates.
      const right = width - this.priceChart.priceScale('right').width();
      const maxWidth = Math.max(0, Math.min(125, right * .25));
      const peak = Math.max(0, ...bins.map(bin => Number(bin.weight)));
      if (!peak) return;
      bins.forEach((bin, index) => {
        const y = coordinates[index];
        if (y === null || y < 0 || y > height) return;
        const neighbor = coordinates[index + 1] ?? coordinates[index - 1];
        const barHeight = neighbor == null ? 3 : Math.max(1, Math.min(height, Math.abs(neighbor - y) * .9));
        const barWidth = Number(bin.weight) / peak * maxWidth;
        ctx.fillStyle = Number(bin.price) <= (this.lastPrice || this.bars[this.bars.length - 1]?.close) ? '#4bd9ac55' : '#ff7c8b55';
        ctx.fillRect(right - barWidth, y - barHeight / 2, barWidth, barHeight);
      });
    }

    clear() {
      if (this.orderLevels) this.orderLevels.drag = null;
      this.backtestMarkers = [];
      this.setData({ candlesticks: [] });
      this.lastPrice = null;
      this.drawChips();
      this.quoteLine.applyOptions({ lineVisible: false, axisLabelVisible: false });
      this.setActivity([], []);
      this.setLevels({}, []);
      if (this.drawings) {
        this.drawings.setSymbolKey(getSymbolKey());
        if (typeof this.drawings.setTimeframe === 'function') {
          this.drawings.setTimeframe(getActiveTimeframe());
        }
        this.drawings.onDataChanged();
      }
      this.scheduleRedraw();
    }

    destroy() {
      if (this.frameId != null) cancelAnimationFrame(this.frameId);
      this.frameId = null;
      this.redrawDirty = false;
      if (typeof this.host?.removeEventListener === 'function' && this.onHostInteraction && this.hostInteractionEvents) {
        this.hostInteractionEvents.forEach(type => this.host.removeEventListener(type, this.onHostInteraction));
      }
      this.drawings?.destroy();
      this.drawings = null;
      this.resizeObserver?.disconnect();
      if (this.onChartError) window.removeEventListener('error', this.onChartError);
      this.priceChart?.remove();
      this.macdChart?.remove();
      this.kdjChart?.remove();
    }
  };
})();
