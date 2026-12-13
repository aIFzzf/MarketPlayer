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
  const brokers = { longbridge: '长桥', futu: '富途', binance: 'Binance' };
  function equitySeries(samples, benchmark) {
    const expected = new Set(samples.map(row => row.broker));
    const days = new Map();
    for (const row of samples) {
      if (!row.day) continue;
      if (!days.has(row.day)) days.set(row.day, new Map());
      const group = days.get(row.day);
      if (!group.has(row.broker)) group.set(row.broker, row);
    }
    const points = [];
    for (const [day, group] of days) {
      const rows = [...group.values()];
      const valid = group.size === expected.size && rows.every(r => Number.isFinite(r.equity) && r.rate > 0);
      const cutoff = Math.min(...rows.map(r => Date.parse(r.sampledAt)));
      // Align to the latest completed regular US session before the first account sample.
      const match = benchmark.filter(bar => bar.timestamp * 1000 + 6.5 * 3600000 <= cutoff &&
        cutoff - bar.timestamp * 1000 < 5 * 86400000 && bar.close > 0).at(-1);
      points.push({ day, value: valid ? rows.reduce((sum, r) => sum + r.equity / r.rate, 0) : null,
        benchmark: match?.close ?? null });
    }
    return points;
  }
  function equityChart(points) {
    const panel = el('div', null, 'panel');
    const valid = points.filter(p => p.value != null);
    if (valid.length < 2) {
      panel.append(el('p', '至少需要两个完整采样日才能绘图。请检查 DAILY_EQUITY_CRON 和账户绑定。', 'empty'));
      return panel;
    }
    const base = valid.find(p => p.benchmark && p.value > 0);
    const rows = points.map(p => ({ ...p, index: base && p.benchmark ? p.benchmark / base.benchmark * base.value : null }));
    const values = rows.flatMap(p => [p.value, p.index]).filter(Number.isFinite);
    const max = Math.max(...values), min = Math.min(...values), range = max - min || 1;
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', '0 0 900 212');
    svg.setAttribute('aria-label', '资产净值与标普 500 同起点折算曲线');
    const line = (d, color, width) => {
      const path = document.createElementNS(namespace, 'path');
      path.setAttribute('d', d); path.setAttribute('stroke', color); path.setAttribute('fill', 'none');
      path.setAttribute('stroke-width', width); svg.append(path);
    };
    for (const y of [16, 61, 106, 151, 196]) line('M0 ' + y + ' H900', '#29384d', 1);
    for (const key of ['index', 'value']) {
      let path = '', pen = 'M';
      rows.forEach(row => {
        if (row[key] == null) { pen = 'M'; return; }
        const x = 5 + 890 * (Date.parse(row.day) - Date.parse(rows[0].day)) / (Date.parse(rows.at(-1).day) - Date.parse(rows[0].day));
        const y = 196 - 180 * (row[key] - min) / range;
        path += pen + x + ' ' + y; pen = 'L';
        const circle = document.createElementNS(namespace, 'circle');
        circle.setAttribute('cx', x); circle.setAttribute('cy', y); circle.setAttribute('r', rows.length > 35 ? 2 : 4);
        circle.setAttribute('fill', key === 'value' ? '#56dfb3' : '#7bb5ff');
        const tip = document.createElementNS(namespace, 'title');
        tip.textContent = row.day + ' · $' + num(row[key]); circle.append(tip); svg.append(circle);
      });
      line(path, key === 'value' ? '#56dfb3' : '#7bb5ff', key === 'value' ? 3 : 2);
    }
    const legend = el('div', null, 'controls');
    legend.append(el('span', '● 账户净值', 'up'), el('span', base ? '● 标普 500（等值起点）' : '基准暂缺', 'benchmark'),
      el('small', rows[0].day + ' — ' + rows.at(-1).day));
    panel.append(legend, svg, el('p', '图中范围 $' + num(min) + ' 至 $' + num(max) + ' · 按上海日末最近采样折算，净值包含出入金。'));
    return panel;
  }
  function equity(data, history) {
    const accounts = data?.aggregatedAccount;
    const positions = [];
    const list = Object.entries(brokers).map(([broker, name]) => {
      const account = accounts?.accounts[broker];
      if (!account) return [name, '未连接或不可用', '—', '—', '—', '—'];
      const currency = account.currency || (broker === 'binance' ? 'USDT' : 'USD');
      const rate = accounts.unitsPerUsd?.[currency];
      const stamp = Date.parse(account.fetchedAt);
      const stale = !Number.isFinite(stamp) || Date.now() - stamp > 300000;
      for (const pos of account.positions) positions.push([name, pos.symbol, num(pos.quantity),
        pos.currency || currency, num(pos.costPrice), num(pos.currentPrice), el('span', num(pos.unrealizedPnl), tone(pos.unrealizedPnl))]);
      return [name, el('span', stale ? '数据陈旧' : account.source === 'cache' ? '缓存' : '实时', stale ? 'down' : 'up'),
        num(account.totalAssets) + ' ' + currency, rate ? String(rate) : '—', rate ? num(account.totalAssets / rate) : '—',
        Number.isFinite(stamp) ? new Date(stamp).toLocaleString('zh-CN') : '—'];
    });
    const live = accounts?.connectedCount ? accounts : null;
    const points = equitySeries(history?.samples || [], history?.benchmark || []);
    const missing = points.filter(p => p.value == null).length;
    view.replaceChildren(metrics(['已读取净资产 · USD', num(live?.totalNetAssets)], ['可用现金 · USD', num(live?.totalAvailableCash)],
      ['持仓占比', live ? num(live.totalPositionPct) + '%' : '—'], ['可用账户', (accounts?.connectedCount || 0) + ' / 3']),
    el('p', '只汇总已读取账户。汇率为每美元对应的原币单位，可能使用缓存或参考汇率。'),
    el('h2', '近 90 天净值 · USD'), history ? equityChart(points) : el('p', '历史净值暂不可用'),
    el('p', '已采样 ' + points.length + ' 天，其中 ' + missing + ' 天因账户或汇率不完整未计入净值。'),
    el('h2', '账户明细'), table(['券商', '状态', '原币权益', '汇率', '折算 USD', '采样时间'], list),
    el('h2', '持仓浮盈亏 · 原币'), table(['券商', '标的', '数量', '币种', '成本价', '现价', '未实现盈亏'], positions),
    el('h2', '历史采样'), table(['日期', '净资产 USD', '标普 500 收盘点位'], points.reverse().map(p => [p.day, num(p.value), num(p.benchmark)])));
  }
  if (typeof module !== 'undefined' && module.exports) { module.exports = { score, equitySeries }; return; }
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
  const orderLabels = { submitted: '已提交', pending: '待处理', partial_filled: '部分成交', filled: '已成交',
    cancelled: '已撤单', failed: '失败', reconciliation: '待核对' };
  const roles = { entry: '入场', exit: '退出', stop_loss: '止损', take_profit: '止盈' };
  let journalPeriod = 'week';
  let journalDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  async function write(path, method, payload, signal) {
    const response = await window.MarketAuth.fetch('/api/trade/journal/' + path, {
      method, signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error('操作失败，请核对输入和登录状态。');
    return response.json();
  }
  function journalRow(row, signal) {
    const detail = el('details', null, 'panel journal');
    const title = el('summary');
    title.append(el('b', row.symbol + ' · ' + (row.direction === 'buy' ? '买入' : '卖出')),
      el('span', brokers[row.broker] + ' · ' + (roles[row.orderRole] || '未分类')),
      el('span', orderLabels[row.status] || row.status, row.status === 'reconciliation' ? 'down' : ''),
      el('small', new Date(row.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })));
    const fill = row.status === 'filled' && !row.filledQuantity ? row.quantity : row.filledQuantity;
    const deviation = fill > 0 && row.executedPrice > 0 && row.referencePrice > 0
      ? num((row.executedPrice / row.referencePrice - 1) * (row.direction === 'buy' ? 1 : -1) * 10000) : '—';
    detail.append(title, metrics(['参考价', num(row.referencePrice)], ['成交均价', num(row.executedPrice)],
      ['成交 / 委托', num(fill) + ' / ' + num(row.quantity)], ['执行偏差 · bp', deviation]));
    const context = el('p', row.headline ? row.source + ' · ' + row.headline : '无关联资讯');
    try {
      const url = new URL(row.url);
      if (['http:', 'https:'].includes(url.protocol)) {
        const anchor = el('a', ' 阅读原文 ↗'); anchor.href = url.href;
        anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; context.append(anchor);
      }
    } catch { /* no valid article URL */ }
    detail.append(context, el('p', [row.model, row.reasoning || '无关联信号'].filter(Boolean).join(' · ')),
      el('p', row.confirmedAt ? '交付确认 ' + new Date(row.confirmedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) +
        (row.overrideRiskWarning ? ' · 已确认风险警告' : '') : '无关联确认记录'),
      el('p', '订单 ' + row.id + (row.parentOrderId ? ' · 原单 ' + row.parentOrderId : '')));
    if (row.orderRole === 'entry') detail.append(el('p', row.exits.length ? '关联退出单' : '暂无关联退出单'));
    for (const exit of row.exits) detail.append(el('p', [roles[exit.role], orderLabels[exit.status], exit.id,
      '成交数量 ' + num(exit.quantity), '成交价 ' + num(exit.price)].join(' · ')));
    const form = el('form'), note = el('textarea'), fee = el('input'), currency = el('input');
    const field = (name, input) => { const label = el('label', name); label.append(input); return label; };
    note.value = row.note || ''; note.maxLength = 2000; note.rows = 3; note.placeholder = '记录决策原因、执行偏差和退出条件';
    fee.type = 'number'; fee.min = '0'; fee.max = '99999999999'; fee.step = '0.00000001'; fee.placeholder = '未知留空';
    fee.value = row.fee ?? ''; currency.value = row.feeCurrency || ''; currency.placeholder = 'USD / HKD';
    currency.maxLength = 8; currency.pattern = '[a-zA-Z]{3,8}';
    const save = el('button', '保存日志'), feedback = el('span');
    feedback.setAttribute('role', 'status');
    const controls = el('div', null, 'controls');
    controls.append(field('费用', fee), field('币种', currency), save, feedback);
    form.append(field('交易笔记', note), controls);
    form.onsubmit = async event => {
      event.preventDefault();
      if (fee.value && !currency.value) { feedback.textContent = '请填写费用币种'; return; }
      save.disabled = true;
      const payload = { note: note.value.trim(), fee: fee.value === '' ? null : Number(fee.value),
        feeCurrency: fee.value === '' ? null : currency.value.toUpperCase() };
      try {
        await write(encodeURIComponent(row.id), 'PUT', payload, signal);
        feedback.textContent = '已保存，刷新后更新汇总';
      } catch (err) { feedback.textContent = err.message; } finally { save.disabled = false; }
    };
    detail.append(form); return detail;
  }
  function journal(data, signal) {
    const controls = el('div', null, 'controls'), date = el('input');
    date.type = 'date'; date.value = journalDate; date.setAttribute('aria-label', '复盘日期');
    date.onchange = () => { if (date.value) { journalDate = date.value; load(); } };
    controls.append(select('复盘周期', { day: '每日', week: '每周' }, journalPeriod, v => { journalPeriod = v; load(); }),
      date, el('small', data.start + ' 至 ' + data.end + ' · 上海时间'));
    const s = data.summary;
    const fees = Object.entries(s.fees).map(([key, val]) => num(val) + ' ' + key).join('，');
    const narrative = el('div', null, 'panel'), ai = el('button', '生成 AI 复盘'), result = el('p');
    ai.disabled = !s.orders;
    ai.onclick = async () => {
      ai.disabled = true; result.textContent = '正在生成…';
      try {
        const r = await write('review', 'POST', { period: journalPeriod, date: journalDate }, signal);
        result.textContent = r.status === 'completed' ? r.model + ' · ' + r.text :
          r.status === 'unconfigured' ? '尚未配置 AI 服务。' : '暂时无法生成复盘，汇总仍可查看。';
      } catch (err) { result.textContent = err.message; } finally { ai.disabled = false; }
    };
    narrative.append(el('p', '按委托创建时间统计，含部分成交。执行偏差按单等权，正数表示成交价较参考价不利。'),
      el('p', '已录费用 ' + (fees || '—') + ' · ' + s.missingFees + ' 笔成交单缺费用。'),
      ai, el('small', ' 点击后仅向配置的模型发送汇总指标，不含标的、笔记或账户信息。'), result);
    view.replaceChildren(controls, metrics(['委托数', s.orders], ['有成交', s.filled], ['待核对', s.pendingReview],
      ['平均偏差 · bp（' + s.priced + ' 笔）', num(s.meanCostBps)]), narrative, el('h2', '委托详情与笔记'));
    if (!data.rows.length) view.append(el('p', '该周期暂无委托，可以切换日期。', 'empty panel'));
    data.rows.forEach(row => view.append(journalRow(row, signal)));
  }
  const tabs = {
    treasury: async signal => {
      const data = await get('market/treasury', signal).catch(() => null);
      return () => {
        const dispose = window.Treasury.render(data, { view, el, metrics, table, select });
        signal.addEventListener('abort', dispose, { once: true });
      };
    },
    journal: async signal => {
      const data = await get('trade/journal?' + new URLSearchParams({ date: journalDate, period: journalPeriod }), signal);
      return () => journal(data, signal);
    },
    equity: async signal => {
      const [account, history] = await Promise.allSettled([get('account/summary?baseCurrency=USD', signal), get('trade/equity-history', signal)]);
      if (account.status === 'rejected' && history.status === 'rejected') throw new Error('资产数据暂不可用');
      return () => equity(account.value, history.value);
    },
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
    document.querySelector('h1').textContent = tab === 'treasury' ? '宏观看板' : '投资复盘';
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
