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
  const direction = n => n > 0 ? '向上' : n < 0 ? '向下' : n === 0 ? '中性' : '无预测';
  const percent = n => n == null ? '—' : n.toFixed(2) + '%';
  const ratio = (hits, count) => count ? percent(100 * hits / count) : '样本不足';

  function bars(parent, label, value, detail, fraction) {
    const line = add(parent, 'div', '', 'score');
    add(line, 'strong', label);
    const track = add(line, 'div', '', 'track');
    add(track, 'div').style.width = 100 * (fraction ?? 0) + '%';
    add(line, 'b', value);
    add(line, 'small', detail);
  }

  function snapshot(box, f) {
    if (!f) {
      add(box, 'p', '旧报告没有预先固定的权重，不计入模拟收益。');
      return;
    }
    add(box, 'h3', '生成时的权重 · ' + f.scope);
    for (const s of f.weights) {
      bars(box, s.role + ' · ' + direction(s.direction), percent(100 * s.weight),
        '历史命中 ' + s.hits + ' / ' + s.count + (s.count < 10 ? ' · 初始评分' : ''), s.weight);
    }
    add(box, 'p', '加权方向 ' + direction(f.direction) + '　·　模拟' + (f.long ? '持有五日' : '空仓'));
    add(box, 'small', '仅当结论为可继续研究且加权方向向上时模拟持有。权重固定后不追溯修改。');
  }

  const queue = window.ReviewQueue;
  const deferred = new Set();
  const attempted = new Set();
  let candidates = [], retry = [], groupLabel = '全部';

  function trace(parent, item) {
    const text = item.day + ' · ' + item.code;
    if (offline) return add(parent, 'strong', text);
    const a = add(parent, 'a', text + ' ↗');
    a.href = '/dashboard/decisions.html?kind=committee&id=' + encodeURIComponent(item.id) + '#step-follow';
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  }

  function prepareQueue(ledger) {
    const pending = ledger.filter(item => !item.to).sort((a, b) => a.day.localeCompare(b.day));
    const now = Date.now();
    candidates = pending.filter(item => !deferred.has(item.id) && queue.eligible(item, now));
    const due = new Set(candidates.map(item => item.id));
    retry = retry.filter(item => due.has(item.id));
    el('queue').hidden = false;
    el('queue-count').textContent = '全部市场　·　预计可复盘 ' + candidates.length +
      '　·　等待日线 ' + (pending.length - candidates.length) + '　·　已完成 ' + (ledger.length - pending.length);
    el('batch').textContent = '批量复盘（' + candidates.length + '）';
    el('queue-details').hidden = !pending.length;
    const list = el('pending');
    list.replaceChildren();
    for (const item of pending) {
      const row = add(list, 'div', '', 'check');
      trace(row, item);
      add(row, 'span', '加权方向 · ' + direction(item.direction));
      add(row, 'small', due.has(item.id) ? '预计可复盘' : '等待日线');
    }
  }

  function updateRow(data) {
    rows = rows.map(row => row.id === data.id ? data : row);
    const option = Array.from(history.options).find(item => item.value === data.id);
    if (option && !option.textContent.endsWith('已复盘')) option.textContent += ' · 已复盘';
  }

  async function refreshMetrics(current) {
    el('performance').hidden = false;
    el('metrics').textContent = '正在读取绩效…';
    try {
      const response = await auth.fetch(endpoint + '/performance', { signal: current.signal });
      if (!response.ok) throw new Error();
      const groups = await response.json();
      if (request !== current) return;
      prepareQueue(groups[0].ledger);
      dashboard(groups);
    } catch {
      if (request !== current) return;
      candidates = [];
      retry = [];
      disableAuto();
      el('queue').hidden = true;
      el('metrics').textContent = '绩效读取失败，请刷新页面重试。';
      el('performance').open = true;
    }
  }

  async function batch(items, automatic = false) {
    if (request || !items.length || !auth.getToken()) return;
    const current = request = new AbortController();
    let stop = false;
    const cancel = el('stop-batch');
    cancel.hidden = cancel.disabled = false;
    cancel.onclick = () => {
      stop = true;
      cancel.disabled = true;
      disableAuto();
    };
    controls();
    el('status').textContent = '';
    const result = el('batch-result');
    result.replaceChildren();
    const title = add(result, 'strong', '正在更新日线…');
    const bar = add(result, 'progress');
    bar.max = items.length;
    bar.value = 0;
    const log = add(result, 'div');
    log.id = 'batch-log';
    function progress(results) {
      if (request !== current) return;
      const { item, status, reason } = results.at(-1);
      bar.value = results.length;
      title.textContent = '已处理 ' + results.length + ' / ' + items.length + ' · ' + item.code;
      if (status !== 'done') {
        const line = add(log, 'div', '', 'check');
        trace(line, item);
        add(line, 'span', reason);
        add(line, 'small', status === 'waiting' ? '暂不可结算' : '失败', 'amber');
      }
    }
    try {
      const results = await queue.run(items, async item => {
        const response = await auth.fetch(endpoint + '/' + encodeURIComponent(item.id) + '/review',
          { method: 'POST', signal: current.signal });
        const data = await response.json();
        current.signal.throwIfAborted();
        if (response.ok) {
          if (data.id !== item.id || !data.outcome) throw new Error('无效复盘结果');
          updateRow(data);
        }
        return { ok: response.ok, status: response.status, error: data.error };
      }, progress, () => stop || current.signal.aborted || (automatic && (!auto.checked || document.hidden)));
      if (request !== current) return;
      for (const r of results) {
        if (r.status === 'waiting') deferred.add(r.item.id);
        if (automatic) attempted.add(r.item.id);
      }
      retry = results.filter(r => r.status === 'failed').map(r => r.item);
      const done = results.filter(r => r.status === 'done').length;
      title.textContent = '成功 ' + done + ' · 暂不可结算 ' + (results.length - done - retry.length) +
        ' · 失败 ' + retry.length + ' · 未处理 ' + (items.length - results.length);
      cancel.hidden = true;
      render();
      await refreshMetrics(current);
    } catch (err) {
      if (request === current) title.textContent = '复盘中断，请刷新核对已保存结果。';
    } finally {
      if (request === current) { request = null; controls(); }
    }
  }

  function dashboard(groups) {
    const box = el('metrics');
    box.replaceChildren();
    const head = add(box, 'div', '', 'row heading');
    add(head, 'h3', '按市场和美债利差分组');
    const select = add(head, 'select');
    select.setAttribute('aria-label', '绩效分组');
    groups.forEach((group, i) => select.add(new Option(group.label, i)));
    select.selectedIndex = Math.max(0, groups.findIndex(g => g.label === groupLabel));
    const body = add(box, 'div');
    function draw() {
      body.replaceChildren();
      const g = groups[select.value], f = g.forward;
      groupLabel = g.label;
      const cards = add(body, 'div', '', 'grid metrics');
      function stat(title, number, note) {
        const item = add(cards, 'div');
        add(item, 'small', title);
        add(item, 'h2', number);
        add(item, 'small', note);
      }
      stat('已复盘 / 去重报告', g.completed + ' / ' + g.ledger.length, '待复盘 ' + (g.ledger.length - g.completed));
      stat('加权方向命中率', ratio(f.hits, f.scored), '命中 ' + f.hits + ' / ' + f.scored);
      stat('单次模拟平均净收益', percent(f.mean), '持有 ' + f.longs + ' · 空仓 ' + (f.count - f.longs));
      const trend = add(body, 'div', '', 'trend');
      add(trend, 'h3', '加权方向命中率 · 按复盘结束月');
      const months = queue.monthly(g.ledger);
      for (const m of months.slice(-12)) {
        bars(trend, m.month, ratio(m.hits, m.count), '命中 ' + m.hits + ' / ' + m.count, m.hits / m.count);
      }
      add(trend, 'small', months.length ? '最近 12 个有方向评分的月份，未满月的样本仍会更新。' : '暂无可评分的加权方向记录。');
      add(body, 'h3', '五日方向命中率');
      for (const s of g.stats) {
        bars(body, s.role, ratio(s.hits, s.count), s.hits + ' / ' + s.count +
          (s.count < 10 ? ' · 小样本' : ''), s.rate);
      }
      add(body, 'p', '中性、无预测、平盘和待复盘均不计命中率。宏观、新闻与风控没有独立方向预测。');
      const info = add(body, 'details');
      add(info, 'summary', '统计口径、权重与模拟成本');
      add(info, 'p', '最近 500 份报告按市场、代码和交易所当地日期保留首份，全部分组合计排除 ' + groups[0].duplicates +
        ' 份重复报告。仅完成复盘的样本有结果，观察期可能重叠或存在选择偏差。');
      add(info, 'p', '生成时优先用同市场同利差环境的已复盘样本，不足 10 份时用同市场。每个角色少于 10 次有效预测时评分为 0.5，否则为（命中数 + 5）/（有效数 + 10）。只对本次有方向的角色归一化。');
      add(info, 'p', '五日模拟按独立等额样本取平均，空仓记 0，持有时买卖各扣 3 bp 费用和 5 bp 滑点。未计入旧报告、未复盘记录或账户实际盈亏。');
      const log = add(body, 'details');
      add(log, 'summary', '查看逐笔记录与待复盘报告 · ' + g.ledger.length);
      const ledger = add(log, 'div', '', 'ledger');
      const filters = add(ledger, 'div', '', 'row');
      const filter = add(filters, 'select');
      filter.setAttribute('aria-label', '按复盘结果筛选');
      for (const label of ['全部记录', '未命中', '命中', '待复盘', '不计分']) filter.add(new Option(label));
      const total = add(filters, 'small');
      const lines = add(ledger, 'div');
      function drawRows() {
        lines.replaceChildren();
        for (const item of g.ledger) {
          const hit = queue.hit(item);
          const label = !item.to ? '待复盘' : hit === null ? '不计分' : hit ? '命中' : '未命中';
          if (filter.selectedIndex && filter.value !== label) continue;
          const line = add(lines, 'div', '', 'check');
          trace(line, item);
          add(line, 'span', item.long == null ? '旧报告' : direction(item.direction) + (item.long ? ' · 持有' : ' · 空仓'));
          add(line, 'small', item.to ? item.from + ' → ' + item.to + '　标的 ' + percent(item.change) : '待复盘');
          if (!item.to && !offline) {
            const btn = add(line, 'button', '更新并复盘');
            btn.disabled = !!request;
            btn.onclick = () => load('/' + item.id + '/review', {});
          } else add(line, 'b', label + ' · 模拟 ' + percent(item.net), hit === false ? 'amber' : '');
        }
        total.textContent = lines.childElementCount + ' 条';
      }
      filter.onchange = drawRows;
      drawRows();
    }
    select.onchange = draw;
    draw();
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
    if (!offline) {
      const feedback = add(summary, 'a', '　逐步评论与修订 ↗');
      feedback.href = '/dashboard/decisions.html?kind=committee&id=' + encodeURIComponent(row.id);
      feedback.target = '_blank';
      feedback.rel = 'noopener';
      feedback.className = 'online-only';
    }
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
        if (event.impact) {
          const detail = add(card, 'details', '', 'event-impact');
          add(detail, 'summary', '事件解读 · ' + event.impact.directionLabel);
          add(detail, 'p', event.impact.analysis);
          add(detail, 'small', '可能涉及 · ' + event.impact.symbols.join('、'));
          add(detail, 'p', '事件层面的规则分析，不计入五日方向投票。');
        }
        if (!offline && event.id) {
          const comment = add(card, 'a', '评论此事件 ↗', 'online-only');
          comment.href = '/dashboard/decisions.html?kind=committee&id=' + encodeURIComponent(row.id) +
            '#step-event-' + encodeURIComponent(event.id);
          comment.target = '_blank';
          comment.rel = 'noopener';
        }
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
        const title = add(ai, 'h3', review.role + ' · ' + direction(review.direction) + '　');
        for (const ref of review.refs) link(title, '[' + ref + '] ', 'e-' + ref);
        add(ai, 'p', review.text);
        add(ai, 'small', review.model);
      }
    }
    const follow = section(root, 'follow', '06　五日复盘');
    snapshot(follow, r.forward);
    add(follow, 'strong', '原始信号　均线 ' + direction(r.trend) + '　·　动量 ' + direction(r.momentum));
    add(follow, 'p', '按交易所当地日期，从生成报告后首个有效交易日的复权开盘价算至第五日复权收盘价。平盘或无方向不计命中。');
    if (o) {
      const hit = x => x === null ? '不计' : x ? '命中' : '未命中';
      add(follow, 'h3', o.from + ' → ' + o.to + '　' + o.change.toFixed(2) + '%');
      if (o.paper) add(follow, 'p', '加权方向 ' + hit(o.paper.hit) + '　·　模拟净收益 ' + percent(o.paper.net));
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
    el('batch').disabled = !!request || !candidates.length;
    el('retry-batch').hidden = !!request || !retry.length;
    el('retry-batch').textContent = '重试失败项（' + retry.length + '）';
    el('inputs').disabled = !!request || !auth?.getToken();
    history.disabled = el('html').disabled = el('save').disabled = !!request || !rows.length;
    el('metrics').querySelectorAll('button').forEach(button => { button.disabled = !!request; });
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
        updateRow(data);
        if (history.value === data.id) render();
      }
      await refreshMetrics(current);
      if (request !== current) return;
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
    if (offline) add(main, 'p', el('status').textContent);
    const report = el('report').cloneNode(true);
    report.querySelectorAll('#review,.online-only').forEach(node => node.remove());
    main.append(report);
    download(row, '<!doctype html>' + doc.documentElement.outerHTML, 'html', 'text/html;charset=utf-8');
  };
  if (offline) {
    el('research').hidden = true;
    el('status').textContent = '离线快照 · 未接新闻库，未启用 AI，复盘需在线生成报告。';
    if (window.committeePerformance) {
      el('performance').hidden = false;
      el('performance').open = true;
      dashboard(window.committeePerformance);
    }
    populate(offline);
    controls();
    return;
  }
  const auto = el('auto-review');
  let nextCheck = 0, timer;
  function disableAuto() {
    auto.checked = false;
    clearInterval(timer);
    nextCheck = 0;
  }
  async function tick() {
    if (!auto.checked || document.hidden || request || !auth.getToken() || Date.now() < nextCheck) return;
    nextCheck = Date.now() + 3600000;
    const current = request = new AbortController();
    controls();
    deferred.clear();
    await refreshMetrics(current);
    if (request !== current) return;
    request = null;
    controls();
    if (!auto.checked || document.hidden) return;
    const untried = candidates.filter(item => !attempted.has(item.id));
    if (!untried.length) attempted.clear();
    await batch((untried.length ? untried : candidates).slice(0, 10), true);
  }
  auto.onchange = () => {
    if (!auto.checked) return disableAuto();
    timer = setInterval(tick, 60000);
    void tick();
  };
  document.addEventListener('visibilitychange', tick);
  el('batch').onclick = () => batch(candidates);
  el('retry-batch').onclick = () => batch(retry);
  el('market').onchange = () => { el('symbol').value = { us: 'AAPL', hk: '700', a: '600519' }[el('market').value]; };
  el('research').onsubmit = event => {
    event.preventDefault();
    load('', { symbol: el('symbol').value.trim(), market: el('market').value,
      ai: el('ai').checked, refresh: el('refresh').checked });
  };
  function reset() {
    disableAuto();
    request?.abort();
    request = null;
    candidates = [];
    retry = [];
    groupLabel = '全部';
    attempted.clear();
    deferred.clear();
    el('queue').hidden = el('stop-batch').hidden = true;
    el('stop-batch').onclick = null;
    el('queue-details').open = false;
    el('pending').replaceChildren();
    el('batch-result').replaceChildren();
    el('queue-count').textContent = '';
    el('performance').hidden = true;
    el('performance').open = false;
    el('metrics').replaceChildren();
    populate([]);
    el('research').reset();
    controls();
    if (auth.getToken()) load('');
    else el('status').textContent = '请先在交易工作台登录。';
  }
  auth.subscribe(reset);
  reset();
})();
