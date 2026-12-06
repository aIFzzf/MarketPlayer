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
        middle: bar.close, upper: bar.high, lower: bar.low }));
      const duplicated = array => [...array.slice().reverse(), array[0], array[20], array[59]];
      const data = { candlesticks: duplicated(bars), macd: { series: duplicated(points) },
        ma: { 20: { series: duplicated(points) } }, bollinger: { series: duplicated(points) },
        chipDistribution: { bins: [{ price: 120, weight: .6 }, { price: 130, weight: .4 }] } };
      chart = new TradeChart(() => {});
      chart.setData(data);
      await pause();
      check(chart.candles.data().length === 60, 'duplicates were retained');
      check(chart.candles.data().every((bar, i, all) => !i || all[i - 1].time < bar.time), 'candles out of order');
      check(coloredPixels('price-chart', [[75, 217, 172]]) > 100, 'green candles blank');
      check(coloredPixels('price-chart', [[255, 124, 139]]) > 100, 'red candles blank');
      // One-pixel indicator lines are antialiased against the dark background.
      check(coloredPixels('macd-chart', [[130, 173, 255], [237, 187, 107]], 40) > 20, 'MACD blank');
      const overlay = document.getElementById('chip-overlay');
      const style = getComputedStyle(overlay);
      check(style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.pointerEvents === 'none', 'opaque/interactive overlay');
      const pixels = overlay.getContext('2d').getImageData(0, 0, overlay.width, overlay.height).data;
      check(pixels.some((value, i) => i % 4 === 3 && value > 0), 'chips blank');
      check(!pixels.some((value, i) => i % 4 === 3 && value === 255), 'chips cover the chart');
      const host = document.getElementById('price-chart');
      const macdHost = document.getElementById('macd-chart');
      host.style.width = '480px'; host.style.height = '330px';
      macdHost.style.width = '480px'; macdHost.style.height = '150px';
      await pause();
      check(chart.priceChart.chartElement().clientWidth === 480 && chart.priceChart.chartElement().clientHeight === 330, 'price resize failed');
      check(chart.macdChart.chartElement().clientWidth === 480 && chart.macdChart.chartElement().clientHeight === 150, 'MACD resize failed');
      check(coloredPixels('price-chart', [[75, 217, 172], [255, 124, 139]]) > 100, 'candles blank after resize');
      chart.setOverlays({ ma20: true, boll: true });
      chart.clear(); chart.setData(data);
      await pause();
      check(coloredPixels('price-chart', [[75, 217, 172], [255, 124, 139]]) > 100, 'candles blank after reload');
      check(errors.length === 0, errors.join('; '));
      check(!document.getElementById('chart-status').textContent.includes('失败'), 'chart reported failure');
      result.textContent = 'PASS: candles, MACD, chips, resize, clear/reload';
    } catch (error) { result.textContent = 'FAIL: ' + error.message; }
    finally { chart?.destroy(); }
  })();
});
