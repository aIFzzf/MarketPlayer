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
  function render() {
    const root = el('report');
    root.replaceChildren();
    const row = selected();
    if (!row) return;
    const { report: r, outcome: o } = row;
    const summary = add(root, 'section', '', r.verdict === '可继续研究' ? 'summary' : 'summary warn');
    add(summary, 'h2', r.code + ' · ' + r.verdict);
    add(summary, 'p', '日线截至 ' + r.day + '　·　双均线 20 / 60　·　单边费率 3 bp，滑点 5 bp');
    for (const [title, items] of [['否决原因', r.blockers], ['证据缺口', r.gaps], ['分歧', r.disagreements]]) {
      if (items.length) add(summary, 'p', title + ' · ' + items.join('。'));
    }
    const grid = add(root, 'div', '', 'grid');
    for (const e of r.evidence) {
      const card = add(grid, 'div', '', 'card');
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
    if (r.aiRequested) {
      const ai = add(root, 'section');
      add(ai, 'h2', 'AI 辩论');
      add(ai, 'p', r.reviews.length ? '模型观点仅供核查，不能修改风控结论。' : '模型不可用或引用格式无效，已保留规则报告。');
      for (const review of r.reviews) {
        add(ai, 'h3', review.role + ' · ' + review.refs.join(' / '));
        add(ai, 'p', review.text);
        add(ai, 'small', review.model);
      }
    }
    const follow = add(root, 'section');
    add(follow, 'h2', '五日复盘');
    add(follow, 'p', '按交易所当地日期，从生成报告后首个有效交易日的复权开盘价算至第五日复权收盘价。平盘或无方向不计命中。');
    if (o) {
      const hit = x => x === null ? '不计' : x ? '命中' : '未命中';
      add(follow, 'h3', o.from + ' → ' + o.to + '　' + o.change.toFixed(2) + '%');
      add(follow, 'p', '均线方向 ' + hit(o.trendHit) + '　·　动量方向 ' + hit(o.momentumHit));
    } else if (!offline) {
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
    history.disabled = el('save').disabled = !!request || !rows.length;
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
  el('save').onclick = () => {
    const row = selected();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(row, null, 2)], { type: 'application/json' }));
    a.download = row.report.code + '-' + row.id + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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
