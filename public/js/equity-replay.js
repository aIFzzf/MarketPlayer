(function () {
  'use strict';
  const pct = v => v.toFixed(2) + '%';
  const stamp = at => new Date(Number(at)).toLocaleString('zh-CN', { hour12: false });
  const direction = s => s === 'buy' ? '买入' : '卖出';
  const methods = { trend: '双均线趋势', momentum: '20 日动量' };

  function download(filename, text, type) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type }));
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1500);
  }

  function report(target, data, ui) {
    const { el, graph, metrics, table, fmt, button } = ui;
    const { code, params, curve, trades, net, benchmark, maxDrawdown, exposure, missing, runId } = data;
    const prefix = code + '-' + runId.slice(0, 10);
    const exportDaily = () => {
      const keys = Object.keys(curve[0]);
      const lines = [keys.join(','), ...curve.map(row => keys.map(k => row[k]).join(','))];
      download(prefix + '.csv', lines.join('\r\n'), 'text/csv');
    };
    const header = el('div', null, 'heading');
    const method = methods[params.strategy] + (params.strategy === 'trend' ? ' ' + params.fast + '/' + params.slow : '');
    header.append(el('h2', code + '　' + method), el('small', curve[0].day + ' — ' + curve.at(-1).day + '　·　' + curve.length + ' 个交易日'));
    const chart = el('section', null, 'panel lab-chart'), tabs = el('div', null, 'controls'), plot = el('div');
    const labels = {
      equity: ['净值', '策略净值', '持有基准'],
      drawdown: ['回撤', '策略回撤 %'],
      lines: ['均线', '快线', '慢线'],
      factors: ['因子', '20 日动量 %', '年化波动 %'],
    };
    const fields = { equity: ['equity', 'benchmark'], drawdown: ['drawdown'], lines: ['fast', 'slow'], factors: ['momentum', 'volatility'] };
    let active = 'equity';
    function draw(key) {
      active = key;
      for (const btn of tabs.children) btn.setAttribute('aria-pressed', String(btn.dataset.key === key));
      const series = curve.map(r => ({
        day: key === 'lines' || key === 'factors' ? r.signalDay : r.day, values: fields[key].map(k => r[k]),
      }));
      const output = el('output'), legend = el('div', null, 'controls');
      legend.append(el('span', '● ' + labels[key][1], 'benchmark'));
      if (labels[key][2]) legend.append(el('span', '● ' + labels[key][2], 'short-rate'));
      plot.replaceChildren(legend, graph(series, output, plot.clientWidth), output);
    }
    for (const [key, names] of Object.entries(labels)) {
      const btn = button(names[0], () => draw(key)); btn.dataset.key = key; tabs.append(btn);
    }
    chart.append(tabs, plot);
    const summary = metrics(['策略收益', pct(net)], ['持有基准', pct(benchmark)],
      ['最大回撤', pct(maxDrawdown), 'down'], ['持仓时间占比', pct(exposure)]);
    const context = el('p', '单边费率 ' + params.feeBps + ' bp · 滑点 ' + params.slipBps + ' bp · ' +
      (params.gate ? '10Y − 2Y 为正时允许持仓，缺值空仓 ' + missing + ' 天' : '未启用利差过滤'));
    const ledger = el('details'), daily = el('details');
    ledger.open = true;
    ledger.append(el('summary', '模拟成交 · ' + trades.length + ' 笔'),
      trades.length ? table(['信号日', '成交日', '方向', '复权成交价', '利差日期', '利差 bp'],
        trades.slice().reverse().map(t => [t.signalDay, t.day, direction(t.side), fmt(t.fill), t.macroDay, fmt(t.spread)]))
        : el('p', '该区间没有模拟成交。'));
    daily.append(el('summary', '逐日因子与净值'));
    daily.ontoggle = () => {
      if (daily.open && daily.children.length === 1)
        daily.append(table(['交易日', '信号日', '快线', '慢线', '动量', '波动率', '利差 bp', '持仓', '净值'],
          curve.slice().reverse().map(r => [r.day, r.signalDay, fmt(r.fast), fmt(r.slow), pct(r.momentum), pct(r.volatility),
            fmt(r.spread), r.held ? '是' : '否', fmt(r.equity)])));
    };
    const meta = el('details');
    meta.append(el('summary', '复现信息与计算规则'),
      el('p', 'Yahoo Finance · 日线归档 ' + stamp(params.version.slice(0, 13)) +
        ' · 宏观截止 ' + (params.asOf ? stamp(params.asOf) : '无') + '\n运行编号 ' + runId),
      el('p', '基准与策略初始净值 100，按相同成本模拟。只做多，可持有碎股。收盘判断，下一有效日开盘成交，持仓按收盘价计值，期末不强制卖出。'),
      el('p', '复权因子为调整后收盘价除以原收盘价。动量为 20 个交易日涨跌幅，波动率按 20 日对数收益样本标准差和每年 252 日折算。'),
      el('p', '利差取信号日之前最近的共同观测值，最多沿用 7 个自然日。历史快照可能包含修订，不能还原原始发布时点。'));
    const actions = el('div', null, 'controls');
    actions.append(button('逐日 CSV', exportDaily), button('完整报告 JSON', () =>
      download(prefix + '.json', JSON.stringify(data), 'application/json')));
    target.replaceChildren(header, context, summary, chart, actions, ledger, daily, meta);
    draw('equity');
    return () => draw(active);
  }

  function render(ui) {
    const { signal, view, status, el } = ui;
    const layout = el('div', null, 'lab'), form = el('form', null, 'panel lab-settings'), output = el('div', null, 'lab-result');
    view.append(layout); layout.append(form, output);
    form.append(el('h2', '回测设置'));
    const inputs = {};
    function field(parent, name, label, value, options) {
      const wrap = el('label', label), input = el(options ? 'select' : 'input');
      input.name = name; inputs[name] = input;
      if (options) for (const [id, text] of Object.entries(options)) input.add(new Option(text, id));
      else if (typeof value === 'number') {
        input.type = 'number'; input.min = '0'; input.max = '100'; input.step = 'any'; input.required = true;
      } else if (name === 'symbol') { input.required = true; input.maxLength = 24; }
      else input.type = 'date';
      input.value = value;
      wrap.append(input); parent.append(wrap);
      return input;
    }
    function pair() { const group = el('div', null, 'lab-pair'); form.append(group); return group; }
    const stock = pair();
    const market = field(stock, 'market', '市场', 'us', { us: '美股', hk: '港股', a: 'A 股' });
    const symbol = field(stock, 'symbol', '代码', 'AAPL');
    const strategy = field(form, 'strategy', '策略', 'trend', methods);
    const averages = pair();
    for (const [key, label, n, max] of [['fast', '快线（日）', 20, 120], ['slow', '慢线（日）', 60, 250]]) {
      const box = field(averages, key, label, n); box.step = '1'; box.min = key === 'fast' ? '2' : '3'; box.max = max;
    }
    const costs = pair();
    field(costs, 'feeBps', '费率（bp）', 3); field(costs, 'slipBps', '滑点（bp）', 5);
    field(form, 'from', '开始日期', ''); field(form, 'to', '结束日期', '');
    const gate = el('input'); gate.type = 'checkbox'; gate.name = 'gate';
    const gateLabel = el('label', null, 'lab-gate'); gateLabel.append(gate, '美债利差为正才持仓');
    form.append(gateLabel);
    const version = field(form, 'version', '日线版本', '', { '': '本地最新，首次自动下载', refresh: '更新日线并回测' });
    const asOf = field(form, 'asOf', '宏观版本', '', { '': '最新归档' });
    const submit = el('button', '运行回测', 'primary');
    const hint = el('p');
    form.append(submit, hint, el('p', '只模拟，不提交订单。首次使用利差过滤，先到宏观研究同步数据。'));
    function explain() {
      hint.textContent = strategy.value === 'trend' ? '快线高于慢线时持仓，否则空仓。' : '20 日动量为正时持仓，否则空仓。均线仅用于展示和预热。';
    }
    explain(); strategy.onchange = explain;
    function resetStock() { version.options.length = 2; version.value = ''; }
    market.onchange = () => { symbol.value = { us: 'AAPL', hk: '700', a: '600519' }[market.value]; resetStock(); };
    symbol.oninput = resetStock;
    form.oninput = () => { status.textContent = '设置已修改，请重新运行。'; output.replaceChildren(); };
    let redraw;
    const observer = new ResizeObserver(() => { if (output.childElementCount) redraw?.(); });
    observer.observe(output);
    signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    async function run(e) {
      e?.preventDefault();
      if (submit.disabled) return;
      const params = { gate: gate.checked };
      for (const [key, input] of Object.entries(inputs)) {
        if (!input.value) continue;
        if (key === 'version' && input.value === 'refresh') params.refresh = true;
        else params[key] = input.type === 'number' || key === 'asOf' ? Number(input.value) : input.value;
      }
      for (const control of form.elements) control.disabled = true;
      status.textContent = '正在读取日线并执行 Python 回测…';
      redraw = null; output.replaceChildren();
      try {
        const response = await window.MarketAuth.fetch('/api/market/research/backtest', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal,
        });
        const payload = await response.json();
        if (signal.aborted) return;
        if (!response.ok) throw new Error(payload.error || '研究服务不可用');
        version.options.length = 2;
        for (const v of payload.versions) version.add(new Option(stamp(v.slice(0, 13)), v));
        version.value = payload.params.version;
        asOf.options.length = 1;
        for (const at of payload.snapshots) asOf.add(new Option(stamp(at), String(at)));
        if (!payload.params.asOf) asOf.add(new Option('不使用宏观数据', '0'));
        asOf.value = String(payload.params.asOf);
        status.textContent = '历史模拟　·　' + (payload.params.asOf ? '日线与宏观版本已锁定' : '日线版本已锁定，暂无宏观快照') + '　·　' + payload.runId.slice(0, 12);
        redraw = report(output, payload, ui);
      } catch (error) {
        if (!signal.aborted) status.textContent = error.message;
      } finally { for (const control of form.elements) control.disabled = false; }
    }
    form.onsubmit = run;
    run();
  }
  window.EquityReplay = { render, report };
})();
