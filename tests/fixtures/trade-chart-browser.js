/* global TradeChart */
document.addEventListener('DOMContentLoaded', () => {
  const result = document.createElement('pre');
  result.id = 'render-result';
  document.body.append(result);
  const errors = [];
  window.addEventListener('error', event => errors.push(event.message));
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));
  const coloredPixels = (id, colors, tolerance = 0) => {
    let count = 0;
    document.querySelectorAll('#' + id + ' canvas').forEach(canvas => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        if (colors.some(color => color.every((value, channel) => Math.abs(pixels[i + channel] - value) <= tolerance))) count++;
      }
    });
    return count;
  };
  (async () => {
    let chart;
    try {
      check(window.LightweightCharts.version() === '4.2.0', 'wrong local library version');
      const bars = Array.from({ length: 60 }, (_, i) => ({ timestamp: 1704067200 + i * 86400,
        open: 100 + i, high: 108 + i, low: 96 + i, close: 100 + i + (i % 2 ? -3 : 5), volume: 0 }));
      const points = bars.map((bar, i) => ({ timestamp: bar.timestamp, dif: Math.sin(i / 5) * 3,
        dea: Math.cos(i / 5), histogram: Math.sin(i / 5) * 2, value: bar.close,
        middle: bar.close, upper: bar.high, lower: bar.low,
        k: 50 + 20 * Math.sin(i / 5), d: 50 + 10 * Math.cos(i / 5), j: 50 + 40 * Math.sin(i / 5) }));
      const duplicated = array => [...array.slice().reverse(), array[0], array[20], array[59]];
      const data = { candlesticks: duplicated(bars), macd: { series: duplicated(points) },
        ma: { 20: { series: duplicated(points) } }, bollinger: { series: duplicated(points) },
        ema: { 20: { series: duplicated(points) }, 120: { series: duplicated(points.map(point => ({ ...point, value: point.value - 5 }))) } },
        kdj: { series: duplicated(points) },
        technicalSignal: { chartMarkers: [{ timestamp: bars[10].timestamp, action: 'buy' }, { timestamp: bars[20].timestamp, action: 'sell' }] },
        chipDistribution: { bins: [{ price: 120, weight: .6 }, { price: 130, weight: .4 }] } };
      let picked;
      chart = new TradeChart((value, id) => { picked = { value, id }; });
      chart.setData(data);
      await pause();
      check(chart.candles.data().length === 60, 'duplicates were retained');
      check(chart.candles.data().every((bar, i, all) => !i || all[i - 1].time < bar.time), 'candles out of order');
      check(coloredPixels('price-chart', [[75, 217, 172]]) > 100, 'green candles blank');
      check(coloredPixels('price-chart', [[255, 124, 139]]) > 100, 'red candles blank');
      // One-pixel indicator lines are antialiased against the dark background.
      check(coloredPixels('macd-chart', [[130, 173, 255], [237, 187, 107]], 40) > 20, 'MACD blank');
      check(!document.getElementById('kdj-pane').hidden, 'KDJ hidden by default');
      check(document.getElementById('overlay-ema20').checked && document.getElementById('overlay-ema120').checked && document.getElementById('indicator-kdj').checked, 'EMA20/120/KDJ not checked by default');
      check(!document.getElementById('show-markers').checked, 'markers checked by default');
      chart.setKDJVisible(false);
      chart.priceChart.timeScale().setVisibleLogicalRange({ from: 10, to: 40 });
      chart.setKDJVisible(true);
      await pause();
      const revealedRange = chart.priceChart.timeScale().getVisibleLogicalRange();
      check(Math.abs(revealedRange.from - 10) < .01 && Math.abs(revealedRange.to - 40) < .01, 'KDJ reveal changed zoom');
      chart.resetZoom();
      chart.setOverlays({ ema20: true, ema120: true });
      await pause();
      check(chart.ema20.options().visible && chart.ema120.options().visible, 'EMA visibility failed');
      check(chart.ema20.data().length === 60 && chart.ema120.data().length === 60, 'EMA data missing');
      check(coloredPixels('price-chart', [[255, 146, 208]], 40) > 20, 'EMA120 blank');
      check(coloredPixels('kdj-chart', [[130, 173, 255], [237, 187, 107], [196, 154, 255]], 40) > 20, 'KDJ blank');
      chart.setActivity([], [{ createdAt: new Date(bars[15].timestamp * 1000).toISOString(), direction: 'buy' }]);
      const markers = chart.candles.markers();
      check(markers.length === 3, 'technical/AI markers missing');
      chart.setMarkerVisibility(false); check(chart.candles.markers().length === 0, 'markers not hidden');
      chart.setMarkerVisibility(true); check(JSON.stringify(chart.candles.markers()) === JSON.stringify(markers), 'markers not restored');
      chart.priceChart.timeScale().setVisibleLogicalRange({ from: 10, to: 30 });
      await pause();
      for (const pane of [chart.macdChart, chart.kdjChart]) {
        const range = pane.timeScale().getVisibleLogicalRange();
        check(Math.abs(range.from - 10) < .01 && Math.abs(range.to - 30) < .01, 'pane range not synchronized');
      }
      chart.resetZoom();
      await pause();
      const range = chart.priceChart.timeScale().getVisibleLogicalRange();
      check(range.from <= 0 && range.to >= 59, 'reset did not fit history');
      check(document.getElementById('chart-legend').textContent.includes('2024-02-29'), 'latest legend missing');
      const priceCanvas = document.getElementById('price-chart').querySelector('canvas').parentElement.lastElementChild;
      const bounds = priceCanvas.getBoundingClientRect();
      priceCanvas.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true,
        clientX: bounds.left, clientY: bounds.top }));
      priceCanvas.dispatchEvent(new MouseEvent('mousemove', { bubbles: true,
        clientX: bounds.left + chart.priceChart.timeScale().timeToCoordinate(bars[20].timestamp),
        clientY: bounds.top + chart.candles.priceToCoordinate(bars[20].close) }));
      await pause();
      check(document.getElementById('chart-legend').textContent.includes('2024-01-21'), 'historical crosshair legend missing');
      priceCanvas.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
      await pause();
      check(document.getElementById('chart-legend').textContent.includes('2024-02-29'), 'latest legend not restored');
      const overlay = document.getElementById('chip-overlay');
      const style = getComputedStyle(overlay);
      check(style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.pointerEvents === 'none', 'opaque/interactive overlay');
      const pixels = overlay.getContext('2d').getImageData(0, 0, overlay.width, overlay.height).data;
      check(pixels.some((value, i) => i % 4 === 3 && value > 0), 'chips blank');
      check(!pixels.some((value, i) => i % 4 === 3 && value === 255), 'chips cover the chart');
      const host = document.getElementById('price-chart');
      const macdHost = document.getElementById('macd-chart');
      const kdjHost = document.getElementById('kdj-chart');
      host.style.width = '480px'; host.style.height = '330px';
      macdHost.style.width = '480px'; macdHost.style.height = '150px';
      kdjHost.style.width = '480px'; kdjHost.style.height = '150px';
      await pause();
      check(chart.priceChart.chartElement().clientWidth === 480 && chart.priceChart.chartElement().clientHeight === 330, 'price resize failed');
      check(chart.macdChart.chartElement().clientWidth === 480 && chart.macdChart.chartElement().clientHeight === 150, 'MACD resize failed');
      check(chart.kdjChart.chartElement().clientWidth === 480 && chart.kdjChart.chartElement().clientHeight === 150, 'KDJ resize failed');
      chart.setKDJVisible(false); chart.setKDJVisible(true);
      await pause();
      check(coloredPixels('kdj-chart', [[130, 173, 255], [237, 187, 107]], 40) > 20, 'KDJ blank after reveal');
      check(coloredPixels('price-chart', [[75, 217, 172], [255, 124, 139]]) > 100, 'candles blank after resize');
      chart.setOverlays({ ma20: true, boll: true });
      chart.setLevels({ editable: true, direction: 'buy', entryPrice: 130, stopLossPrice: 120, takeProfitPrice: 150 }, []);
      await pause();
      const stop = document.getElementById('handle-stop-loss');
      check(!stop.hidden && stop.textContent.includes('120'), 'no stop handle');
      check(Math.abs(parseFloat(stop.style.top) - chart.candles.priceToCoordinate(120)) < 1, 'stop off scale');
      for (const id of ['loss-zone', 'profit-zone']) {
        const zone = document.getElementById(id);
        check(!zone.hidden && zone.clientHeight > 0, 'missing zone ' + id);
      }
      // Synthetic pointer events have no OS pointer to capture.
      stop.setPointerCapture = () => {};
      for (const [type, clientY] of [['pointerdown', 100], ['pointermove', 110], ['pointerup', 110]]) {
        stop.dispatchEvent(new PointerEvent(type, { clientY, pointerId: 3 }));
      }
      check(picked?.id === 'stop-loss' && picked.value < 120, 'drag did not update stop');
      chart.clear(); chart.setData(data);
      await pause();
      check(coloredPixels('price-chart', [[75, 217, 172], [255, 124, 139]]) > 100, 'candles blank after reload');
      check(stop.hidden && document.getElementById('profit-zone').hidden, 'old levels survived reload');
      check(errors.length === 0, errors.join('; '));
      check(!document.getElementById('chart-status').textContent.includes('失败'), 'chart reported failure');
      result.textContent = 'PASS: candles, EMA, MACD, KDJ, markers, legend, zoom, chips, resize, clear/reload';
    } catch (error) { result.textContent = 'FAIL: ' + error.message; }
    finally { chart?.destroy(); }
  })();
});
