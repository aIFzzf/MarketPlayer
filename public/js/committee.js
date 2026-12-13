(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const endpoint = '/api/market/research/committee';
  const auth = window.MarketAuth;
  const history = el('history');
  const offline = window.committeeSnapshots;
  let rows = [], request;
  const selected = () => rows.find(row => row.id === history.value);
  function add(parent, tag, text, cls) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    parent.append(node);
    return node;
  }
  function link(parent, text, id, cls) {
    const a = add(parent, 'a', text, cls);
    a.href = '#' + id;
    return a;
  }
  function section(root, id, title) {
    const box = add(root, 'section');
    box.id = id;
    const head = add(box, 'div', '', 'row heading');
    add(head, 'h2', title);
    link(head, '返回流程 ↑', 'flow');
    return box;
  }
  function flow(root, r, outcome) {
    const t = r.trace;
    const count = t?.stages.flatMap(s => s.checks).filter(c => c.triggered).length;
    const steps = [
      ['sources', '数据来源', r.day, ''],
      ['evidence', '证据整理', r.evidence.length + ' 组证据', ''],
      ['rules', '规则检查', t ? count + ' 项触发' : '历史摘要', count ? 'amber' : ''],
      ['decision', '研究结论', r.verdict, r.blockers.length ? 'red' : r.gaps.length || r.disagreements.length ? 'amber' : 'green'],
      ['debate', 'AI 辩论', !r.aiRequested ? '未开启' : r.reviews.length ? '已归纳' : '未完成', r.reviews.length ? '' : 'muted'],
      ['follow', '五日复盘', outcome ? '已复盘' : '未复盘', outcome ? 'green' : 'muted'],
    ];
    const path = add(root, 'nav', '', 'path');
    path.id = 'flow';
    path.setAttribute('aria-label', '决策流程');
    steps.forEach(([id, name, label, tone], i) => {
      const a = link(path, '', id, tone);
      add(a, 'small', '0' + (i + 1) + '　' + name);
      add(a, 'strong', label);
    });
  }
  function sources(root, r) {
    const t = r.trace;
    const box = section(root, 'sources', '01　数据来源');
    const list = add(box, 'div', '', 'grid sources');
    function source(title, text) {
      const item = add(list, 'div');
      add(item, 'strong', title);
      add(item, 'p', text);
    }
    source('个股日线 · Yahoo Finance', '截至 ' + r.day + (t ? '，信号取自 ' + t.signalDay : '') +
      '。按复权价格回测，排除当天日线。');
    source('宏观归档 · 10Y − 2Y', (t ? t.macroDay ? '观测日 ' + t.macroDay + '。' : '缺少共同观测。' : '') +
      '只取信号日前 7 天内的共同观测。');
    source('新闻库 · 近 7 日', !t ? '历史报告未记录筛选数量。' : t.newsCount === null ? '未连接新闻库，无法筛选。' :
      '同市场同代码取样 ' + t.newsCount + ' 条 → 过滤去重 ' + t.uniqueCount + ' 条 → 展示 ' + r.events.length + ' 条。');
    const meta = add(box, 'details');
    add(meta, 'summary', '查看归档版本与计算时间');
    for (const [key, val] of [['判定时间', t?.assessedAt], ['日线版本', r.params.version],
      ['宏观快照', r.params.asOf ? new Date(r.params.asOf).toISOString() : null],
      ['引擎', r.engine], ['回测编号', r.runId], ['规则版本', r.policy]]) {
      add(meta, 'p', key + '　' + (val || '未记录'));
    }
  }
  function rules(root, r) {
    const box = section(root, 'rules', '03　规则检查');
    add(box, 'p', '从上到下按优先级判定。首个触发的组决定结论，其他命中项保留供核查。全部未触发时，可继续研究。');
    if (!r.trace) {
      add(box, 'p', '旧版报告仅保存了触发原因，无法还原每项检查的原始数值。');
      for (const [name, reasons] of [['风控', r.blockers], ['证据缺口', r.gaps], ['分歧', r.disagreements]]) {
        add(box, 'p', name + ' · ' + (reasons.join('。') || '未触发'));
      }
      return;
    }
    for (const [i, stage] of r.trace.stages.entries()) {
      const chosen = stage.verdict === r.verdict;
      const group = add(box, 'div', '', 'group' + (chosen ? ' chosen' : ''));
      add(group, 'h3', (i + 1) + '　' + stage.name + ' → ' + stage.verdict);
      if (chosen) add(group, 'strong', '决定本次结论');
      for (const c of stage.checks) {
        const line = add(group, 'div', '', 'check');
        link(line, c.ref + ' · ' + c.name + ' ↗', 'e-' + c.ref);
        add(line, 'span', c.observed);
        add(line, 'small', '触发条件　' + c.condition);
        add(line, 'b', c.triggered ? '已触发' : '未触发', c.triggered ? 'amber' : 'green');
      }
    }
  }
  function render() {
    const root = el('report');
    root.replaceChildren();
    const row = selected();
    el('guide').hidden = !!row;
    if (!row) return;
    const { report: r, outcome: o } = row;
    flow(root, r, o);
    const summary = add(root, 'section', '', r.verdict === '可继续研究' ? 'summary' : 'summary warn');
    add(summary, 'small', '报告摘要　·　' + new Date(row.createdAt).toLocaleString('zh-CN'));
    add(summary, 'h2', r.code + ' · ' + r.verdict);
    add(summary, 'p', '日线截至 ' + r.day + '　·　双均线 20 / 60　·　单边费率 3 bp，滑点 5 bp');
    for (const [title, items] of [['否决原因', r.blockers], ['证据缺口', r.gaps], ['分歧', r.disagreements]]) {
      if (items.length) add(summary, 'p', title + ' · ' + items.join('。'));
    }
    link(summary, '查看判定依据 ↓', 'rules');
    sources(root, r);
    const heading = add(root, 'div', '', 'row heading');
    heading.id = 'evidence';
    add(heading, 'h2', '02　证据整理');
    link(heading, '返回流程 ↑', 'flow');
    const grid = add(root, 'div', '', 'grid');
    for (const e of r.evidence) {
      const card = add(grid, 'div', '', 'card');
      card.id = 'e-' + e.id;
      add(card, 'small', e.id + '　/　' + e.role);
      add(card, 'h3', e.label);
      add(card, 'p', e.detail);
      if (e.id === 'N') for (const event of r.events) {
        const line = add(card, 'p');
        add(line, 'small', event.day.slice(0, 10) + ' UTC · ' + event.source + ' ');
        if (/^https?:\/\//i.test(event.url)) {
          const link = add(line, 'a', event.title);
          link.href = event.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        } else add(line, 'span', event.title);
      }
    }
    rules(root, r);
    const decision = section(root, 'decision', '04　研究结论 · ' + r.verdict);
    const reasons = [r.blockers, r.gaps, r.disagreements].find(items => items.length);
    add(decision, 'p', reasons ? '决定因素　' + reasons.join('。') : '风控、证据缺口和分歧均未触发。');
    add(decision, 'small', '本结论仅用于研究，不能授权交易。');
    const ai = section(root, 'debate', '05　AI 辩论');
    add(ai, 'p', '正方与反方各自读取证据 → 主席对照双方发言 → 归纳待核实事项。此环节不参与规则判定。');
    if (!r.aiRequested) add(ai, 'strong', '本次未开启 AI 辩论。');
    else {
      add(ai, 'p', r.reviews.length ? '模型观点仅供核查，不能修改风控结论。' : '模型不可用或引用格式无效，已保留规则报告。');
      for (const review of r.reviews) {
        const title = add(ai, 'h3', review.role + '　');
        for (const ref of review.refs) link(title, '[' + ref + '] ', 'e-' + ref);
        add(ai, 'p', review.text);
        add(ai, 'small', review.model);
      }
    }
    const follow = section(root, 'follow', '06　五日复盘');
    const direction = n => n > 0 ? '向上' : n < 0 ? '向下' : '中性';
    add(follow, 'strong', '原始信号　均线 ' + direction(r.trend) + '　·　动量 ' + direction(r.momentum));
    add(follow, 'p', '按交易所当地日期，从生成报告后首个有效交易日的复权开盘价算至第五日复权收盘价。平盘或无方向不计命中。');
    if (o) {
      const hit = x => x === null ? '不计' : x ? '命中' : '未命中';
      add(follow, 'h3', o.from + ' → ' + o.to + '　' + o.change.toFixed(2) + '%');
      add(follow, 'p', '均线方向 ' + hit(o.trendHit) + '　·　动量方向 ' + hit(o.momentumHit));
    } else if (offline) add(follow, 'p', '快照未包含复盘结果。');
    else {
      const button = add(follow, 'button', '更新日线并复盘');
      button.id = 'review';
      button.onclick = () => load('/' + row.id + '/review', {});
    }
    add(root, 'small', r.policy + '　·　回测编号 ' + r.runId);
  }
  function populate(data) {
    rows = data;
    history.replaceChildren(...rows.map(row =>
      new Option(row.report.code + ' · ' + new Date(row.createdAt).toLocaleString('zh-CN') +
        (row.outcome ? ' · 已复盘' : ''), row.id)));
    render();
  }
  function controls() {
    el('inputs').disabled = !!request || !auth?.getToken();
    history.disabled = el('html').disabled = el('save').disabled = !!request || !rows.length;
    if (el('review')) el('review').disabled = !!request;
  }
  async function load(path, body) {
    if (request) return;
    const current = request = new AbortController();
    controls();
    el('status').textContent = body ? '正在计算，请稍候…' : '正在读取近期报告…';
    try {
      const response = await auth.fetch(endpoint + path, {
        signal: current.signal, method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (request !== current) return;
      if (!response.ok) throw new Error(data.error || '研究请求失败');
      if (!body) populate(data);
      else if (!path) populate([data, ...rows].slice(0, 30));
      else {
        rows = rows.map(row => row.id === data.id ? data : row);
        history.selectedOptions[0].textContent += ' · 已复盘';
        render();
      }
      el('status').textContent = rows.length ? '' : '还没有报告。选择市场并输入代码，生成第一份报告。';
    } catch (err) {
      if (request === current) el('status').textContent = err.message;
    } finally {
      if (request === current) { request = null; controls(); }
    }
  }
  history.onchange = render;
  function download(row, contents, extension, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([contents], { type }));
    a.download = row.report.code + '-' + row.id + '.' + extension;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  el('save').onclick = () => download(selected(), JSON.stringify(selected(), null, 2), 'json', 'application/json');
  el('html').onclick = () => {
    // Copy only the rendered report. Leave account state, other reports and executable scripts behind.
    const row = selected();
    const doc = document.implementation.createHTMLDocument(row.report.code + ' · 研究委员会');
    doc.documentElement.lang = 'zh-CN';
    doc.head.prepend(document.querySelector('meta[charset]').cloneNode());
    doc.head.append(document.querySelector('meta[name=viewport]').cloneNode());
    const sheet = document.querySelector('link[rel=stylesheet],style').sheet;
    add(doc.head, 'style', Array.from(sheet.cssRules, rule => rule.cssText).join('\n'));
    const main = add(doc.body, 'main');
    add(main, 'h1', 'MarketPlayer · 研究委员会');
    const report = el('report').cloneNode(true);
    report.querySelector('#review')?.remove();
    main.append(report);
    download(row, '<!doctype html>' + doc.documentElement.outerHTML, 'html', 'text/html;charset=utf-8');
  };
  if (offline) {
    el('research').hidden = true;
    el('status').textContent = '离线快照 · 未接新闻库，未启用 AI，复盘需在线生成报告。';
    populate(offline);
    controls();
    return;
  }
  el('market').onchange = () => { el('symbol').value = { us: 'AAPL', hk: '700', a: '600519' }[el('market').value]; };
  el('research').onsubmit = event => {
    event.preventDefault();
    load('', { symbol: el('symbol').value.trim(), market: el('market').value,
      ai: el('ai').checked, refresh: el('refresh').checked });
  };
  function reset() {
    request?.abort();
    request = null;
    populate([]);
    el('research').reset();
    controls();
    if (auth.getToken()) load('');
    else el('status').textContent = '请先在交易工作台登录。';
  }
  auth.subscribe(reset);
  reset();
})();
