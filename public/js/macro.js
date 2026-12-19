(function () {
  'use strict';
  const indicators = {
    US10Y: ['美债 10 年', '%', '日'], US2Y: ['美债 2 年', '%', '日'],
    NASDAQ: ['纳斯达克综合', '点', '日'], BTC: ['比特币', '美元', '日'],
    WALCL: ['美联储总资产', '十亿美元', '周'], WDTGAL: ['财政部账户 TGA', '十亿美元', '周'],
    RRPONTSYD: ['隔夜逆回购', '十亿美元', '日'], M2SL: ['美国 M2', '十亿美元', '月'],
    CPIAUCSL: ['CPI 同比 · 季调', '%', '月'], PCEPI: ['PCE 同比 · 季调', '%', '月'],
    PAYEMS: ['非农就业月增', '千人', '月'], UNRATE: ['失业率', '%', '月'],
    DXY: ['美元指数', '点', '日'], VIX: ['VIX', '点', '日'],
    GOLD: ['黄金期货', '美元/盎司', '日'], WTI: ['WTI 原油期货', '美元/桶', '日']
  };
  const ids = Object.keys(indicators);
  const names = Object.fromEntries(ids.map(id => [id, indicators[id][0]]));
  const modes = { single: 'A 原值', index: '双线对比（起始日基准=100）', diff: 'A − B', ratio: 'A ÷ B' };
  const periods = { 90: '近 90 天', 365: '近 1 年', 1095: '近 3 年' };
  function compare(a, b, mode, days) {
    const other = new Map(b.map(r => [r.day, r.value]));
    const pairs = a.filter(r => mode === 'single' || other.has(r.day));
    if (!pairs.length) return [];
    const start = Date.parse(pairs.at(-1).day) - days * 86400000;
    const rows = pairs.filter(r => Date.parse(r.day) >= start);
    const x = rows[0].value, y = other.get(rows[0].day);
    if (mode === 'index' && (x <= 0 || y <= 0)) return [];
    return rows.map(({ day, value }) => {
      const v = other.get(day);
      if (mode === 'index') return { day, values: [100 * value / x, 100 * v / y] };
      if (mode === 'ratio') return { day, values: [v === 0 ? null : value / v] };
      return { day, values: [mode === 'diff' ? value - v : value] };
    });
  }
  function triggered(rule, data) {
    return !!rule && !data?.stale && Number.isFinite(data?.rows.at(-1)?.value) &&
      (rule.above ? data.rows.at(-1).value >= rule.limit : data.rows.at(-1).value <= rule.limit);
  }
  if (typeof module !== 'undefined' && module.exports) { module.exports = { compare, triggered, ids }; return; }
  const el = (tag, text, cls) => {
    const item = document.createElement(tag);
    if (text != null) item.textContent = text;
    if (cls) item.className = cls;
    return item;
  };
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
  const fmt = n => Number.isFinite(n) ? n.toLocaleString('zh-CN', { maximumFractionDigits: 4 }) : '—';
  const colors = ['#7bb5ff', '#f2bf70'];
  function graph(rows, output, width) {
    const small = !output, w = small ? 220 : Math.max(280, width), h = small ? 46 : 252;
    const left = small ? 0 : 78, top = small ? 3 : 14, bottom = h - (small ? 3 : 28);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    function add(tag, props, text) {
      const node = document.createElementNS(svg.namespaceURI, tag);
      for (const [key, value] of Object.entries(props)) node.setAttribute(key, value);
      if (text) node.textContent = text;
      svg.append(node); return node;
    }
    const values = rows.flatMap(r => r.values).filter(Number.isFinite);
    let low = Math.min(...values), high = Math.max(...values);
    if (high === low) { high += 1; low -= 1; }
    const first = Date.parse(rows[0].day), span = Date.parse(rows.at(-1).day) - first;
    const x = r => left + (w - left - 3) * (span ? (Date.parse(r.day) - first) / span : 0.5);
    const y = v => bottom - (bottom - top) * (v - low) / (high - low);
    if (!small) {
      for (let i = 0; i <= 4; i++) {
        const v = low + (high - low) * i / 4;
        add('line', { x1: left, x2: w, y1: y(v), y2: y(v), stroke: '#26354a' });
        add('text', { x: left - 8, y: y(v) + 4, 'text-anchor': 'end' }, fmt(+v.toPrecision(6)));
      }
      if (low < 0 && high > 0) add('line', { x1: left, x2: w, y1: y(0), y2: y(0), stroke: '#8296ab', 'stroke-dasharray': '4 4' });
      add('text', { x: left, y: h - 4 }, rows[0].day);
      if (span) add('text', { x: w, y: h - 4, 'text-anchor': 'end' }, rows.at(-1).day);
    }
    rows[0].values.forEach((_, i) => {
      let path = '', move = true;
      for (const row of rows) {
        const v = row.values[i];
        if (!Number.isFinite(v)) { move = true; continue; }
        path += (move ? 'M' : 'L') + x(row) + ' ' + y(v);
        if (move || row === rows.at(-1)) add('circle', { cx: x(row), cy: y(v), r: 2.5, fill: colors[i] });
        move = false;
      }
      add('path', { d: path, fill: 'none', stroke: colors[i], 'stroke-width': 1.8 });
    });
    if (!small) {
      const cursor = add('line', { y1: top, y2: bottom, stroke: '#7188a5' });
      function show(row) {
        cursor.setAttribute('x1', x(row)); cursor.setAttribute('x2', x(row));
        output.textContent = row.day + '　' + row.values.map(fmt).join('　/　');
      }
      svg.onpointermove = e => {
        const r = svg.getBoundingClientRect(), pos = (e.clientX - r.left) * w / r.width;
        show(rows.reduce((a, b) => Math.abs(x(a) - pos) < Math.abs(x(b) - pos) ? a : b));
      };
      svg.onpointerleave = () => show(rows.at(-1));
      svg.setAttribute('fill', '#a0b2c9'); svg.setAttribute('font-size', '12');
      show(rows.at(-1));
    }
    return svg;
  }

  const key = 'mp.macro.v1';
  let saved;
  try { saved = JSON.parse(localStorage.getItem(key)); } catch { /* Storage is optional. */ }
  let a = ids.includes(saved?.a) ? saved.a : 'US10Y', b = ids.includes(saved?.b) ? saved.b : 'NASDAQ';
  let mode = Object.hasOwn(modes, saved?.mode) ? saved.mode : 'index';
  let days = Object.hasOwn(periods, saved?.days) ? saved.days : '365';
  const order = [...new Set([...(Array.isArray(saved?.order) ? saved.order.filter(id => ids.includes(id)) : []), ...ids])];
  const rules = Object.fromEntries(ids.filter(id => Number.isFinite(saved?.rules?.[id]?.limit)).map(id => [id, saved.rules[id]]));
  function save() {
    try { localStorage.setItem(key, JSON.stringify({ a, b, mode, days, order, rules })); }
    catch { status.textContent = '浏览器无法保存偏好，本次设置仅当前页面有效。'; }
  }
  function button(label, action) {
    const btn = el('button', label); btn.onclick = action; return btn;
  }
  function monitor(data) {
    const panel = el('section', null, 'panel'), board = el('section', null, 'metrics'), alerts = el('div');
    panel.id = 'chart'; board.id = 'board'; alerts.id = 'alerts';
    view.append(panel, el('h2', '指标列表'), el('p', '点名称查看原值，拖动卡片或点箭头排序。迷你图显示最近 36 次观测。'), alerts, board);
    function move(id, pos) {
      if (!order.includes(id) || pos < 0 || pos >= order.length) return;
      order.splice(order.indexOf(id), 1); order.splice(pos, 0, id); save(); cards();
    }
    function cards() {
      board.replaceChildren();
      const hits = [];
      order.forEach((id, i) => {
        const [name, unit, freq] = indicators[id], result = data[id], latest = result?.rows.at(-1);
        const card = el('article', null, 'metric'), head = el('div', null, 'heading');
        const pick = button(name, () => { a = id; mode = 'single'; update(); panel.scrollIntoView(); });
        pick.className = 'pick';
        const arrows = el('span');
        for (const delta of [-1, 1]) {
          const arrow = button(delta < 0 ? '←' : '→', () => move(id, i + delta));
          arrow.disabled = !order[i + delta]; arrow.title = (delta < 0 ? '前移' : '后移') + name; arrows.append(arrow);
        }
        head.append(pick, arrows); card.append(head);
        card.draggable = true;
        card.ondragstart = e => e.dataTransfer.setData('text/plain', id);
        card.ondragover = e => e.preventDefault();
        card.ondrop = e => { e.preventDefault(); move(e.dataTransfer.getData('text/plain'), i); };
        if (id === a || (mode !== 'single' && id === b)) card.classList.add('active');
        card.append(el('b', fmt(latest?.value)), el('small', unit + ' · ' + freq + '频'));
        if (latest) card.append(graph(result.rows.slice(-36).map(r => ({ day: r.day, values: [r.value] }))));
        const source = id.startsWith('US') ? '美国财政部' : ['NASDAQ','BTC','VIX','DXY','GOLD','WTI'].includes(id) ? 'Yahoo Finance' : 'FRED';
        card.append(el('p', latest ? latest.day + ' · ' + source + (result.stale ? ' · 缓存或缺年' : '') : '暂不可用'));
        const rule = rules[id];
        if (rule) {
          const hit = triggered(rule, result);
          if (hit) { hits.push(name); card.classList.add('warn'); }
          card.append(el('small', '阈值 ' + (rule.above ? '≥ ' : '≤ ') + fmt(rule.limit) + (hit ? ' · 已触发' : '')),
            button('清除', () => { delete rules[id]; update(); }));
        }
        board.append(card);
      });
      alerts.textContent = hits.length ? '已达到阈值　' + hits.join('、') : '';
    }
    function update() {
      save(); cards();
      const controls = el('div', null, 'controls');
      controls.append(select('A', names, a, v => { a = v; update(); }),
        select('计算', modes, mode, v => { mode = v; update(); }));
      if (mode !== 'single') controls.append(select('B', names, b, v => { b = v; update(); }));
      controls.append(select('区间', periods, days, v => { days = v; update(); }));
      panel.replaceChildren(controls);
      const unit = indicators[a][1], rows = compare(data[a]?.rows || [], data[b]?.rows || [], mode, days);
      const label = mode === 'single' ? unit : mode === 'index' ? '起始日折算为 100（150 = 较起点涨 50%，50 = 跌 50%）' : mode === 'ratio' ? '比值' : unit === '%' ? '百分点' : unit;
      if (data[a]?.stale || (mode !== 'single' && data[b]?.stale)) {
        panel.append(el('p', '数据有缺年或使用了旧缓存，请核对图表末日并刷新重试。', 'short-rate'));
      }
      if (mode === 'diff' && unit !== indicators[b][1]) panel.append(el('p', '相减需要相同单位，请切换指标。'));
      else if (!rows.some(row => row.values.some(Number.isFinite))) panel.append(el('p', '暂无可比数据。请检查数据源、共同日期、分母或正数基期。'));
      else {
        const legend = el('div', null, 'controls');
        legend.append(el('a', '● ' + names[a]));
        if (mode !== 'single') legend.append(el('span', (mode === 'index' ? '● ' : mode === 'ratio' ? '÷ ' : '− ') + names[b], 'short-rate'));
        legend.append(el('small', label));
        const output = el('output'), details = el('details');
        const headings = mode === 'index' ? [names[a], names[b]] : [label];
        details.append(el('summary', '查看数据表 · ' + rows.length + ' 条'), table(['观测日期', ...headings], rows.slice().reverse().map(r => [r.day, ...r.values.map(fmt)])));
        panel.append(legend, output, graph(rows, output, panel.clientWidth - 38), details);
      }
      panel.append(el('p', '区间截至最后观测日，双指标仅取共同日期。观测日可能早于发布日期。'));
      const form = el('form', null, 'controls'), input = el('input');
      input.type = 'number'; input.step = 'any'; input.required = true; input.placeholder = unit;
      input.setAttribute('aria-label', '阈值'); input.value = rules[a]?.limit ?? '';
      let above = rules[a]?.above ?? true;
      form.append(select(names[a] + ' 原值', { high: '≥', low: '≤' }, above ? 'high' : 'low', v => { above = v === 'high'; }),
        input, el('span', unit), el('button', '保存阈值'), el('small', '仅本机 · 打开或刷新时在页面提醒'));
      form.onsubmit = e => { e.preventDefault(); rules[a] = { above, limit: input.valueAsNumber }; update(); };
      panel.append(form);
    }
    update();
  }
  let active;
  async function load(forceRefresh = false) {
    active?.abort();
    const { signal } = active = new AbortController();
    const quant = location.hash === '#quant';
    const research = location.hash === '#research';
    const tab = quant ? '#quant' : research ? '#research' : location.hash === '#treasury' ? '#treasury' : location.hash === '#lei' ? '#lei' : '#monitor';
    document.querySelector('h1').textContent = quant ? '个股回测研究' : '宏观看板';
    document.querySelector('#reload').hidden = quant;
    document.querySelectorAll('main nav a').forEach(link => {
      if (link.hash === tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    view.replaceChildren();
    if (!window.MarketAuth.getToken()) { status.textContent = '请先返回工作台登录。'; return; }
    if (quant) {
      window.EquityReplay.render({ signal, view, status, graph, fmt, el, table, metrics, button });
      return;
    }
    if (research) {
      window.MacroResearch.render({ signal, view, status, indicators, graph, fmt, el, table, button });
      return;
    }
    status.textContent = '正在获取数据…';
    async function get(path) {
      const response = await window.MarketAuth.fetch('/api/market/' + path, { signal });
      if (!response.ok) throw new Error('unavailable');
      return response.json();
    }
    if (tab === '#treasury') {
      const data = await get(forceRefresh ? 'treasury?refresh=1' : 'treasury').catch(() => null);
      if (signal.aborted) return;
      status.textContent = data ? '美国财政部 · 每日收益率 · 缓存 10 分钟（点刷新强制实时拉取）' : '数据暂不可用，可以导入 CSV。';
      signal.addEventListener('abort', window.Treasury.render(data, { view, el, metrics, table, select }), { once: true });
      return;
    }
    if (tab === '#lei') {
      const data = await get(forceRefresh ? 'macro/lei?refresh=1' : 'macro/lei').catch(() => null);
      if (signal.aborted) return;
      if (data) {
        const staleHint = data.staleCount > 0 ? `（含 ${data.staleCount} 项上次实时快照）` : '';
        const srcText = data.source === 'live'
          ? `全量实时 ${data.liveCount}/${data.totalFredSeries} 项（FRED + HKMA + Eastmoney）${staleHint}`
          : data.source === 'partial'
            ? `实时 ${data.liveCount}/${data.totalFredSeries} 项${staleHint}（其余使用基线参考）`
            : '离线基线参考数据';
        const ttlSec = Number(data.cacheTtlSeconds);
        const cacheText = ttlSec === 0
          ? '未缓存（点刷新立即重试）'
          : ttlSec > 0 && ttlSec < 60
            ? `降级短缓存 ${ttlSec} 秒（点刷新立即重试）`
            : '缓存 10 分钟';
        status.textContent = `美国领先经济指标（LEI）& FOMC 点阵图 · ${srcText} · ${cacheText}`;
      } else {
        status.textContent = '领先指标数据暂不可用，请稍后刷新重试。';
      }
      if (window.MacroLei?.render) {
        signal.addEventListener('abort', window.MacroLei.render(data, { view }), { once: true });
      }
      return;
    }
    const data = {};
    let done = 0;
    await Promise.all(ids.map(async id => {
      const result = await get(forceRefresh ? 'macro/' + id + '?refresh=1' : 'macro/' + id).catch(() => null);
      if (signal.aborted) return;
      if (result) data[id] = result;
      status.textContent = '正在获取数据　' + (++done) + ' / ' + ids.length;
    }));
    if (signal.aborted) return;
    status.textContent = '可用 ' + Object.keys(data).length + ' / ' + ids.length + '　·　数据源缓存 10 分钟（点刷新强制实时拉取），详见各卡片日期';
    monitor(data);
  }
  document.querySelector('#reload').onclick = () => load(true);
  window.addEventListener('hashchange', () => load(false));
  window.MarketAuth.subscribe(() => load(false)); load(false);
})();
