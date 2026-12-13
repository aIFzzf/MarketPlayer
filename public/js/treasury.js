(() => {
  'use strict';
  const bp = row => Math.round(row.high * 100) - Math.round(row.low * 100);
  const signed = n => (n > 0 ? '+' : '') + n;
  const rate = n => n.toFixed(2) + '%';
  const format = n => signed(n) + ' bp';
  const state = n => n < 0 ? '倒挂' : n > 0 ? '正利差' : '持平';
  const dayMs = 86400000;
  const terms = ['3M', '6M', '1Y', '2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'];
  const tone = n => n > 0 ? 'up' : n < 0 ? 'down' : '';
  function parseCsv(text) {
    const [header, ...lines] = text.trim().split(/\r?\n/);
    const keys = header.split(',').map(v => v.trim().toUpperCase());
    const cols = terms.filter(t => keys.includes(t));
    if (!keys.includes('DATE') || cols.length < 2 || new Set(keys).size !== keys.length)
      throw new Error('需要 Date 和至少两个不同期限列，例如 Date,2Y,10Y。');
    const dates = new Set(), rows = [];
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      const cells = line.split(',').map(v => v.trim());
      const day = cells[keys.indexOf('DATE')], rates = {};
      const invalid = () => { throw new Error('第 ' + (i + 2) + ' 行有误，请检查日期、重复记录和收益率（最多两位小数）。'); };
      if (cells.length !== keys.length || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
          !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day || dates.has(day)) invalid();
      for (const term of cols) {
        const value = cells[keys.indexOf(term)];
        if (!value) continue;
        if (!/^-?\d{1,2}(?:\.\d{1,2})?%?$/.test(value)) invalid();
        rates[term] = parseFloat(value);
      }
      if (Object.keys(rates).length < 2) invalid();
      dates.add(day);
      rows.push({ day, rates });
    });
    if (!rows.length || rows.length > 5000) throw new Error('请提供 1 至 5000 条日数据。');
    return rows.sort((a, b) => a.day.localeCompare(b.day));
  }
  function paired(source, long, short) {
    return source.filter(r => Number.isFinite(r.rates[long]) && Number.isFinite(r.rates[short]))
      .map(r => ({ ...r, high: r.rates[long], low: r.rates[short] }));
  }
  function csv(rows, long, short) {
    const cols = terms.filter(t => rows.some(r => r.rates[t] != null));
    return [['Date', ...cols, long + '-' + short + '(bp)'].join(','),
      ...rows.map(r => [r.day, ...cols.map(t => r.rates[t]?.toFixed(2)), bp(r)].join(','))].join('\r\n');
  }
  function windowRows(rows, months) {
    const end = new Date(rows.at(-1).day);
    const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - months, 1));
    const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
    start.setUTCDate(Math.min(last.getUTCDate(), end.getUTCDate()));
    return rows.filter(r => Date.parse(r.day) >= start.getTime());
  }


  function plot(host, rows, inspect, settings) {
    const width = Math.max(320, host.clientWidth), left = 54, right = width - 14;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 ' + width + ' 362');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', '所选美债期限走势，利差低于零表示倒挂');
    function add(tag, attrs, text) {
      const node = document.createElementNS(svg.namespaceURI, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (text != null) node.textContent = text;
      svg.append(node); return node;
    }
    const times = rows.map(r => Date.parse(r.day)), duration = times.at(-1) - times[0];
    const x = i => duration ? left + (times[i] - times[0]) / duration * (right - left) : (left + right) / 2;
    const rates = rows.flatMap(r => [r.low, r.high]), spreads = rows.map(bp);
    function axis(lo, hi, top, bottom, unit) {
      const span = Math.max(hi - lo, unit === '%' ? 0.04 : 4);
      const step = unit === '%' ? Math.ceil(span * 25) / 100 : Math.ceil(span / 4);
      const min = Math.floor(lo / step) * step, max = Math.max(min + step, Math.ceil(hi / step) * step);
      const y = value => bottom - (value - min) / (max - min) * (bottom - top);
      for (let i = 0; i <= Math.round((max - min) / step); i++) {
        const value = min + i * step, pos = y(value);
        add('line', { x1: left, x2: right, y1: pos, y2: pos, stroke: value === 0 ? '#8195af' : '#26354a' });
        add('text', { x: left - 7, y: pos + 4, 'text-anchor': 'end' }, unit === '%' ? value.toFixed(2) + '%' : value);
      }
      return y;
    }
    const y = settings.history && axis(Math.min(...rates), Math.max(...rates), 12, settings.spread ? 178 : 328, '%');
    const z = settings.spread && axis(Math.min(0, ...spreads), Math.max(0, ...spreads), settings.history ? 230 : 46, 328, 'bp');
    if (z) add('text', { x: left, y: settings.history ? 210 : 18 }, settings.long + ' − ' + settings.short + '  ·  基点 bp');
    if (z && z(0) < 328) add('rect', { x: left, y: z(0), width: right - left, height: 328 - z(0), fill: '#ff899312' });
    const series = [];
    if (y) series.push([r => y(r.high), '#7bb5ff'], [r => y(r.low), '#f2bf70']);
    if (z) series.push([r => z(bp(r)), '#56dfb3']);
    const dots = series.map(([position, color]) => {
      const d = rows.map((r, i) => (i && times[i] - times[i - 1] <= 7 * dayMs ? 'L' : 'M') + x(i) + ' ' + position(r)).join(' ');
      add('path', { d, stroke: color, 'stroke-width': 1.7, fill: 'none', 'stroke-linejoin': 'round' });
      rows.forEach((r, i) => {
        if ((!i || times[i] - times[i - 1] > 7 * dayMs) && (!times[i + 1] || times[i + 1] - times[i] > 7 * dayMs))
          add('circle', { cx: x(i), cy: position(r), fill: color, r: 2 });
      });
      return add('circle', { fill: color, r: 3.5 });
    });
    const ticks = Math.min(rows.length, width < 540 ? 2 : 5);
    for (let i = 0; i < ticks; i++) {
      const index = Math.round(i * (rows.length - 1) / Math.max(1, ticks - 1));
      add('text', { x: x(index), y: 352, 'text-anchor': ticks === 1 ? 'middle' : !i ? 'start' : i === ticks - 1 ? 'end' : 'middle' }, rows[index].day);
    }
    const cursor = add('line', { y1: 8, y2: 328, stroke: '#c6d4eb80', 'stroke-dasharray': '3 4' });
    function show(i) {
      cursor.setAttribute('x1', x(i)); cursor.setAttribute('x2', x(i));
      dots.forEach((dot, n) => {
        dot.setAttribute('cx', x(i)); dot.setAttribute('cy', series[n][0](rows[i]));
      });
      inspect(rows[i]);
    }
    svg.onpointermove = svg.onpointerdown = event => {
      const rect = svg.getBoundingClientRect(), px = (event.clientX - rect.left) * width / rect.width;
      show(times.reduce((best, _, i) => Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best, 0));
    };
    svg.onpointerleave = () => show(rows.length - 1);
    host.replaceChildren(svg); show(rows.length - 1);
    return show;
  }

  const widgets = { summary: '指标卡', history: '收益率走势', spread: '利差', curve: '期限曲线', grid: '每日表格' };
  const defaults = { long: '10Y', short: '2Y', months: 12, summary: true, history: true, spread: true, curve: true, grid: true };
  const key = 'mp_macro_views_v1';
  function valid(v) {
    return v && typeof v.name === 'string' && v.name.length <= 32 && terms.includes(v.short) &&
      terms.indexOf(v.long) > terms.indexOf(v.short) && [1, 3, 12, 36, 60].includes(v.months) &&
      Object.keys(widgets).every(k => typeof v[k] === 'boolean') && Object.keys(widgets).some(k => v[k]);
  }
  function render(data, { view, el, metrics, table, select }) {
    const controls = el('div', null, 'controls'), body = el('div'), error = el('p', '', 'down');
    const toolbar = el('div', null, 'controls presets'), options = el('div', null, 'controls widgets');
    const official = el('button', '财政部数据'), upload = el('button', '导入 CSV'), file = el('input');
    const save = el('button', '导出区间'), link = el('a', '数据来源 ↗');
    link.href = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_yield_curve';
    link.target = '_blank'; link.rel = 'noopener';
    let source = data?.rows, chart, observer, disposed = false, saved = [], settings = { ...defaults };
    try {
      const prefs = JSON.parse(localStorage.getItem(key));
      saved = prefs.views.filter(valid);
      settings = { ...(saved.find(v => v.name === prefs.active) || defaults) };
    } catch { /* Storage is optional. */ }
    function store() {
      try { localStorage.setItem(key, JSON.stringify({ views: saved, active: settings.name })); }
      catch { error.textContent = '浏览器禁止存储，视图只在本页有效。'; }
    }
    function change(patch) {
      settings = { ...settings, ...patch };
      error.textContent = '';
      draw();
    }
    function presets() {
      const name = el('input'), keep = el('button', '保存视图'), remove = el('button', '删除视图');
      name.placeholder = '输入视图名称'; name.maxLength = 32; name.value = settings.name || '';
      name.setAttribute('aria-label', '视图名称');
      const choices = ['默认 · 10Y − 2Y', ...saved.map(v => v.name)];
      toolbar.replaceChildren(select('我的视图', choices, String(saved.findIndex(v => v.name === settings.name) + 1), i => {
        settings = { ...(saved[Number(i) - 1] || defaults) }; store(); presets(); change({});
      }), name, keep, remove);
      keep.onclick = () => {
        const label = name.value.trim();
        if (!label) { name.focus(); error.textContent = '请给视图取一个名字。'; return; }
        if (saved.some(v => v.name === label) && !window.confirm('覆盖已有视图「' + label + '」？')) return;
        settings.name = label;
        saved = [...saved.filter(v => v.name !== label), { ...settings }];
        error.textContent = ''; store(); presets();
      };
      remove.disabled = !settings.name;
      remove.onclick = () => {
        if (!window.confirm('删除视图「' + settings.name + '」？')) return;
        saved = saved.filter(v => v.name !== settings.name); settings = { ...defaults };
        change({}); store(); presets();
      };
    }
    file.type = 'file'; file.accept = '.csv,text/csv'; file.hidden = true;
    official.disabled = !data;
    official.onclick = () => { source = data.rows; change({}); };
    upload.onclick = () => file.click();
    file.onchange = async () => {
      const selected = file.files[0]; if (!selected) return;
      try {
        if (selected.size > 1000000) throw new Error('文件不能超过 1 MB。');
        const rows = parseCsv(await selected.text());
        if (disposed) return;
        source = rows;
        const first = terms.filter(t => source.at(-1).rates[t] != null);
        change(paired(source, settings.long, settings.short).length ? {} : { short: first[0], long: first.at(-1) });
      } catch (err) { error.textContent = err.message; } finally { file.value = ''; }
    };
    view.replaceChildren(toolbar, controls, options, error, body, el('p', '视图配置保存在本浏览器。CSV 示例为 Date,2Y,10Y 和 2026-01-02,4.25,4.50，支持 ' + terms.join('、') + '。文件仅在当前页面使用，刷新或切换页面后清除。'));
    function draw() {
      observer?.disconnect();
      body.replaceChildren(); save.disabled = true;
      const { long, short, months } = settings;
      function pair(a, b) {
        const [short, long] = [a, b].sort((x, y) => terms.indexOf(x) - terms.indexOf(y));
        change({ long, short });
      }
      const choices = except => Object.fromEntries(terms.filter(t => t !== except).map(t => [t, t]));
      controls.replaceChildren(select('长期', choices(short), long, v => pair(v, short)),
        select('短期', choices(long), short, v => pair(long, v)),
        select('区间', { 1: '近 1 月', 3: '近 3 月', 12: '近 1 年', 36: '近 3 年', 60: '近 5 年' }, String(months), v => change({ months: Number(v) })),
        official, upload, file, save, link);
      options.replaceChildren();
      for (const [id, title] of Object.entries(widgets)) {
        const button = el('button', title);
        button.setAttribute('aria-pressed', String(settings[id]));
        button.disabled = settings[id] && Object.keys(widgets).filter(k => settings[k]).length === 1;
        button.onclick = () => change({ [id]: !settings[id] });
        options.append(button);
      }
      if (!source?.length) { body.append(el('p', '财政部数据暂不可用，可稍后重试或导入 CSV。', 'panel')); return; }
      const personal = source !== data?.rows;
      if (!personal && data.unavailable.length) body.append(el('p', data.unavailable.join('、') + ' 年更新失败，可能缺少数据或使用缓存。', 'down'));
      const rows = paired(windowRows(source, months), long, short);
      if (!rows.length) { body.append(el('p', '区间内没有同日的所选期限数据，请切换期限或扩大区间。', 'panel')); return; }
      const last = rows.at(-1), spread = bp(last), label = long + ' − ' + short;
      body.append(el('h2', (personal ? '我的数据' : '美国国债收益率') + ' · ' + last.day));
      if (settings.summary) body.append(metrics([long + ' 收益率', rate(last.high), 'benchmark'], [short + ' 收益率', rate(last.low), 'short-rate'],
        [label, format(spread), tone(spread)], ['期限结构', state(spread), tone(spread)]));
      const curve = el('div', null, 'panel'), legend = el('div', null, 'controls');
      function inspect(r) {
        legend.replaceChildren(el('b', r.day), el('span', long + ' ' + rate(r.high), 'benchmark'),
          el('span', short + ' ' + rate(r.low), 'short-rate'), el('span', format(bp(r)), tone(bp(r))));
        if (!settings.curve) return;
        const cols = terms.filter(t => r.rates[t] != null);
        const values = cols.map(t => r.rates[t]);
        const min = Math.min(...values), span = Math.max(0.01, Math.max(...values) - min);
        const strip = el('div', null, 'term-strip');
        const points = values.map((v, i) => [45 + i * 90, 90 - 60 * (v - min) / span]);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 ' + 90 * cols.length + ' 138');
        svg.style.minWidth = cols.length * 64 + 'px';
        svg.style.maxWidth = cols.length * 112 + 'px';
        // All labels come from the fixed maturity list and validated numeric data.
        svg.innerHTML = '<polyline fill="none" stroke="#7bb5ff" stroke-width="2" points="' + points.join(' ') + '"/>' +
          points.map(([x, y], i) => '<g transform="translate(' + x + ' 0)" text-anchor="middle"><circle cy="' + y + '" r="4" fill="#56dfb3"/><text y="' + (y - 11) + '">' + rate(values[i]) + '</text><text y="128">' + cols[i] + '</text></g>').join('');
        strip.append(svg);
        curve.replaceChildren(el('b', '期限曲线 · ' + r.day), strip, el('small', '期限按短到长等距排列，缺失期限略过。点击每日明细可查看对应日期。'));
      }
      chart = i => inspect(rows[i]);
      if (settings.history || settings.spread) {
        const panel = el('div', null, 'panel yield-panel'), host = el('div');
        panel.append(legend, host, el('p', '同日 ' + label + '，1 个百分点等于 100 bp。负值表示倒挂。'));
        body.append(panel);
        function resize() { chart = plot(host, rows, inspect, settings); }
        resize();
        observer = new ResizeObserver(resize); observer.observe(host);
      }
      if (settings.curve) { body.append(curve); inspect(last); }
      if (settings.grid) {
        body.append(el('h2', '每日明细 · ' + rows.length + ' 个观测日'));
        const grid = table(['日期', long, short, '利差 bp', '结构'], [...rows].reverse().map(r =>
          [r.day, rate(r.high), rate(r.low), el('span', signed(bp(r)), tone(bp(r))), state(bp(r))]));
        grid.classList.add('yield-grid'); body.append(grid);
        grid.querySelectorAll('tbody tr').forEach((tr, i) => { tr.onclick = () => chart(rows.length - 1 - i); });
      }
      save.disabled = false;
      save.onclick = () => {
        const a = el('a'); a.href = URL.createObjectURL(new Blob([csv(rows, long, short)], { type: 'text/csv' }));
        a.download = (personal ? 'custom-' : 'treasury-') + last.day + '.csv'; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      };
    }
    presets(); draw();
    return () => { disposed = true; observer?.disconnect(); };
  }
  if (typeof module !== 'undefined' && module.exports) { module.exports = { bp, csv, parseCsv, windowRows, paired, valid }; return; }
  window.Treasury = { render };
})();
