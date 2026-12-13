(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const auth = window.MarketAuth;
  const base = '/api/market/decisions';
  const names = { technical: '智能分析', signal: '推送信号', committee: '研究委员会' };
  const labels = { agree: '认可', question: '质疑', correct: '建议修正', exclude: '排除该项试算' };
  const action = value => ({ buy: '买入', sell: '卖出', hold: '观望', long: '做多', short: '做空' })[value] || value;
  const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
  let session, offset = 0, filter = '', busy = false;
  const params = new URLSearchParams(location.search);
  const requested = params.get('id');
  const kind = params.get('kind');
  function add(parent, tag, text, cls) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    parent.append(node);
    return node;
  }
  function raw(parent, title, value) {
    const details = add(parent, 'details');
    add(details, 'summary', title);
    add(details, 'pre', JSON.stringify(value ?? null, null, 2));
  }
  async function api(path, signal, body) {
    const res = await auth.fetch(base + path, { signal, method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    signal.throwIfAborted();
    if (!res.ok) throw new Error(data.error || '读取失败，请检查迁移 023。');
    return data;
  }
  function showTrial(data) {
    const box = el('trial');
    box.replaceChildren();
    if (!data.trial) return;
    const t = data.trial;
    const original = data.steps.find(s => s.key === 'score').facts;
    add(box, 'strong', '试算 · 排除 ' + t.excluded.join('、'));
    add(box, 'div', '原始 ' + original.score + ' 分 · ' + action(original.action) + ' → 试算 ' +
      t.score + ' 分 · ' + action(t.action) + '，覆盖 ' + t.coverage + '%');
    add(box, 'small', '仅使用此记录的原始指标，未改变策略。对同一步提交其他意见可恢复该项。');
  }
  function showStep(data, step, index, signal) {
    const section = add(el('record'), 'details', null, 'step');
    section.id = 'step-' + step.key;
    const log = data.comments.filter(c => c.step === step.key);
    const previous = data.prior.find(c => c.step === step.key);
    const version = log[0]?.revision ?? 0;
    const head = add(section, 'summary', String(index + 1).padStart(2, '0') + '　' + step.title);
    add(head, 'span', version ? 'v' + version + ' · ' + labels[log[0].verdict] : previous ? '有历史反馈' : '＋ 评论');
    add(head, 'small', step.summary);
    if (step.vote) add(section, 'p', '权重 ' + step.vote.weight + ' · 指标值 ' + step.vote.value.toFixed(4));
    if (step.key.startsWith('event-')) {
      add(section, 'p', date(step.facts.day) + ' · 报告生成时的新闻快照');
      if (step.facts.impact) add(section, 'p', '可能涉及 · ' + step.facts.impact.symbols.join('、'));
    }
    if ((step.key === 'news' || step.key.startsWith('event-')) && /^https?:\/\//i.test(step.facts?.url)) {
      const link = add(section, 'a', '打开关联新闻 ↗');
      link.href = step.facts.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    raw(section, '查看原始数据', step.facts);
    if (previous) {
      const prior = add(section, 'div', null, 'commit');
      add(prior, 'strong', '此前同标的反馈 · ' + labels[previous.verdict]);
      add(prior, 'p', previous.note);
      const source = add(prior, 'a', date(previous.createdAt) + ' · 查看当时依据 ↗');
      source.href = '?kind=' + data.kind + '&id=' + previous.decisionId + '#step-' + step.key;
      source.target = '_blank';
      source.rel = 'noopener';
    }
    const form = add(section, 'form');
    const note = add(form, 'textarea');
    note.rows = 3;
    note.maxLength = 1500;
    note.required = true;
    note.placeholder = '哪里有问题？可以补充证据、修正判断或提出验证方法。';
    note.setAttribute('aria-label', step.title + '评论');
    const consent = add(form, 'label');
    const ai = add(consent, 'input');
    ai.type = 'checkbox';
    consent.append(' 请 AI 复核本次评论。将发送标的、步骤标题、摘要和本次评论给已配置模型，可能收费。请勿填写账户或密钥。');
    const row = add(form, 'div', null, 'row');
    const verdict = add(row, 'select');
    verdict.setAttribute('aria-label', '意见类型');
    for (const key of ['question','correct','agree','exclude']) {
      if (key !== 'exclude' || step.vote) verdict.add(new Option(labels[key], key));
    }
    const save = add(row, 'button', '提交评论 · v' + (version + 1), 'primary');
    const msg = add(form, 'p');
    msg.setAttribute('role', 'status');
    form.onsubmit = async event => {
      event.preventDefault();
      if (busy) { msg.textContent = '另一条评论正在提交，请稍后重试。'; return; }
      if (!note.value.trim()) { msg.textContent = '请填写评论。'; return; }
      busy = true;
      save.disabled = note.disabled = ai.disabled = verdict.disabled = true;
      const path = '/' + data.kind + '/' + data.id;
      msg.textContent = ai.checked ? '正在复核并提交…' : '正在提交…';
      let saved = false;
      try {
        await api(path + '/comments', signal, { step: step.key, fingerprint: step.fingerprint, base: version,
          note: note.value, verdict: verdict.value, ai: ai.checked });
        saved = true;
        const updated = await api(path, signal);
        const current = updated.steps.find(s => s.key === step.key);
        const next = showStep(updated, current, index, signal);
        section.replaceWith(next);
        next.open = true;
        next.querySelector('[role=status]').textContent = '已保存 v' + (version + 1) + '，下方可查看本次提交。';
        showTrial(updated);
        if (step.vote) el('trial').scrollIntoView({ block: 'nearest' });
      } catch (e) {
        if (!signal.aborted) msg.textContent = saved ? '提交已保存，请刷新查看。' : e.message;
      } finally {
        if (!signal.aborted) busy = false;
        if (!saved) save.disabled = note.disabled = ai.disabled = verdict.disabled = false;
      }
    };
    for (const c of log) {
      const item = add(section, 'div', null, 'commit');
      add(item, 'strong', 'v' + c.revision + ' · ' + labels[c.verdict] + '　');
      add(item, 'small', date(c.createdAt));
      add(item, 'p', c.note);
      if (c.review) add(item, 'p', c.review.failed ? 'AI 复核未完成，评论已保留。' :
        'AI 复核 · ' + c.review.model + '\n' + c.review.text);
      raw(item, '提交时的证据与版本编号', { id: c.id, snapshot: c.snapshot });
    }
    return section;
  }
  function render(data, signal) {
    const root = el('record');
    root.replaceChildren();
    const box = add(root, 'section', null, 'summary');
    add(box, 'small', names[data.kind] + ' · ' + date(data.createdAt));
    add(box, 'h2', data.symbol + ' · ' + data.market.toUpperCase() + '　' + action(data.action));
    add(box, 'p', '展开步骤查看依据或提交评论。各步骤独立编号，提交后保留历史版本。');
    add(box, 'div').id = 'trial';
    showTrial(data);
    data.steps.forEach((s, i) => showStep(data, s, i, signal));
    const target = el(location.hash.slice(1));
    if (target?.classList.contains('step')) { target.open = true; target.scrollIntoView(); }
  }
  async function list(signal, initial) {
    el('prev').disabled = el('next').disabled = el('search').querySelector('button').disabled = true;
    el('status').textContent = '正在读取历史记录…';
    try {
      const data = await api('?' + new URLSearchParams({ symbol: filter, offset }), signal);
      el('list').replaceChildren();
      const current = initial && requested ? { kind, id: requested } : data.rows[0];
      for (const r of data.rows) {
        const a = add(el('list'), 'a', r.symbol + ' · ' + action(r.action));
        a.href = '/dashboard/decisions.html?' + new URLSearchParams({ kind: r.kind, id: r.id });
        if (r.id === current?.id && r.kind === current?.kind) a.setAttribute('aria-current', 'true');
        add(a, 'small', names[r.kind] + ' ' + (r.timeframe || '') + ' · ' + date(r.createdAt));
      }
      el('prev').disabled = offset === 0;
      el('next').disabled = !data.more;
      el('record').replaceChildren();
      if (!current) { el('status').textContent = '暂无匹配记录。可以先在交易工作台点击智能分析。'; return; }
      if (!Object.hasOwn(names, current.kind) || !/^[a-f0-9-]{36}$/i.test(current.id)) throw new Error('无效的记录链接。');
      const detail = await api('/' + current.kind + '/' + current.id, signal);
      render(detail, signal);
      window.history.replaceState(null, '', '?' + new URLSearchParams({ kind: detail.kind, id: detail.id }) + (initial ? location.hash : ''));
      el('status').textContent = '';
    } catch (e) {
      if (!signal.aborted) el('status').textContent = e.message;
    } finally {
      if (!signal.aborted) el('search').querySelector('button').disabled = false;
    }
  }
  function reset() {
    session?.abort();
    session = new AbortController();
    busy = false;
    offset = 0;
    filter = el('symbol').value = '';
    el('record').replaceChildren();
    el('list').replaceChildren();
    el('prev').disabled = el('next').disabled = true;
    el('search').querySelector('button').disabled = !auth.getToken();
    if (auth.getToken()) list(session.signal, true);
    else el('status').textContent = '请先在交易工作台登录。';
  }
  window.addEventListener('beforeunload', event => {
    if (busy || [...document.querySelectorAll('textarea')].some(t => t.value.trim())) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  function page(next) {
    if (busy || !auth.getToken()) return;
    if ([...document.querySelectorAll('textarea')].some(t => t.value.trim()) && !confirm('仍有未提交的评论，确定离开吗？')) return;
    offset = next;
    list(session.signal, false);
  }
  el('search').onsubmit = event => { event.preventDefault(); filter = el('symbol').value.trim(); page(0); };
  el('prev').onclick = () => page(offset - 30);
  el('next').onclick = () => page(offset + 30);
  auth.subscribe(reset);
  reset();
})();
