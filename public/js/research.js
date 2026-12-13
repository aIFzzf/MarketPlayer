(function () {
  'use strict';
  const fail = message => { throw new Error(message); };

  // Recursive descent over numbers, series names and arithmetic only.
  function compile(expression) {
    if (!expression.trim() || expression.length > 160) fail('公式长度应为 1 至 160 个字符');
    const tokens = expression.toUpperCase().match(/[A-Z][A-Z0-9_]*|\d+(?:\.\d+)?|\.\d+|\S/g);
    const ids = new Set();
    let i = 0;
    function atom() {
      const t = tokens[i++];
      if (t === '(') {
        const result = sum();
        if (tokens[i++] !== ')') fail('缺少右括号');
        return result;
      }
      if (t === '-') { const next = atom(); return row => -next(row); }
      if (/^[A-Z]/.test(t || '')) { ids.add(t); return row => row[t]; }
      if (Number.isFinite(Number(t))) return () => Number(t);
      fail('请检查数字、代码和运算符');
    }
    function product() {
      let left = atom();
      while (tokens[i] === '*' || tokens[i] === '/') {
        const op = tokens[i++], prev = left, right = atom();
        left = row => {
          const a = prev(row), b = right(row);
          return op === '*' ? a * b : b === 0 ? NaN : a / b;
        };
      }
      return left;
    }
    function sum() {
      let left = product();
      while (tokens[i] === '+' || tokens[i] === '-') {
        const op = tokens[i++], prev = left, right = product();
        left = row => op === '+' ? prev(row) + right(row) : prev(row) - right(row);
      }
      return left;
    }
    const evaluate = sum();
    if (i !== tokens.length || !ids.size) fail('请使用指标代码、数字、括号和 + − * /');
    return { ids: [...ids], evaluate };
  }

  function calculate(formula, data, days) {
    const { ids, evaluate } = compile(formula);
    const series = ids.map(id => {
      if (!data[id]?.rows?.length) fail('缺少 ' + id + '，请同步数据或导入对应的 CSV');
      return new Map(data[id].rows.map(r => [r.day, r.value]));
    });
    const dates = [...series[0].keys()].filter(day => series.every(s => s.has(day))).sort();
    if (!dates.length) fail('没有共同观测日，请选择日期有交集的指标');
    const start = days ? Date.parse(dates.at(-1)) - days * 86400000 : -Infinity;
    const rows = dates.filter(day => Date.parse(day) >= start).map(day => {
      const raw = series.map(s => s.get(day));
      const n = evaluate(Object.fromEntries(ids.map((id, i) => [id, raw[i]])));
      return { day, values: [Number.isFinite(n) ? n : null], raw };
    });
    if (!rows.some(r => r.values[0] !== null)) fail('结果均无效，请检查分母是否为零');
    return { ids, rows };
  }

  function parseCsv(text, reserved) {
    if (text.length > 1048576) fail('CSV 最大 1 MB');
    const [header, ...lines] = text.trim().split(/\r?\n/);
    const [date, ...ids] = header.toUpperCase().split(',').map(s => s.trim());
    if (date !== 'DATE' || !ids.length || ids.length > 12 || !lines.length || lines.length > 5000)
      fail('首列应为 Date，另含 1–12 列指标及 1–5000 行数据');
    if (new Set(ids).size !== ids.length || ids.some(id => !/^[A-Z][A-Z0-9_]{0,23}$/.test(id) || reserved.includes(id) || id === 'DATE'))
      fail('列名须以字母开头，仅含英文、数字、下划线，最长 24 位，不能重复或占用内置代码');
    const seen = new Set();
    const result = Object.fromEntries(ids.map(id => [id, { source: '本地 CSV', rows: [] }]));
    lines.forEach((line, index) => {
      const [day, ...cells] = line.split(',').map(s => s.trim());
      if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day)) ||
          new Date(day).toISOString().slice(0, 10) !== day || seen.has(day) || cells.length !== ids.length)
        fail('第 ' + (index + 2) + ' 行日期重复、无效或列数不符');
      seen.add(day);
      cells.forEach((v, i) => {
        if (!v) return;
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v) || !Number.isFinite(+v))
          fail('第 ' + (index + 2) + ' 行 ' + ids[i] + ' 不是数字');
        result[ids[i]].rows.push({ day, value: +v });
      });
    });
    for (const id of ids) {
      if (!result[id].rows.length) fail(id + ' 没有有效值');
      result[id].rows.sort((a, b) => a.day.localeCompare(b.day));
    }
    return result;
  }

  function csv({ ids, rows }) {
    return [['Date', 'Result', ...ids], ...rows.map(r => [r.day, r.values[0], ...r.raw])].map(r => r.join(',')).join('\r\n');
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { compile, calculate, parseCsv, csv }; return;
  }

  function render({ signal, view, status, indicators, graph, fmt, el, table, button }) {
    const key = 'mp.research.formulas.v1';
    const presets = {
      '美债利差 · bp': '(US10Y - US2Y) * 100',
      '流动性代理 · 十亿美元': 'WALCL - WDTGAL - RRPONTSYD',
      '通胀差 · 百分点': 'CPIAUCSL - PCEPI',
      '金油比': 'GOLD / WTI',
    };
    const builtins = Object.keys(indicators);
    const stamp = n => new Date(n).toLocaleString('zh-CN', { hour12: false });
    let local = {}, data = {}, days = 365, saved = [], current, busy = false;
    try {
      const items = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(items)) saved = items.filter(s => typeof s?.name === 'string' && typeof s?.formula === 'string').slice(0, 20);
    } catch { /* Preferences are optional. */ }

    const layout = el('div', null, 'research'), main = el('div'), side = el('aside', null, 'panel');
    const editor = el('section', null, 'panel'), field = el('input'), run = el('button', '计算', 'primary');
    const presetsBar = el('div', null, 'controls'), form = el('form', null, 'formula'), library = el('div', null, 'controls');
    const sync = button('同步公开数据', () => refresh(true)), version = el('select');
    const toolbar = el('div', null, 'controls'), result = el('section', null, 'panel result');
    const list = el('div', null, 'series-list'), note = el('p'), file = el('input');
    const save = button('保存公式', saveFormula), download = button('导出 CSV', exportRows);
    const message = el('p', '', 'down');
    toolbar.append(el('small', '归档版本'), version, sync);
    version.setAttribute('aria-label', '归档版本');
    version.onchange = () => refresh(false);
    field.setAttribute('aria-label', '研究公式'); field.maxLength = 160; field.spellcheck = false;
    field.value = Object.values(presets)[0]; field.autocomplete = 'off';
    field.oninput = () => {
      current = null; download.disabled = save.disabled = true;
      result.replaceChildren(el('p', '公式已修改，按回车或点击计算。'));
    };
    form.onsubmit = e => { e.preventDefault(); draw(); };
    form.append(field, run);
    for (const [name, formula] of Object.entries(presets))
      presetsBar.append(button(name, () => choose(formula)));
    editor.append(el('h2', '自定义公式'), form, presetsBar, library);
    const foot = el('div', null, 'controls');
    foot.append(save, download);
    const importBox = el('div', null, 'panel import-box');
    file.type = 'file'; file.accept = '.csv,text/csv'; file.id = 'local-csv';
    const clear = button('移除本地数据', () => { local = {}; note.textContent = ''; draw(); });
    clear.hidden = true;
    file.setAttribute('aria-label', '导入个人 CSV');
    file.onchange = async () => {
      const upload = file.files[0];
      if (!upload) return;
      try {
        if (upload.size > 1048576) fail('CSV 最大 1 MB');
        const parsed = parseCsv(await upload.text(), builtins);
        if (signal.aborted) return;
        local = parsed;
        note.className = 'up'; note.textContent = '已导入 ' + Object.keys(local).join('、');
        choose(Object.keys(local)[0]);
      } catch (e) { note.className = 'down'; note.textContent = e.message; }
      finally { file.value = ''; }
    };
    importBox.append(el('h2', '个人数据'), el('p', '首行示例 Date,MY_RATE,MY_INDEX，日期用 YYYY-MM-DD。空值跳过。'),
      el('p', '文件只在本页使用。再次导入会替换，刷新或离开后清空。'), file, note, clear);
    side.append(el('h2', '指标库'), el('p', '点击代码插入公式，日期为最新观测日。'), list);
    main.append(editor, result, foot, message, importBox);
    layout.append(main, side); view.append(toolbar, layout);

    function choose(formula) { field.value = formula; draw(); }
    function persist(items) {
      try { localStorage.setItem(key, JSON.stringify(items)); saved = items; renderLibrary(); }
      catch { message.textContent = '浏览器不允许保存。'; }
    }
    function saveFormula() {
      if (!current) return;
      const name = window.prompt('公式名称（仅存本浏览器，同站点账号共享）')?.trim();
      if (!name) return;
      if (name.length > 32) { message.textContent = '名称最多 32 个字符'; return; }
      const rest = saved.filter(s => s.name !== name);
      if (rest.length >= 20) { message.textContent = '最多保存 20 条公式'; return; }
      if (rest.length < saved.length && !confirm('覆盖同名公式？')) return;
      persist([{ name, formula: field.value }, ...rest]);
    }
    function renderLibrary() {
      library.replaceChildren();
      if (saved.length) library.append(el('small', '已保存'));
      for (const item of saved) {
        const group = el('span');
        const del = button('×', () => { if (confirm('删除「' + item.name + '」？')) persist(saved.filter(s => s !== item)); });
        del.title = '删除 ' + item.name;
        group.append(button(item.name, () => choose(item.formula)), del); library.append(group);
      }
    }
    function exportRows() {
      if (!current) return;
      const link = el('a');
      link.href = URL.createObjectURL(new Blob([csv(current)], { type: 'text/csv' }));
      link.download = 'research-' + (version.value || 'latest') + '.csv';
      link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }
    function draw() {
      const all = { ...data, ...local };
      message.textContent = ''; current = null; download.disabled = save.disabled = true;
      clear.hidden = !Object.keys(local).length;
      list.replaceChildren(); result.replaceChildren();
      for (const id of [...Object.keys(local), ...builtins]) {
        const last = all[id]?.rows.at(-1);
        const item = button('', () => {
          field.setRangeText(id, field.selectionStart, field.selectionEnd, 'end'); field.focus(); field.oninput();
        });
        const label = indicators[id]?.[0] || '个人数据', unit = indicators[id]?.[1] || '';
        item.append(el('strong', id), el('span', label), el('span', fmt(last?.value) + ' ' + unit), el('small', last?.day || '未归档'));
        item.disabled = !last; list.append(item);
      }
      if (!Object.keys(all).length) {
        result.append(el('p', busy ? '正在读取研究库…' : '点击「同步公开数据」建立第一份快照，或在下方导入个人 CSV。', 'empty')); return;
      }
      const header = el('div', null, 'heading'), ranges = el('div', null, 'controls');
      for (const [n, label] of [[90, '3 个月'], [365, '1 年'], [1095, '3 年'], [0, '全部']]) {
        const btn = button(label, () => { days = n; draw(); });
        btn.setAttribute('aria-pressed', String(days === n)); ranges.append(btn);
      }
      header.append(el('h2', Object.keys(presets).find(k => presets[k] === field.value) || '计算结果'), ranges);
      result.append(header);
      try {
        current = calculate(field.value, all, days);
        const { rows, ids } = current, last = rows.at(-1), output = el('output');
        const summary = el('div', null, 'heading');
        summary.append(el('b', fmt(last.values[0])), el('small', last.day + ' · ' + rows.length + ' 个共同观测日'));
        result.append(summary, graph(rows, output, result.clientWidth - 38), output);
        const details = el('details'), provenance = el('details');
        details.append(el('summary', '结果与原始数据'), table(['日期', '结果', ...ids], rows.slice().reverse().map(r => [r.day, fmt(r.values[0]), ...r.raw.map(fmt)])));
        provenance.append(el('summary', '数据来源与版本'));
        for (const id of ids) {
          const r = all[id];
          provenance.append(el('p', id + ' · ' + r.source + (r.at ? ' · 抓取 ' + stamp(r.fetchedAt) + ' · 归档 ' + stamp(r.at) : ' · 不随版本回溯')));
        }
        result.append(el('p', '只取共同观测日，除零留空。版本为本机归档时间，不能还原首次发布值。请核对单位。'), details, provenance);
        download.disabled = save.disabled = false;
      } catch (e) { result.append(el('p', e.message, 'down')); }
    }
    async function request(url, method) {
      const response = await window.MarketAuth.fetch('/api/market/research' + url, { signal, method });
      const payload = await response.json();
      if (!response.ok) fail(payload.error || '研究库暂不可用');
      return payload;
    }
    async function refresh(write) {
      if (busy) return;
      busy = true; version.disabled = sync.disabled = true;
      status.textContent = write ? '正在同步 16 个指标…' : '正在读取研究库…';
      if (!Object.keys(data).length) draw();
      try {
        const report = write ? await request('/sync', 'POST') : null;
        const selected = write ? '' : version.value;
        const next = await request(selected ? '?asOf=' + selected : '', 'GET');
        if (signal.aborted) return;
        data = next.data;
        version.replaceChildren(new Option('最新版本', ''));
        for (const at of next.snapshots) version.add(new Option(stamp(at), String(at)));
        version.value = selected;
        status.textContent = '已归档 ' + Object.keys(data).length + ' / ' + builtins.length + '　·　' + next.snapshots.length + ' 个版本' +
          (report ? '　·　新增 ' + report.added.length + '，无变化 ' + report.unchanged.length +
           (report.failed.length ? '，同步失败，保留已有数据 ' + report.failed.join('、') : '') : '');
      } catch (e) {
        if (!signal.aborted) { status.textContent = e.message; if (!write) data = {}; }
      } finally {
        busy = false; version.disabled = sync.disabled = false;
        if (!signal.aborted) draw();
      }
    }
    renderLibrary(); refresh(false);
  }
  window.MacroResearch = { render };
})();
