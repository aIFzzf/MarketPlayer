(function () {
  'use strict';
  const API = '/api/trade/backtests';
  const $ = id => document.getElementById(id);
  const PALETTE = ['#82adff', '#4bd9ac', '#f5c368', '#c792ea', '#ff9e64', '#7dcfff', '#ff7c8b', '#a3e635', '#f472b6'];
  const REASON = { signal: '信号 / 趋势离场', stop_loss: '止损', take_profit: '止盈', end_of_data: '数据结束平仓', manual: '手动' };
  const ACTION = { entered: '已入场', skipped_max_positions: '满仓跳过', skipped_cash: '资金不足', skipped_held: '已持有' };

  const state = {
    hub: null, hidden: new Set(), tag: '', charts: {},
    detail: null, trips: [], sort: { key: 'entryDate', dir: -1 }, selected: null, tab: 'overview',
  };

  // ---------- 工具 ----------
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const num = (v, d = 2) => isNum(v) ? Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
  const pct = (v, d = 2) => isNum(v) ? `${Number(v) > 0 ? '+' : ''}${num(v, d)}%` : '—';
  const cls = v => isNum(v) ? (Number(v) > 0 ? 'positive' : Number(v) < 0 ? 'negative' : '') : '';
  const dateOf = ts => new Date(ts * 1000).toISOString().slice(0, 10);
  const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
  const fmtTime = iso => iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—';
  const runLabel = id => id ? `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)} ${id.slice(9, 11)}:${id.slice(11, 13)}` : '—';
  const tag = reason => `<span class="tag ${esc(reason)}">${esc(REASON[reason] || reason)}</span>`;
  const colorOf = id => {
    const ids = (state.hub?.strategies || []).map(s => s.latest.strategyId).sort();
    const i = ids.indexOf(id);
    return PALETTE[(i < 0 ? 0 : i) % PALETTE.length];
  };

  function showError(message) { const box = $('error-box'); box.textContent = message || ''; box.hidden = !message; }

  function updateAuth() {
    const token = window.MarketAuth?.getToken();
    $('auth-pill').dataset.state = token ? 'in' : 'out';
    $('auth-pill').textContent = token ? '● 已登录' : '● 未登录';
    $('auth-banner').hidden = Boolean(token);
  }

  async function api(url) {
    const response = await window.MarketAuth.fetch(url);
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (response.status === 401) { updateAuth(); throw new Error('登录已失效或未登录，请先登录。'); }
    if (!response.ok) throw new Error(body?.error || `请求失败 (${response.status})`);
    return body;
  }

  function chartOptions(host, height, extra = {}) {
    return Object.assign({
      width: host.clientWidth, height,
      layout: { background: { color: 'transparent' }, textColor: '#9aabc1' },
      grid: { vertLines: { color: 'rgba(148,163,184,0.06)' }, horzLines: { color: 'rgba(148,163,184,0.06)' } },
      rightPriceScale: { borderColor: 'rgba(148,163,184,0.2)' },
      timeScale: { borderColor: 'rgba(148,163,184,0.2)' },
      crosshair: { mode: 0 },
    }, extra);
  }
  function dropChart(key) { if (state.charts[key]) { state.charts[key].remove(); delete state.charts[key]; } }

  function sortTable(rows, key, dir, pick = (r, k) => r[k]) {
    return [...rows].sort((a, b) => {
      const va = pick(a, key), vb = pick(b, key);
      if (va === vb) return 0;
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      return (va > vb ? 1 : -1) * dir;
    });
  }

  // ---------- 首页 ----------
  function filteredStrategies() {
    const q = $('hub-search').value.trim().toLowerCase();
    const sort = $('hub-sort').value;
    let list = (state.hub?.strategies || []).filter(s => {
      const l = s.latest;
      const hay = `${l.strategyName} ${l.strategyId} ${(l.tags || []).join(' ')} ${l.description || ''}`.toLowerCase();
      return (!q || hay.includes(q)) && (!state.tag || (l.tags || []).includes(state.tag));
    });
    if (sort === 'recent') list = sortTable(list, 'x', -1, s => s.latest.generatedAt);
    else if (sort === 'maxDrawdownPct') list = sortTable(list, 'x', 1, s => s.latest.stats.maxDrawdownPct);
    else list = sortTable(list, 'x', -1, s => s.latest.stats[sort]);
    return list;
  }

  function drawSparkline(canvas, curve, color) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    if (curve.length < 2) return;
    const vals = curve.map(p => p.value);
    const min = Math.min(...vals, 100), max = Math.max(...vals, 100);
    const y = v => h - 4 - (v - min) / (max - min || 1) * (h - 8);
    ctx.strokeStyle = 'rgba(148,163,184,0.3)'; ctx.setLineDash([3, 3]); ctx.beginPath();
    ctx.moveTo(0, y(100)); ctx.lineTo(w, y(100)); ctx.stroke(); ctx.setLineDash([]);
    ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.beginPath();
    vals.forEach((v, i) => { const x = i / (vals.length - 1) * w; if (i) ctx.lineTo(x, y(v)); else ctx.moveTo(x, y(v)); });
    ctx.stroke();
  }

  function renderHub() {
    const all = state.hub?.strategies || [];
    const list = filteredStrategies();
    const latest = all.map(s => s.latest.generatedAt).sort().at(-1);
    $('hub-meta').textContent = all.length
      ? `${all.length} 个策略 · 每个策略一个独立模拟盘账户 · 最近一次回测 ${fmtTime(latest)}`
      : '暂无回测记录';
    const tags = [...new Set(all.flatMap(s => s.latest.tags || []))];
    $('hub-tags').innerHTML = tags.length ? [`<button type="button" class="chip ${state.tag ? '' : 'active'}" data-tag="">全部</button>`,
      ...tags.map(t => `<button type="button" class="chip ${state.tag === t ? 'active' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`)].join('') : '';
    $('hub-empty').hidden = all.length > 0;
    $('hub-compare-panel').hidden = all.length === 0;

    $('hub-cards').innerHTML = list.map(s => {
      const l = s.latest, st = l.stats, color = colorOf(l.strategyId);
      const excess = l.benchmark ? st.totalReturnPct - l.benchmark.totalReturnPct : null;
      return `<button type="button" class="strategy-card" style="--accent:${color}" data-strategy="${esc(l.strategyId)}">
        <div><h3>${esc(l.strategyName)}</h3><div class="tags">${(l.tags || []).map(t => `<span class="chip">${esc(t)}</span>`).join('')}</div></div>
        ${l.description ? `<div class="desc">${esc(l.description)}</div>` : ''}
        <div class="metrics">
          <div class="metric"><div class="k">总收益</div><div class="v ${cls(st.totalReturnPct)}">${pct(st.totalReturnPct, 1)}</div>
            ${excess !== null ? `<div class="vs">vs ${esc(l.benchmark.symbol)} ${pct(excess, 1)}</div>` : ''}</div>
          <div class="metric"><div class="k">年化</div><div class="v ${cls(st.cagrPct)}">${pct(st.cagrPct, 1)}</div></div>
          <div class="metric"><div class="k">最大回撤</div><div class="v negative">${num(st.maxDrawdownPct, 1)}%</div></div>
          <div class="metric"><div class="k">Sharpe</div><div class="v">${num(st.sharpe)}</div></div>
          <div class="metric"><div class="k">交易</div><div class="v small">${num(st.trades, 0)}</div></div>
          <div class="metric"><div class="k">胜率</div><div class="v small">${num(st.winRatePct, 1)}%</div></div>
          <div class="metric"><div class="k">盈亏比</div><div class="v small">${num(st.profitFactor)}</div></div>
          <div class="metric"><div class="k">平均单笔</div><div class="v small ${cls(st.avgTradePct)}">${pct(st.avgTradePct)}</div></div>
        </div>
        <canvas data-spark="${esc(l.strategyId)}" aria-hidden="true"></canvas>
        <div class="card-foot"><span>${esc(l.period?.start)} → ${esc(l.period?.end)} · ${esc((l.universe || []).length)} 只</span>
          <span>运行 ${s.runCount} 次 · ${esc(fmtTime(l.generatedAt))}</span></div>
      </button>`;
    }).join('');
    document.querySelectorAll('canvas[data-spark]').forEach(c => {
      const s = list.find(x => x.latest.strategyId === c.dataset.spark);
      if (s) drawSparkline(c, s.curve, colorOf(s.latest.strategyId));
    });

    const head = [['strategyName', '策略'], ['totalReturnPct', '总收益'], ['excess', '超额'], ['cagrPct', '年化'], ['maxDrawdownPct', '最大回撤'],
      ['sharpe', 'Sharpe'], ['trades', '交易'], ['winRatePct', '胜率'], ['profitFactor', '盈亏比'], ['avgTradePct', '平均单笔'],
      ['avgOpenPositions', '平均持仓'], ['generatedAt', '最近运行']];
    $('hub-table').innerHTML = `<thead><tr>${head.map(([, l]) => `<th>${l}</th>`).join('')}</tr></thead><tbody>`
      + list.map(s => {
        const l = s.latest, st = l.stats;
        const excess = l.benchmark ? st.totalReturnPct - l.benchmark.totalReturnPct : null;
        return `<tr data-strategy="${esc(l.strategyId)}"><td><i class="dot" style="background:${colorOf(l.strategyId)}"></i> ${esc(l.strategyName)}</td>`
          + `<td class="${cls(st.totalReturnPct)}">${pct(st.totalReturnPct)}</td><td class="${cls(excess)}">${pct(excess)}</td>`
          + `<td class="${cls(st.cagrPct)}">${pct(st.cagrPct)}</td><td class="negative">${num(st.maxDrawdownPct)}%</td><td>${num(st.sharpe)}</td>`
          + `<td>${num(st.trades, 0)}</td><td>${num(st.winRatePct, 1)}%</td><td>${num(st.profitFactor)}</td>`
          + `<td class="${cls(st.avgTradePct)}">${pct(st.avgTradePct)}</td><td>${num(st.avgOpenPositions)}</td><td>${esc(fmtTime(l.generatedAt))}</td></tr>`;
      }).join('') + '</tbody>';
    renderHubChart(list);
  }

  function renderHubChart(list) {
    const host = $('hub-chart');
    dropChart('hub');
    if (!list.length || !window.LightweightCharts) { host.innerHTML = ''; $('hub-legend').innerHTML = ''; return; }
    host.innerHTML = '';
    const chart = LightweightCharts.createChart(host, chartOptions(host, 320));
    const legend = [];
    const benches = new Map();
    for (const s of list) {
      const id = s.latest.strategyId, color = colorOf(id);
      legend.push(`<button type="button" class="legend-item ${state.hidden.has(id) ? 'off' : ''}" data-legend="${esc(id)}"><i style="background:${color}"></i>${esc(s.latest.strategyName)}</button>`);
      if (s.latest.benchmark && s.benchmarkCurve.length) benches.set(`${s.latest.benchmark.symbol}|${s.latest.period?.start}`, s);
      if (state.hidden.has(id)) continue;
      chart.addLineSeries({ color, lineWidth: 2, priceLineVisible: false, lastValueVisible: true })
        .setData(s.curve.map(p => ({ time: p.date, value: p.value })));
    }
    for (const [key, s] of benches) {
      const id = `bench:${key}`;
      const label = `${s.latest.benchmark.symbol} 买入持有（${s.latest.period?.start} 起）`;
      legend.push(`<button type="button" class="legend-item ${state.hidden.has(id) ? 'off' : ''}" data-legend="${esc(id)}"><i style="background:#9aabc1"></i>${esc(label)}</button>`);
      if (state.hidden.has(id)) continue;
      chart.addLineSeries({ color: 'rgba(154,171,193,0.8)', lineWidth: 1, lineStyle: 2, priceLineVisible: false })
        .setData(s.benchmarkCurve.map(p => ({ time: p.date, value: p.value })));
    }
    $('hub-legend').innerHTML = legend.join('');
    chart.timeScale().fitContent();
    state.charts.hub = chart;
  }

  async function loadHub() {
    state.hub = await api(API);
    renderHub();
  }

  // ---------- 详情 ----------
  function buildTrips(ledger, signals) {
    const open = new Map();
    const trips = [];
    for (const t of [...ledger].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id)) {
      if (t.side === 'buy') { open.set(t.symbol, t); continue; }
      const buy = open.get(t.symbol);
      if (!buy) continue;
      open.delete(t.symbol);
      const entryDate = dateOf(buy.timestamp), exitDate = dateOf(t.timestamp);
      const signal = signals.filter(s => s.symbol === t.symbol && s.date <= entryDate && s.action === 'entered').at(-1) || null;
      trips.push({
        id: trips.length + 1, symbol: t.symbol, entryDate, exitDate, entryTs: buy.timestamp, exitTs: t.timestamp,
        entryPrice: buy.fillPrice, exitPrice: t.fillPrice, quantity: buy.quantity, cost: buy.quantity * buy.fillPrice + buy.commission,
        pnl: t.realizedPnl, pnlPct: t.realizedPnlPct ?? 0, reason: t.reason, holdDays: daysBetween(entryDate, exitDate), signal,
      });
    }
    for (const buy of open.values()) {
      trips.push({ id: trips.length + 1, symbol: buy.symbol, entryDate: dateOf(buy.timestamp), exitDate: null, entryTs: buy.timestamp, exitTs: null,
        entryPrice: buy.fillPrice, exitPrice: null, quantity: buy.quantity, cost: buy.quantity * buy.fillPrice, pnl: null, pnlPct: null,
        reason: 'open', holdDays: null, signal: null });
    }
    return trips;
  }

  function card(label, value, sub = '', klass = '') {
    return `<div class="card"><div class="label">${esc(label)}</div><div class="value ${klass}">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
  }

  function renderDetailHeader() {
    const { run, runs, account } = state.detail;
    const st = run.stats;
    $('d-title').textContent = run.strategyName;
    $('crumb-name').textContent = run.strategyName;
    document.title = `${run.strategyName} · 回测中心 · MarketPlayer`;
    $('d-desc').textContent = run.description || '';
    $('d-tags').innerHTML = (run.tags || []).map(t => `<span class="chip">${esc(t)}</span>`).join('');
    $('d-run').innerHTML = runs.map((r, i) => `<option value="${esc(r.runId)}" ${r.runId === run.runId ? 'selected' : ''}>${esc(runLabel(r.runId))}${i === 0 ? '（最新）' : ''} · ${pct(r.stats.totalReturnPct, 1)}</option>`).join('');
    const isLatest = runs[0]?.runId === run.runId;
    $('d-meta').innerHTML = [
      `运行于 ${esc(fmtTime(run.generatedAt))}`,
      `区间 ${esc(run.period.start)} → ${esc(run.period.end)}`,
      `${esc(run.universe.length)} 只${run.market ? ' · ' + esc(run.market.toUpperCase()) : ''}`,
      run.account ? `账户 <b>${esc(run.account.displayName)}</b>${run.account.userId ? ` <code>${esc(run.account.userId)}</code>` : ''}` : '',
      account ? `账户当前权益 ${num(account.equity)}（${account.ledgerCount} 条流水 · 写入 ${esc(fmtTime(account.updatedAt))}）`
        : (!isLatest && run.account ? '历史运行：账户已被之后的运行覆盖，以下为当次保存的记录' : ''),
    ].filter(Boolean).join(' · ');
    const equity = run.initialCapital * (1 + st.totalReturnPct / 100);
    const bench = run.benchmark;
    $('d-cards').innerHTML = [
      card('期末权益', num(equity), `初始 ${num(run.initialCapital, 0)}`),
      card('总收益', pct(st.totalReturnPct), `年化 ${pct(st.cagrPct)}`, cls(st.totalReturnPct)),
      card(bench ? `${bench.symbol} 买入持有` : '基准', pct(bench?.totalReturnPct), bench ? `超额 ${pct(st.totalReturnPct - bench.totalReturnPct)}` : '', cls(bench?.totalReturnPct)),
      card('最大回撤', `${num(-st.maxDrawdownPct)}%`, `Sharpe ${num(st.sharpe)}`, 'negative'),
      card('交易笔数', num(st.trades, 0), `信号 ${num(st.signals, 0)} · 跳过 ${num(st.signalsSkipped, 0)}`),
      card('胜率', `${num(st.winRatePct, 1)}%`, `盈亏比 ${num(st.profitFactor)}`),
      card('平均单笔', pct(st.avgTradePct), `中位 ${pct(st.medianTradePct)} · 最好 ${pct(st.bestTradePct, 1)}`, cls(st.avgTradePct)),
      card('平均持有', isNum(st.avgHoldCalendarDays) ? `${num(st.avgHoldCalendarDays, 1)} 天` : '—', `平均持仓 ${num(st.avgOpenPositions)} 只`),
    ].join('');
    $('tab-trades-count').textContent = state.trips.length;
    $('tab-signals-count').textContent = run.signals.length;
    $('tab-ledger-count').textContent = run.trades.length;
    $('tab-runs-count').textContent = runs.length;
  }

  function renderEquity() {
    const run = state.detail.run;
    dropChart('equity'); dropChart('dd');
    const host = $('d-equity'), ddHost = $('d-drawdown');
    if (!run.equityCurve.length || !window.LightweightCharts) { host.innerHTML = '<p class="muted">暂无权益曲线</p>'; ddHost.innerHTML = ''; return; }
    host.innerHTML = ''; ddHost.innerHTML = '';
    const chart = LightweightCharts.createChart(host, chartOptions(host, 320));
    const strat = chart.addLineSeries({ color: '#82adff', lineWidth: 2, title: '策略' });
    strat.setData(run.equityCurve.map(p => ({ time: p.date, value: p.equity })));
    if (run.benchmark?.curve?.length) {
      chart.addLineSeries({ color: '#f5c368', lineWidth: 1, title: run.benchmark.symbol })
        .setData(run.benchmark.curve.map(p => ({ time: p.date, value: p.equity })));
      $('d-bench-label').textContent = `${run.benchmark.symbol} 买入持有（同等初始资金）`;
    }
    const dates = new Set(run.equityCurve.map(p => p.date));
    strat.setMarkers(state.trips.filter(t => t.exitDate && dates.has(t.exitDate)).map(t => ({
      time: t.exitDate, position: t.pnl > 0 ? 'aboveBar' : 'belowBar', color: t.pnl > 0 ? '#4bd9ac' : '#ff7c8b', shape: 'circle', text: '',
    })).sort((a, b) => a.time.localeCompare(b.time)));
    chart.timeScale().fitContent();

    const dd = LightweightCharts.createChart(ddHost, chartOptions(ddHost, 120, { timeScale: { visible: false } }));
    let peak = run.initialCapital;
    dd.addAreaSeries({ lineColor: '#ff7c8b', topColor: 'rgba(255,124,139,0.05)', bottomColor: 'rgba(255,124,139,0.35)', lineWidth: 1,
      priceFormat: { type: 'percent' }, invertFilledArea: true })
      .setData(run.equityCurve.map(p => { peak = Math.max(peak, p.equity); return { time: p.date, value: +((p.equity / peak - 1) * 100).toFixed(3) }; }));
    dd.timeScale().fitContent();
    chart.timeScale().subscribeVisibleLogicalRangeChange(range => { if (range) dd.timeScale().setVisibleLogicalRange(range); });
    state.charts.equity = chart; state.charts.dd = dd;
  }

  function renderBreakdowns() {
    const done = state.trips.filter(t => t.exitDate);
    const group = keyFn => {
      const map = new Map();
      for (const t of done) {
        const k = keyFn(t), g = map.get(k) || { n: 0, win: 0, pnl: 0, pctSum: 0 };
        g.n++; g.win += t.pnl > 0 ? 1 : 0; g.pnl += t.pnl; g.pctSum += t.pnlPct;
        map.set(k, g);
      }
      return [...map.entries()];
    };
    const rows = (entries, label) => `<thead><tr><th>${label}</th><th>笔数</th><th>胜率</th><th>平均单笔</th><th>累计盈亏</th></tr></thead><tbody>`
      + (entries.length ? entries.map(([k, g]) => `<tr><td>${k}</td><td>${g.n}</td><td>${num(g.win / g.n * 100, 1)}%</td>`
        + `<td class="${cls(g.pctSum)}">${pct(g.pctSum / g.n)}</td><td class="${cls(g.pnl)}">${num(g.pnl)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="muted">暂无已完成交易</td></tr>') + '</tbody>';
    $('d-year').innerHTML = rows(group(t => t.exitDate.slice(0, 4)).sort((a, b) => a[0].localeCompare(b[0])).map(([k, g]) => [esc(k), g]), '年份');
    $('d-reason').innerHTML = rows(group(t => t.reason).map(([k, g]) => [tag(k), g]), '离场原因');
    const variants = state.detail.run.variants || [];
    $('d-variants-panel').hidden = !variants.length;
    $('d-variants').innerHTML = '<thead><tr><th>方案</th><th>总收益</th><th>年化</th><th>最大回撤</th><th>Sharpe</th><th>交易</th><th>胜率</th><th>盈亏比</th><th>平均单笔</th><th>平均持仓</th></tr></thead><tbody>'
      + variants.map(v => `<tr><td>${esc(v.name)}</td><td class="${cls(v.stats.totalReturnPct)}">${pct(v.stats.totalReturnPct)}</td>`
        + `<td>${pct(v.stats.cagrPct)}</td><td class="negative">${num(v.stats.maxDrawdownPct)}%</td><td>${num(v.stats.sharpe)}</td><td>${v.stats.trades}</td>`
        + `<td>${num(v.stats.winRatePct, 1)}%</td><td>${num(v.stats.profitFactor)}</td><td class="${cls(v.stats.avgTradePct)}">${pct(v.stats.avgTradePct)}</td>`
        + `<td>${num(v.stats.avgOpenPositions)}</td></tr>`).join('') + '</tbody>';
  }

  const TRIP_COLUMNS = [['id', '#'], ['symbol', '代码'], ['entryDate', '买入日'], ['entryPrice', '买入价'], ['exitDate', '卖出日'], ['exitPrice', '卖出价'],
    ['quantity', '数量'], ['cost', '投入'], ['pnl', '盈亏'], ['pnlPct', '收益率'], ['holdDays', '持有天数'], ['reason', '离场原因']];

  function filteredTrips() {
    const symbol = $('f-symbol').value, outcome = $('f-outcome').value, reason = $('f-reason').value;
    return sortTable(state.trips.filter(t => (!symbol || t.symbol === symbol) && (!reason || t.reason === reason)
      && (!outcome || (outcome === 'win' ? t.pnl > 0 : t.pnl !== null && t.pnl <= 0))), state.sort.key, state.sort.dir);
  }

  function renderTrips() {
    const rows = filteredTrips();
    $('trade-count').textContent = `${rows.length} / ${state.trips.length} 笔`;
    const arrow = k => state.sort.key === k ? (state.sort.dir > 0 ? ' ▲' : ' ▼') : '';
    $('trade-table').innerHTML = `<thead><tr>${TRIP_COLUMNS.map(([k, l]) => `<th class="sortable" data-sort="${k}">${l}${arrow(k)}</th>`).join('')}</tr></thead><tbody>`
      + (rows.length ? rows.map(t => `<tr data-trip="${t.id}" class="${state.selected === t.id ? 'selected' : ''}"><td>${t.id}</td><td>${esc(t.symbol)}</td>`
        + `<td>${esc(t.entryDate)}</td><td>${num(t.entryPrice)}</td><td>${esc(t.exitDate || '持仓中')}</td><td>${num(t.exitPrice)}</td>`
        + `<td>${num(t.quantity, 4)}</td><td>${num(t.cost)}</td><td class="${cls(t.pnl)}">${num(t.pnl)}</td>`
        + `<td class="${cls(t.pnlPct)}">${pct(t.pnlPct)}</td><td>${t.holdDays ?? '—'}</td><td>${t.reason === 'open' ? '持仓中' : tag(t.reason)}</td></tr>`).join('')
        : `<tr><td colspan="${TRIP_COLUMNS.length}" class="muted">没有符合条件的交易</td></tr>`) + '</tbody>';
  }

  function fillTripFilters() {
    const symbols = [...new Set(state.trips.map(t => t.symbol))].sort();
    $('f-symbol').innerHTML = '<option value="">全部代码</option>' + symbols.map(s => `<option>${esc(s)}</option>`).join('');
    const reasons = [...new Set(state.trips.map(t => t.reason).filter(r => r !== 'open'))];
    $('f-reason').innerHTML = '<option value="">全部离场原因</option>' + reasons.map(r => `<option value="${esc(r)}">${esc(REASON[r] || r)}</option>`).join('');
    $('f-outcome').value = '';
  }

  function renderSignals() {
    const signals = [...state.detail.run.signals].reverse();
    const cols = [...new Set(signals.flatMap(s => Object.keys(s.fields || {})))];
    $('signal-table').innerHTML = `<thead><tr><th>信号日</th><th>代码</th>${cols.map(c => `<th>${esc(c)}</th>`).join('')}<th>动作</th></tr></thead><tbody>`
      + (signals.length ? signals.map(s => `<tr><td>${esc(s.date)}</td><td>${esc(s.symbol)}</td>`
        + cols.map(c => { const v = s.fields?.[c]; return `<td>${typeof v === 'number' ? num(v, Math.abs(v) < 10 && !Number.isInteger(v) ? 3 : 2) : esc(v ?? '—')}</td>`; }).join('')
        + `<td><span class="tag ${s.action === 'entered' ? 'take_profit' : 'skip'}">${esc(ACTION[s.action] || s.action)}</span></td></tr>`).join('')
        : `<tr><td colspan="${cols.length + 3}" class="muted">暂无信号</td></tr>`) + '</tbody>';
  }

  function renderLedger() {
    const { run, account } = state.detail;
    const ledger = [...run.trades].reverse();
    $('ledger-source').textContent = `${ledger.length} 条 · ${account ? '与模拟盘账户一致' : '当次运行保存的记录'}`;
    $('ledger-table').innerHTML = '<thead><tr><th>#</th><th>日期</th><th>代码</th><th>方向</th><th>数量</th><th>参考价</th><th>成交价</th><th>手续费</th><th>已实现盈亏</th><th>收益率</th><th>原因</th></tr></thead><tbody>'
      + ledger.map(t => `<tr><td>${t.id}</td><td>${esc(dateOf(t.timestamp))}</td><td>${esc(t.symbol)}</td>`
        + `<td class="${t.side === 'buy' ? 'positive' : 'negative'}">${t.side === 'buy' ? '买入' : '卖出'}</td><td>${num(t.quantity, 4)}</td>`
        + `<td>${num(t.referencePrice)}</td><td>${num(t.fillPrice)}</td><td>${num(t.commission)}</td>`
        + `<td class="${cls(t.realizedPnl)}">${t.side === 'sell' ? num(t.realizedPnl) : '—'}</td>`
        + `<td class="${cls(t.realizedPnlPct)}">${t.side === 'sell' ? pct(t.realizedPnlPct) : '—'}</td>`
        + `<td>${t.side === 'sell' ? tag(t.reason) : esc(t.reason === 'signal' ? '信号入场' : t.reason)}</td></tr>`).join('') + '</tbody>';
  }

  function renderRuns() {
    const { runs, run } = state.detail;
    $('runs-table').innerHTML = '<thead><tr><th>运行时间</th><th>区间</th><th>股票数</th><th>总收益</th><th>年化</th><th>最大回撤</th><th>Sharpe</th><th>交易</th><th>胜率</th><th>盈亏比</th></tr></thead><tbody>'
      + runs.map(r => `<tr data-run="${esc(r.runId)}" class="${r.runId === run.runId ? 'current selected' : ''}"><td>${esc(runLabel(r.runId))}</td>`
        + `<td>${esc(r.period.start)} → ${esc(r.period.end)}</td><td>${r.universe.length}</td>`
        + `<td class="${cls(r.stats.totalReturnPct)}">${pct(r.stats.totalReturnPct)}</td><td>${pct(r.stats.cagrPct)}</td>`
        + `<td class="negative">${num(r.stats.maxDrawdownPct)}%</td><td>${num(r.stats.sharpe)}</td><td>${r.stats.trades}</td>`
        + `<td>${num(r.stats.winRatePct, 1)}%</td><td>${num(r.stats.profitFactor)}</td></tr>`).join('') + '</tbody>';
  }

  function renderRules() {
    const run = state.detail.run;
    $('d-rules').innerHTML = (run.rules || []).map(r => {
      const m = String(r).match(/^([^：:]{1,8})[：:](.*)$/);
      return `<li>${m ? `<b>${esc(m[1])}</b>：${esc(m[2])}` : esc(r)}</li>`;
    }).join('') || '<li class="muted">未登记规则说明</li>';
    $('d-notes').innerHTML = (run.notes || []).map(n => `<li>${esc(n)}</li>`).join('');
    const params = Object.entries(run.params || {}).filter(([, v]) => v !== undefined);
    $('d-params').innerHTML = '<thead><tr><th>参数</th><th>值</th></tr></thead><tbody>'
      + (params.length ? params.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`).join('')
        : '<tr><td colspan="2" class="muted">无</td></tr>') + '</tbody>';
    $('d-universe-count').textContent = `${run.universe.length} 只`;
    $('d-universe').innerHTML = run.universe.map(s => `<span class="chip">${esc(s)}</span>`).join('');
  }

  async function showTrip(id) {
    const trip = state.trips.find(t => t.id === id);
    if (!trip) return;
    state.selected = id;
    renderTrips();
    $('trade-detail').hidden = false;
    $('detail-title').textContent = `#${trip.id} ${trip.symbol} · ${trip.entryDate} → ${trip.exitDate || '持仓中'}`;
    const s = trip.signal;
    const facts = [['信号日', esc(s?.date ?? '—')], ['买入价', num(trip.entryPrice)], ['卖出价', num(trip.exitPrice)],
      ['收益率', `<span class="${cls(trip.pnlPct)}">${pct(trip.pnlPct)}</span>`], ['离场', trip.reason === 'open' ? '持仓中' : tag(trip.reason)],
      ['持有', trip.holdDays !== null ? `${trip.holdDays} 天` : '—']];
    for (const [k, v] of Object.entries(s?.fields || {})) facts.push([esc(k), typeof v === 'number' ? num(v) : esc(v ?? '—')]);
    $('detail-facts').innerHTML = facts.map(([k, v]) => `<div>${k}：<b>${v}</b></div>`).join('');
    $('trade-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });

    const host = $('detail-chart');
    dropChart('trade');
    host.innerHTML = '<p class="muted">加载 K 线…</p>';
    try {
      const { bars } = await api(`${API}/bars/${encodeURIComponent(trip.symbol)}`);
      if (state.selected !== id) return;
      const from = (s ? Date.parse(s.date) / 1000 : trip.entryTs) - 150 * 86400;
      const to = (trip.exitTs ?? trip.entryTs) + 40 * 86400;
      host.innerHTML = '';
      const chart = LightweightCharts.createChart(host, chartOptions(host, 420));
      const candles = chart.addCandlestickSeries({ upColor: '#ff7c8b', downColor: '#4bd9ac', borderVisible: false, wickUpColor: '#ff7c8b', wickDownColor: '#4bd9ac' });
      candles.setData(bars.filter(b => b.timestamp >= from && b.timestamp <= to)
        .map(b => ({ time: dateOf(b.timestamp), open: b.open, high: b.high, low: b.low, close: b.close })));
      for (const l of s?.levels || []) {
        candles.createPriceLine({ price: l.price, color: l.color || '#9aabc1', title: l.label, lineWidth: 1, lineStyle: l.style ?? 2, axisLabelVisible: true });
      }
      const markers = [];
      if (s) markers.push({ time: s.date, position: 'belowBar', color: '#82adff', shape: 'circle', text: s.marker || '信号' });
      markers.push({ time: trip.entryDate, position: 'belowBar', color: '#4bd9ac', shape: 'arrowUp', text: `买 ${num(trip.entryPrice)}` });
      if (trip.exitDate) markers.push({ time: trip.exitDate, position: 'aboveBar', color: '#ff7c8b', shape: 'arrowDown', text: `卖 ${num(trip.exitPrice)}` });
      candles.setMarkers(markers.sort((a, b) => a.time.localeCompare(b.time)));
      chart.timeScale().fitContent();
      state.charts.trade = chart;
    } catch (error) {
      host.innerHTML = `<p class="negative">${esc(error.message)}</p>`;
    }
  }

  function exportCsv() {
    const rows = filteredTrips();
    const header = ['id', 'symbol', 'signal_date', 'entry_date', 'entry_price', 'exit_date', 'exit_price', 'quantity', 'pnl', 'pnl_pct', 'hold_days', 'reason'];
    const lines = rows.map(t => [t.id, t.symbol, t.signal?.date ?? '', t.entryDate, t.entryPrice, t.exitDate ?? '', t.exitPrice ?? '',
      t.quantity, t.pnl ?? '', t.pnlPct ?? '', t.holdDays ?? '', t.reason].join(','));
    const blob = new Blob([[header.join(','), ...lines].join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.detail.run.strategyId}-${state.detail.run.runId}-trades.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tabs [data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach(p => { p.hidden = p.dataset.panel !== tab; });
    // 隐藏状态下创建的图表宽度为 0，切回时重设
    requestAnimationFrame(() => {
      for (const [key, hostId] of [['equity', 'd-equity'], ['dd', 'd-drawdown'], ['trade', 'detail-chart']]) {
        if (state.charts[key]) state.charts[key].applyOptions({ width: $(hostId).clientWidth });
      }
    });
  }

  async function loadDetail(strategyId, runId) {
    const url = `${API}/${encodeURIComponent(strategyId)}${runId ? `?run=${encodeURIComponent(runId)}` : ''}`;
    state.detail = await api(url);
    if (!state.hub) { try { state.hub = await api(API); } catch { /* 颜色可退化 */ } }
    state.trips = buildTrips(state.detail.run.trades, state.detail.run.signals);
    state.selected = null;
    state.sort = { key: 'entryDate', dir: -1 };
    $('trade-detail').hidden = true;
    dropChart('trade');
    fillTripFilters();
    renderDetailHeader();
    setTab(state.tab);
    renderEquity(); renderBreakdowns(); renderTrips(); renderSignals(); renderLedger(); renderRuns(); renderRules();
  }

  // ---------- 路由 ----------
  function parseRoute() {
    const m = location.hash.match(/^#\/s\/([a-z0-9-]+)(?:\/(\d{8}-\d{6}))?/);
    return m ? { view: 'detail', strategyId: m[1], runId: m[2] } : { view: 'hub' };
  }

  async function route() {
    showError('');
    if (!window.MarketAuth?.getToken()) { updateAuth(); $('hub-view').hidden = true; $('detail-view').hidden = true; return; }
    const r = parseRoute();
    $('hub-view').hidden = r.view !== 'hub';
    $('detail-view').hidden = r.view !== 'detail';
    try {
      if (r.view === 'hub') { document.title = '回测中心 · MarketPlayer'; dropChart('equity'); dropChart('dd'); dropChart('trade'); await loadHub(); }
      else { dropChart('hub'); await loadDetail(r.strategyId, r.runId); }
      window.scrollTo({ top: 0 });
    } catch (error) {
      showError(error.message);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    window.MarketAuth.mount($('bt-auth-form'));
    window.MarketAuth.subscribe(() => { updateAuth(); state.hub = null; route(); });
    updateAuth();
    window.addEventListener('hashchange', route);

    $('hub-search').addEventListener('input', renderHub);
    $('hub-sort').addEventListener('change', renderHub);
    $('hub-tags').addEventListener('click', e => { const b = e.target.closest('[data-tag]'); if (b) { state.tag = b.dataset.tag; renderHub(); } });
    $('hub-legend').addEventListener('click', e => {
      const b = e.target.closest('[data-legend]');
      if (!b) return;
      const id = b.dataset.legend;
      if (state.hidden.has(id)) state.hidden.delete(id); else state.hidden.add(id);
      renderHubChart(filteredStrategies());
    });
    const openStrategy = e => { const el = e.target.closest('[data-strategy]'); if (el) location.hash = `#/s/${el.dataset.strategy}`; };
    $('hub-cards').addEventListener('click', openStrategy);
    $('hub-table').addEventListener('click', openStrategy);

    document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) setTab(b.dataset.tab); });
    $('d-run').addEventListener('change', e => {
      const latest = state.detail?.runs?.[0]?.runId;
      location.hash = `#/s/${state.detail.run.strategyId}${e.target.value === latest ? '' : '/' + e.target.value}`;
    });
    $('runs-table').addEventListener('click', e => {
      const row = e.target.closest('[data-run]');
      if (!row) return;
      const latest = state.detail?.runs?.[0]?.runId;
      state.tab = 'overview';
      location.hash = `#/s/${state.detail.run.strategyId}${row.dataset.run === latest ? '' : '/' + row.dataset.run}`;
    });
    ['f-symbol', 'f-outcome', 'f-reason'].forEach(id => $(id).addEventListener('change', renderTrips));
    $('export-csv').addEventListener('click', exportCsv);
    $('detail-close').addEventListener('click', () => { $('trade-detail').hidden = true; state.selected = null; dropChart('trade'); renderTrips(); });
    $('trade-table').addEventListener('click', e => {
      const th = e.target.closest('th[data-sort]');
      if (th) { const k = th.dataset.sort; state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : -1 }; renderTrips(); return; }
      const row = e.target.closest('tr[data-trip]');
      if (row) showTrip(Number(row.dataset.trip));
    });
    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        for (const [key, hostId] of [['hub', 'hub-chart'], ['equity', 'd-equity'], ['dd', 'd-drawdown'], ['trade', 'detail-chart']]) {
          if (state.charts[key]) state.charts[key].applyOptions({ width: $(hostId).clientWidth });
        }
        if (!$('hub-view').hidden) document.querySelectorAll('canvas[data-spark]').forEach(c => {
          const s = (state.hub?.strategies || []).find(x => x.latest.strategyId === c.dataset.spark);
          if (s) drawSparkline(c, s.curve, colorOf(s.latest.strategyId));
        });
      }, 150);
    });
    route();
  });
})();
