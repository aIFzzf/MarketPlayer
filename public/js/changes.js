(function () {
  'use strict';

  const statusEl = document.getElementById('status');
  const dateInput = document.getElementById('digest-date');
  const refreshBtn = document.getElementById('refresh-btn');
  const kpiStrip = document.getElementById('kpi-strip');
  const decisionList = document.getElementById('decision-list');
  const decisionCount = document.getElementById('decision-count');
  const changeList = document.getElementById('change-list');
  const cardCount = document.getElementById('card-count');
  const uncardedSection = document.getElementById('uncarded-section');
  const uncardedList = document.getElementById('uncarded-list');
  const automationSummary = document.getElementById('automation-summary');
  const automationTbody = document.getElementById('automation-tbody');

  function todayStr() {
    return new Date().toISOString().slice(0, 10);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  async function apiFetch(url, options) {
    const fn = window.MarketAuth ? window.MarketAuth.fetch : fetch;
    return fn(url, options);
  }

  function renderKpis(data) {
    kpiStrip.innerHTML = '';
    const h = data.health;
    const d = data.defaults;
    const hardOversized = h.oversizedFiles.filter(f => f.level === 'block').length;
    const cards = [
      {
        label: '本地分支数 / 上限',
        value: `${h.localBranches} / ${d.maxLocalBranches}`,
        sub: `远端分支 ${h.remoteBranches}`,
        cls: h.guardrails.localBranchesOk ? 'ok' : 'warn',
      },
      {
        label: '活跃 Worktree / 上限',
        value: `${h.worktrees} / ${d.maxWorktrees}`,
        sub: `脏文件 ${h.dirtyFiles} · 未跟踪 ${h.untrackedFiles}`,
        cls: h.guardrails.worktreesOk ? 'ok' : 'warn',
      },
      {
        label: '热区熔断 / 超大文件',
        value: `${h.hotspots7d.length} / ${hardOversized}`,
        sub: `预警(>800行) ${h.oversizedFiles.filter(f => f.level === 'warn').length} 个`,
        cls: h.hotspots7d.length > 0 || hardOversized > 0 ? 'danger' : 'ok',
      },
      {
        label: '自动化总表健康度',
        value: `${h.automations.active} / ${h.automations.total}`,
        sub: `异常 ${h.automations.broken} · 待下线 ${h.automations.needsRetire} · 暂停 ${h.automations.paused}`,
        cls: h.guardrails.automationsHealthy ? 'ok' : 'danger',
      },
    ];

    for (const item of cards) {
      const box = el('div', `kpi-card ${item.cls}`);
      box.appendChild(el('div', 'kpi-label', item.label));
      box.appendChild(el('div', 'kpi-value', item.value));
      box.appendChild(el('div', 'kpi-sub', item.sub));
      kpiStrip.appendChild(box);
    }
  }

  async function submitDecision(date, id, status) {
    const note = window.prompt(`确认将 ${id} 标记为 ${status}？可填写简短批注（可留空）：`, '') ?? '';
    const res = await apiFetch(`/api/governance/cards/${encodeURIComponent(date)}/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, note }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      window.alert(err.error || '提交审批失败');
      return;
    }
    await loadOverview();
  }

  function renderDecisions(items) {
    decisionList.innerHTML = '';
    decisionCount.textContent = String(items.length);
    if (items.length === 0) {
      decisionList.appendChild(el('p', 'muted', '✅ 今日无待拍板的红黄灯事项。'));
      return;
    }
    for (const item of items) {
      const card = el('div', `item-card sev-${item.severity === 'red' ? 'red' : 'yellow'}`);
      card.appendChild(el('div', 'item-title', item.title));
      card.appendChild(el('div', 'item-meta', item.detail));
      card.appendChild(el('div', 'item-meta', `建议：${item.actionHint}`));
      if (item.kind === 'card' && item.refId && item.refId.includes('/')) {
        const [cardDate, cardId] = item.refId.split('/');
        const actions = el('div', 'action-row');
        const approveBtn = el('button', 'btn btn-approve', '✅ 批准');
        approveBtn.addEventListener('click', () => void submitDecision(cardDate, cardId, 'approved'));
        const rejectBtn = el('button', 'btn btn-reject', '⛔ 驳回');
        rejectBtn.addEventListener('click', () => void submitDecision(cardDate, cardId, 'rejected'));
        actions.append(approveBtn, rejectBtn);
        card.appendChild(actions);
      }
      decisionList.appendChild(card);
    }
  }

  function renderChangeCards(cards, uncarded) {
    changeList.innerHTML = '';
    cardCount.textContent = String(cards.length);
    if (cards.length === 0) {
      changeList.appendChild(el('p', 'muted', '暂无已登记的 Change Card。可通过 `npm run gov:card` 写入。'));
    } else {
      for (const card of cards) {
        const sev = card.status === 'approved' || card.status === 'auto_merged' ? 'ok' : card.tier >= 2 ? 'yellow' : 'ok';
        const node = el('div', `item-card sev-${sev}`);
        node.appendChild(el('div', 'item-title', `[Tier ${card.tier} · ${card.subsystem}] ${card.summary}`));
        node.appendChild(
          el(
            'div',
            'item-meta',
            `日期：${card.date} ｜ 状态：${card.status} ｜ 来源：${card.automationId} ｜ +${card.linesAdded}/-${card.linesDeleted} 行`,
          ),
        );
        node.appendChild(el('div', 'item-meta', `动机：${card.motivation}`));
        if (card.beforeAfterMetrics && card.beforeAfterMetrics.length > 0) {
          node.appendChild(el('div', 'item-meta', `指标与护栏：${card.beforeAfterMetrics.join('；')}`));
        }
        const rollback = el('span', 'item-code', card.rollbackCmd);
        node.appendChild(rollback);

        const actions = el('div', 'action-row');
        const copyBtn = el('button', 'btn', '复制回滚命令');
        copyBtn.addEventListener('click', () => {
          void navigator.clipboard?.writeText(card.rollbackCmd);
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = '复制回滚命令'; }, 1200);
        });
        actions.appendChild(copyBtn);

        if (card.status === 'pending_review') {
          const approveBtn = el('button', 'btn btn-approve', '批准合入');
          approveBtn.addEventListener('click', () => void submitDecision(card.date, card.id, 'approved'));
          const revertBtn = el('button', 'btn btn-reject', '标记回滚');
          revertBtn.addEventListener('click', () => void submitDecision(card.date, card.id, 'reverted'));
          actions.append(approveBtn, revertBtn);
        }
        node.appendChild(actions);
        changeList.appendChild(node);
      }
    }

    uncardedList.innerHTML = '';
    if (uncarded && uncarded.length > 0) {
      uncardedSection.hidden = false;
      for (const c of uncarded) {
        uncardedList.appendChild(el('li', '', `${c.sha} (${c.date}) ${c.subject}`));
      }
    } else {
      uncardedSection.hidden = true;
    }
  }

  function renderAutomations(list) {
    automationTbody.innerHTML = '';
    automationSummary.textContent = `共 ${list.length} 项受管/审计任务`;
    for (const item of list) {
      const tr = document.createElement('tr');
      const tdName = document.createElement('td');
      tdName.appendChild(el('div', '', item.name));
      tdName.appendChild(el('span', 'item-code', item.id));
      tr.appendChild(tdName);
      tr.appendChild(el('td', '', `${item.scheduler} (${item.schedule})`));
      tr.appendChild(el('td', '', `Tier ${item.tierCap}`));
      const tdStatus = document.createElement('td');
      tdStatus.appendChild(el('span', `tag tag-${item.status}`, item.status));
      tr.appendChild(tdStatus);
      tr.appendChild(el('td', '', `${item.dailyChangeBudget}/天`));
      tr.appendChild(el('td', '', item.auditNotes || '-'));
      automationTbody.appendChild(tr);
    }
  }

  async function loadOverview() {
    statusEl.textContent = '正在加载变更账本…';
    const date = dateInput.value || todayStr();
    try {
      const res = await apiFetch(`/api/governance/overview?date=${encodeURIComponent(date)}`);
      if (res.status === 401) {
        statusEl.textContent = '请先在主控制台登录后刷新本页';
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      renderKpis(data);
      renderDecisions(data.needsDecision || []);
      renderChangeCards(data.recentCards || [], data.uncardedCommits || []);
      renderAutomations(data.automations || []);
      statusEl.textContent = `分支 ${data.health.branch} · 原则 ${data.constitution.principleIds.join(',')} · 更新于 ${new Date().toLocaleTimeString('zh-CN')}`;
    } catch (error) {
      statusEl.textContent = `加载失败：${error.message}`;
    }
  }

  dateInput.value = todayStr();
  refreshBtn.addEventListener('click', () => void loadOverview());
  dateInput.addEventListener('change', () => void loadOverview());
  void loadOverview();
})();
