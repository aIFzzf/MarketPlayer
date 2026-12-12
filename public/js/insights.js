(() => {
  'use strict';
  const markets = { us: '美股', hk: '港股', a: 'A 股', btc: 'BTC' };
  const horizons = { '15m': '15 分钟', '1h': '1 小时', '1d': '1 交易日', '3d': '3 交易日', '5d': '5 交易日' };
  const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  function score(rows, horizon) {
    const points = rows.map(row => row.outcomes[horizon]).filter(p => Number.isFinite(p?.signedReturnPct));
    const excess = points.filter(p => Number.isFinite(p.benchmarkReturnPct)).map(p => p.signedReturnPct - p.benchmarkReturnPct);
    const highs = points.map(p => p.favorablePct).filter(Number.isFinite);
    const lows = points.map(p => p.adversePct).filter(Number.isFinite);
    return { count: points.length, paired: excess.length, hit: mean(points.map(p => Number(p.signedReturnPct > 0) * 100)),
      change: mean(points.map(p => p.signedReturnPct)), excess: mean(excess),
      best: highs.length ? Math.max(...highs) : null, worst: lows.length ? Math.min(...lows) : null };
  }
  if (typeof module !== 'undefined' && module.exports) { module.exports = { score }; return; }
  const el = (tag, text, cls) => {
    const item = document.createElement(tag);
    if (text != null) item.textContent = text;
    if (cls) item.className = cls;
    return item;
  };
  const num = value => Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '—';
  const pct = n => Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(2) + '%' : '—';
  const tone = n => n > 0 ? 'up' : n < 0 ? 'down' : '';
  function metrics(...items) {
    const grid = el('div', null, 'metrics');
    for (const [label, value, color] of items) {
      const box = el('div', null, 'metric');
      box.append(el('small', label), el('b', value, color)); grid.append(box);
    }
    return grid;
  }
  function table(headers, rows) {
    if (!rows.length) return el('p', '当前筛选下暂无记录', 'panel empty');
    const scroll = el('div', null, 'scroll'), t = el('table'), head = t.createTHead().insertRow(), body = t.createTBody();
    headers.forEach(title => head.append(el('th', title)));
    rows.forEach(values => {
      const tr = body.insertRow();
      values.forEach(value => tr.insertCell().append(value ?? '—'));
    });
    scroll.append(t); return scroll;
  }
  function select(label, options, current, onChange) {
    const wrap = el('label', label), field = el('select');
    Object.entries(options).forEach(([v, text]) => field.add(new Option(text, v)));
    field.value = current; field.onchange = () => onChange(field.value); wrap.append(field); return wrap;
  }
  const view = document.querySelector('#view'), status = document.querySelector('#status');
  function signals(rows) {
    let horizon = '1d', dimension = 'market', fills = 'all';
    const controls = el('div', null, 'controls'), body = el('div');
    const labels = { market: '市场', model: '模型', event: '事件类型', confidence: '置信度' };
    function render() {
      const sample = rows.filter(row => fills === 'all' || row.hasFill === (fills === 'filled'));
      const groups = new Map();
      for (const row of sample) {
        const confidence = Math.min(90, Math.floor(Number(row.confidence) / 10) * 10);
        const key = { market: markets[row.market], model: row.research.model, event: row.eventType,
          confidence: confidence + '–' + (confidence === 90 ? 100 : confidence + 9) + '%' }[dimension] || '未分类';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      const total = score(sample, horizon);
      const hit = n => n == null ? '—' : n.toFixed(1) + '%';
      const detail = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([label, group]) => {
        const s = score(group, horizon), bar = el('span');
        if (s.count) { const meter = el('meter'); meter.max = 100; meter.value = s.hit; bar.append(meter); }
        bar.append(hit(s.hit));
        return [label, s.count + ' / ' + group.length, bar, el('span', pct(s.change), tone(s.change)),
          pct(s.excess), pct(s.best), pct(s.worst)];
      });
      body.replaceChildren(metrics(['可评估 / 信号总数', total.count + ' / ' + sample.length],
        ['方向命中率', hit(total.hit)], ['平均方向收益', pct(total.change), tone(total.change)],
        ['基准差 · ' + total.paired + ' 对', pct(total.excess), tone(total.excess)]),
      el('p', '仅统计当前账户最近 100 条已交付 AI 信号。方向收益为模拟值，未扣费用。成交筛选依据入场回报。'),
      el('h2', '按' + labels[dimension] + '比较'), table([labels[dimension], '样本 / 总数', '命中率', '平均收益', '平均基准差', '最大有利', '最大不利'], detail),
      el('p', '基准差按同方向比较标普 500、恒生指数或上证指数，单位为百分点。无配对数据时显示 —。极值来自可用行情样本。'),
      el('h2', '信号明细'), table(['标的', '生成时间', '方向', '模型', '参考价', '观察价', '模拟收益', '成交记录'],
        sample.map(row => {
          const point = row.outcomes[horizon];
          return [row.symbol, new Date(row.createdAt).toLocaleString('zh-CN'), row.direction === 'long' ? '多' : '空',
            row.research.model, num(row.research.referencePrice), num(point?.price), point ? pct(point.signedReturnPct) : '暂无样本',
            row.hasFill ? '已有成交' : '无成交记录'];
        })));
    }
    controls.append(select('观察期', horizons, horizon, v => { horizon = v; render(); }),
      select('分组', labels, dimension, v => { dimension = v; render(); }),
      select('成交', { all: '全部', filled: '已有成交', none: '无成交记录' }, fills, v => { fills = v; render(); }));
    view.replaceChildren(controls, body); render();
  }
  async function get(path, signal) {
    const response = await window.MarketAuth.fetch('/api/' + path, { signal });
    if (!response.ok) throw new Error('请求失败，请稍后重试');
    return response.json();
  }
  const tabs = {
    signals: async signal => { const rows = await get('trade/signal-outcomes', signal); return () => signals(rows); },
  };
  let active;
  async function load() {
    active?.abort();
    const { signal } = active = new AbortController();
    const tab = Object.hasOwn(tabs, location.hash.slice(1)) ? location.hash.slice(1) : 'signals';
    document.querySelectorAll('nav a').forEach(a => {
      if (a.hash === '#' + tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    view.replaceChildren();
    if (!window.MarketAuth.getToken()) { status.textContent = '请先返回交易工作台登录。'; return; }
    status.textContent = '正在读取数据…';
    try {
      const draw = await tabs[tab](signal);
      if (signal.aborted) return;
      draw(); status.textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN');
    } catch (err) { if (!signal.aborted) status.textContent = err.message; }
  }
  document.querySelector('#reload').onclick = load;
  window.addEventListener('hashchange', load);
  window.MarketAuth.subscribe(load); load();
})();
