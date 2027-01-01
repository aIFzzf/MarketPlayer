(function () {
  'use strict';

  const statusEl = document.getElementById('status');
  const dateInput = document.getElementById('digest-date');
  const refreshBtn = document.getElementById('refresh-btn');
  const emergencyBtn = document.getElementById('emergency-btn');
  const kpiStrip = document.getElementById('kpi-strip');
  const decisionList = document.getElementById('decision-list');
  const decisionCount = document.getElementById('decision-count');
  const changeList = document.getElementById('change-list');
  const cardCount = document.getElementById('card-count');
  const uncardedSection = document.getElementById('uncarded-section');
  const uncardedList = document.getElementById('uncarded-list');
  const automationSummary = document.getElementById('automation-summary');
  const automationTbody = document.getElementById('automation-tbody');

  // Goal Autopilot controls
  const goalForm = document.getElementById('goal-form');
  const goalTitle = document.getElementById('goal-title');
  const goalInterval = document.getElementById('goal-interval');
  const goalRounds = document.getElementById('goal-rounds');
  const goalBudget = document.getElementById('goal-budget');
  const goalList = document.getElementById('goal-list');
  const goalCount = document.getElementById('goal-count');

  // Requirement pipeline & Focus controls
  const reqForm = document.getElementById('req-form');
  const reqTitle = document.getElementById('req-title');
  const reqDesc = document.getElementById('req-desc');
  const reqSubsystem = document.getElementById('req-subsystem');
  const reqList = document.getElementById('req-list');
  const reqCount = document.getElementById('req-count');
  const syncGithubBtn = document.getElementById('sync-github-btn');

  const focusForm = document.getElementById('focus-form');
  const focusMeta = document.getElementById('focus-meta');
  const focusMode = document.getElementById('focus-mode');
  const focusBudget = document.getElementById('focus-budget');
  const focusTitle = document.getElementById('focus-title');
  const focusSubsystems = document.getElementById('focus-subsystems');
  const focusNonGoal = document.getElementById('focus-nongoal');
  const focusNotes = document.getElementById('focus-notes');
  const focusPreview = document.getElementById('focus-preview');

  let currentEmergencyPaused = false;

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

  function renderEmergencyState(paused) {
    currentEmergencyPaused = Boolean(paused);
    if (!emergencyBtn) return;
    if (currentEmergencyPaused) {
      emergencyBtn.textContent = '▶️ 解除自动化急停';
      emergencyBtn.className = 'btn btn-approve';
    } else {
      emergencyBtn.textContent = '🛑 应急暂停自动化';
      emergencyBtn.className = 'btn btn-reject';
    }
  }

  function renderKpis(data) {
    kpiStrip.innerHTML = '';
    const h = data.health;
    const d = data.defaults;
    const hardOversized = h.oversizedFiles.filter(f => f.level === 'block').length;
    const runs = data.recentRuns || [];
    const cost24h = runs.reduce((s, r) => s + Number(r.tokenCostUsd || 0), 0);
    const awaitingReqs = (data.requirements || []).filter(r => r.status === 'awaiting_approval').length;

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
        label: '24h 自动化执行 / AI 成本',
        value: `${runs.length} 次 / $${cost24h.toFixed(2)}`,
        sub: `待审批需求 ${awaitingReqs} · 急停 ${data.runtime?.emergencyPaused ? 'ON' : 'OFF'}`,
        cls: data.runtime?.emergencyPaused ? 'danger' : awaitingReqs > 0 ? 'warn' : 'ok',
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

  function renderFocus(focus) {
    if (!focus) return;
    focusMeta.textContent = `${focus.weekOf} · ${focus.mode}`;
    focusMode.value = focus.mode || 'build';
    focusBudget.value = String(focus.weeklyBudgetUsd || 25);
    const primary = (focus.focuses && focus.focuses[0]) || {};
    focusTitle.value = primary.title || '';
    focusSubsystems.value = (primary.subsystems || []).join(',');
    focusNonGoal.value = (focus.nonGoals || []).map(n => n.pattern).filter(Boolean).join(',');
    focusNotes.value = focus.notes || '';
    focusPreview.textContent = `最近更新：${focus.updatedBy} (${focus.sourceChannel}) · 禁碰规则 ${(focus.nonGoals || []).length} 条`;
  }

  async function reqAction(id, action) {
    const label = action === 'approve-merge' ? '批准合入' : action === 'rollback' ? '执行 git revert 安全回滚' : '驳回';
    const note = window.prompt(`确认对需求 ${id} 执行「${label}」？可填写说明：`, '');
    if (note === null) return;
    const res = await apiFetch(`/api/governance/requirements/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      window.alert(body.error || '操作失败');
      return;
    }
    await loadOverview();
  }

  async function toggleRequirementArtifact(jobId, mode, container) {
    if (container.dataset.mode === mode && !container.hidden) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    container.dataset.mode = mode;
    container.textContent = '正在加载真实代码与汇总…';
    const res = await apiFetch(`/api/governance/requirements/${encodeURIComponent(jobId)}/artifacts`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      container.textContent = body.error || '加载失败';
      return;
    }
    container.textContent = mode === 'code'
      ? (body.codeDiff || '（该轮无代码 Diff）')
      : (body.reportMarkdown || '（暂无完整报告）');
  }

  async function launchNextStep(parentJob, step) {
    if (!window.confirm(`确认按推荐方案「${step.title}」发起下一轮迭代？\n\n${step.rationale || ''}`)) return;
    const res = await apiFetch('/api/governance/requirements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `${step.title}（承接 ${parentJob.id}）`,
        description: step.prompt || `${step.title}：${step.rationale || ''}`,
        subsystem: parentJob.subsystem,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      window.alert(body.error || '发起下一轮失败');
      return;
    }
    await loadOverview();
  }

  async function goalAction(id, action, payload) {
    const res = await apiFetch(`/api/governance/goals/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      window.alert(body.error || '目标操作失败');
      return;
    }
    await loadOverview();
  }

  function renderGoals(list) {
    if (!goalList || !goalCount) return;
    goalList.innerHTML = '';
    goalCount.textContent = String(list.length);
    if (list.length === 0) {
      goalList.appendChild(el('p', 'muted', '暂无长期自动推进目标。可在上方创建，或在手机飞书发 `/goal 你的长期目标`。'));
      return;
    }
    for (const g of list.slice(0, 10)) {
      const sev = g.status === 'achieved' ? 'ok' : g.status === 'needs_human' ? 'red' : 'yellow';
      const card = el('div', `item-card sev-${sev}`);
      card.appendChild(el('div', 'item-title', `[${g.status} · ${g.currentRound}/${g.maxRounds}轮 · 每${g.intervalMinutes}分] ${g.title}`));
      card.appendChild(el('div', 'item-meta', `ID: ${g.id} ｜ 预算: $${Number(g.spentUsd || 0).toFixed(2)}/$${g.budgetUsd} ｜ 最佳成绩: ${g.bestMetricSummary || '建立基线中'}`));
      if (g.lastOutcomeSummary) card.appendChild(el('div', 'item-meta', `最新结论: ${g.lastOutcomeSummary}`));
      if (g.nextRunAt && g.status === 'active') {
        card.appendChild(el('div', 'item-meta', `⏰ 下次定时自动巡检: ${new Date(g.nextRunAt).toLocaleString('zh-CN')}`));
      }
      if (g.pausedReason) card.appendChild(el('div', 'item-meta', `⏸️ 原因: ${g.pausedReason}`));

      const actions = el('div', 'action-row');
      if (g.status === 'active') {
        const runBtn = el('button', 'btn btn-approve', '⚡ 立刻跑下一轮');
        runBtn.addEventListener('click', () => void goalAction(g.id, 'run-now'));
        const pauseBtn = el('button', 'btn', '⏸ 暂停');
        pauseBtn.addEventListener('click', () => void goalAction(g.id, 'pause'));
        actions.append(runBtn, pauseBtn);
      } else if (g.status === 'paused') {
        const resBtn = el('button', 'btn btn-approve', '▶️ 恢复定时');
        resBtn.addEventListener('click', () => void goalAction(g.id, 'resume'));
        actions.appendChild(resBtn);
      } else if (g.status === 'needs_human') {
        const extBtn = el('button', 'btn btn-approve', '▶️ 追加3轮继续');
        extBtn.addEventListener('click', () => void goalAction(g.id, 'extend', { extraRounds: 3, extraBudgetUsd: 5 }));
        actions.appendChild(extBtn);
      }
      if (g.status !== 'stopped' && g.status !== 'achieved') {
        const steerBtn = el('button', 'btn', '🔀 插话纠偏');
        steerBtn.addEventListener('click', () => {
          const note = window.prompt(`给目标 ${g.id} 下达下一轮纠偏方向：`, '');
          if (note && note.trim().length >= 2) void goalAction(g.id, 'steer', { note: note.trim(), runNow: true });
        });
        const stopBtn = el('button', 'btn btn-reject', '🛑 终止');
        stopBtn.addEventListener('click', () => {
          if (window.confirm(`确认终止目标 ${g.id}？`)) void goalAction(g.id, 'stop');
        });
        actions.append(steerBtn, stopBtn);
      }
      if (actions.children.length > 0) card.appendChild(actions);
      goalList.appendChild(card);
    }
  }

  function renderRequirements(list) {
    reqList.innerHTML = '';
    reqCount.textContent = String(list.length);
    if (list.length === 0) {
      reqList.appendChild(el('p', 'muted', '暂无需求记录。可在上方提交、在飞书发 `/req 需求`，或在 GitHub 提带 `mp-req` 标签的 Issue。'));
      return;
    }
    const mergedN = list.filter(j => j.status === 'merged').length;
    const waitingN = list.filter(j => j.status === 'awaiting_approval').length;
    const rejectedN = list.filter(j => ['rejected', 'failed', 'preflight_blocked'].includes(j.status)).length;
    reqList.appendChild(
      el('div', 'item-meta', `📚 累计汇总：共 ${list.length} 轮 ｜ 🚀 已合入 ${mergedN} ｜ ⏳ 待拍板 ${waitingN} ｜ 🔬 驳回/未采纳 ${rejectedN}`),
    );
    for (const job of list.slice(0, 12)) {
      const sev = job.status === 'merged' ? 'ok'
        : job.status === 'failed' || job.status === 'preflight_blocked' || job.status === 'rejected' ? 'red'
          : 'yellow';
      const card = el('div', `item-card sev-${sev}`);
      card.appendChild(el('div', 'item-title', `[${job.status} · T${job.estimatedTier}] ${job.title}`));
      card.appendChild(el('div', 'item-meta', `ID: ${job.id} ｜ 来源: ${job.source} (${job.requester}) ｜ 子系统: ${job.subsystem}`));
      if (job.resultSummary) card.appendChild(el('div', 'item-meta', `1️⃣ 结果: ${job.resultSummary}`));
      const metrics = Array.isArray(job.verification?.beforeAfterMetrics) ? job.verification.beforeAfterMetrics : [];
      if (metrics.length > 0) {
        card.appendChild(el('div', 'item-meta', `📊 指标: ${metrics.slice(0, 3).join(' ｜ ')}`));
      }
      const whatChanged = Array.isArray(job.verification?.whatChanged) ? job.verification.whatChanged : [];
      if (whatChanged.length > 0) {
        card.appendChild(el('div', 'item-meta', `2️⃣ 改了什么: ${whatChanged.slice(0, 3).map(c => `[${c.action}] ${c.file}: ${c.detail}`).join(' ； ')}`));
      }
      const nextSteps = Array.isArray(job.verification?.nextSteps) ? job.verification.nextSteps : [];
      if (nextSteps.length > 0) {
        card.appendChild(el('div', 'item-meta', `3️⃣ 下一步推荐: ${nextSteps.map((s, i) => `${i + 1}.${s.title}`).join(' ｜ ')}`));
      }
      if (job.errorMessage) card.appendChild(el('div', 'item-meta', `提示: ${job.errorMessage}`));

      const artifactBox = document.createElement('pre');
      artifactBox.className = 'artifact-preview';
      artifactBox.hidden = true;
      artifactBox.style.cssText = 'white-space:pre-wrap;max-height:360px;overflow:auto;background:#0f172a;color:#e2e8f0;padding:10px;border-radius:8px;font-size:12px;margin-top:8px;';

      const actions = el('div', 'action-row');
      const codeBtn = el('button', 'btn', '💻 查看代码改动');
      codeBtn.addEventListener('click', () => void toggleRequirementArtifact(job.id, 'code', artifactBox));
      const repBtn = el('button', 'btn', '📄 完整报告');
      repBtn.addEventListener('click', () => void toggleRequirementArtifact(job.id, 'report', artifactBox));
      actions.append(codeBtn, repBtn);

      for (const step of nextSteps.slice(0, 2)) {
        const nextBtn = el('button', 'btn', `🚀 ${step.title}`);
        nextBtn.addEventListener('click', () => void launchNextStep(job, step));
        actions.appendChild(nextBtn);
      }
      if (job.githubPrUrl && /^https?:\/\//i.test(job.githubPrUrl)) {
        const a = el('a', 'btn', `🔗 PR #${job.githubPrNumber || ''}`);
        a.href = job.githubPrUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        actions.appendChild(a);
      }
      if (job.status === 'awaiting_approval' && job.estimatedTier < 3) {
        const okBtn = el('button', 'btn btn-approve', '✅ 批准合入');
        okBtn.addEventListener('click', () => void reqAction(job.id, 'approve-merge'));
        const noBtn = el('button', 'btn btn-reject', '❌ 驳回');
        noBtn.addEventListener('click', () => void reqAction(job.id, 'reject'));
        actions.append(okBtn, noBtn);
      }
      if (job.status === 'merged' && job.commitSha) {
        const rbBtn = el('button', 'btn btn-reject', '↩️ 安全回滚');
        rbBtn.addEventListener('click', () => void reqAction(job.id, 'rollback'));
        actions.appendChild(rbBtn);
      }
      card.appendChild(actions);
      card.appendChild(artifactBox);
      reqList.appendChild(card);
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
      if (item.kind === 'card' && item.refId && item.refId.includes('/') && !item.refId.startsWith('proposal/')) {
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
      changeList.appendChild(el('p', 'muted', '暂无已登记的 Change Card。可通过需求闭环或 `npm run gov:card` 生成。'));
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
        node.appendChild(el('span', 'item-code', card.rollbackCmd));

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

  async function controlTask(id, action) {
    const res = await apiFetch(`/api/governance/tasks/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      window.alert(body.error || '控制任务失败');
      return;
    }
    await loadOverview();
  }

  function renderAutomations(list, runtime) {
    automationTbody.innerHTML = '';
    const rtMap = new Map((runtime?.tasks || []).map(t => [t.id, t]));
    automationSummary.textContent = `总表 ${list.length} 项 · 运行态受管 ${rtMap.size} 项`;
    for (const item of list) {
      const rt = rtMap.get(item.id);
      const effectiveStatus = rt?.state?.circuitOpen ? 'broken' : (rt?.state?.desiredState || item.status);
      const tr = document.createElement('tr');
      const tdName = document.createElement('td');
      tdName.appendChild(el('div', '', item.name));
      tdName.appendChild(el('span', 'item-code', item.id));
      tr.appendChild(tdName);
      tr.appendChild(el('td', '', `${item.scheduler} (${item.schedule})`));
      tr.appendChild(el('td', '', `Tier ${item.tierCap}${item.critical ? ' · 生命线' : ''}`));

      const tdStatus = document.createElement('td');
      tdStatus.appendChild(el('span', `tag tag-${effectiveStatus}`, effectiveStatus));
      if (rt?.state?.consecutiveFailures) {
        tdStatus.appendChild(el('div', 'item-meta', `连败 ${rt.state.consecutiveFailures}`));
      }
      tr.appendChild(tdStatus);

      const tdCtrl = document.createElement('td');
      if (rt) {
        const row = el('div', 'action-row');
        row.style.marginTop = '0';
        if (!rt.critical) {
          const isPaused = effectiveStatus === 'paused' || effectiveStatus === 'broken';
          const toggleBtn = el('button', `btn ${isPaused ? 'btn-approve' : 'btn-reject'}`, isPaused ? '▶️ 恢复' : '⏸ 暂停');
          toggleBtn.addEventListener('click', () => void controlTask(item.id, isPaused ? 'resume' : 'pause'));
          row.appendChild(toggleBtn);
        }
        if (rt.canTrigger !== false) {
          const runBtn = el('button', 'btn', '⚡ 立即跑');
          runBtn.addEventListener('click', () => void controlTask(item.id, 'trigger'));
          row.appendChild(runBtn);
        }
        tdCtrl.appendChild(row);
      } else {
        tdCtrl.appendChild(el('span', 'muted', item.controlMode || 'registry-only'));
      }
      tr.appendChild(tdCtrl);

      tr.appendChild(el('td', '', item.auditNotes || '-'));
      automationTbody.appendChild(tr);
    }
  }

  async function loadOverview() {
    statusEl.textContent = '正在加载控制面与变更账本…';
    const date = dateInput.value || todayStr();
    try {
      const res = await apiFetch(`/api/governance/overview?date=${encodeURIComponent(date)}`);
      if (res.status === 401 || res.status === 403) {
        statusEl.textContent = '需要管理员登录（请先在后台监控页用管理员身份登录）';
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      renderEmergencyState(data.runtime?.emergencyPaused);
      renderKpis(data);
      renderFocus(data.focus);
      renderGoals(data.goals || []);
      renderRequirements(data.requirements || []);
      renderDecisions(data.needsDecision || []);
      renderChangeCards(data.recentCards || [], data.uncardedCommits || []);
      renderAutomations(data.automations || [], data.runtime);
      statusEl.textContent = `分支 ${data.health.branch} · 方向 ${data.focus?.weekOf || '-'} (${data.focus?.mode || '-'}) · 更新于 ${new Date().toLocaleTimeString('zh-CN')}`;
    } catch (error) {
      statusEl.textContent = `加载失败：${error.message}`;
    }
  }

  goalForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const title = goalTitle.value.trim();
    if (title.length < 3) return;
    const res = await apiFetch('/api/governance/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        intervalMinutes: Number(goalInterval.value || 120),
        maxRounds: Number(goalRounds.value || 6),
        budgetUsd: Number(goalBudget.value || 8),
        runImmediately: true,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      window.alert(body.error || '创建目标失败');
      return;
    }
    goalTitle.value = '';
    await loadOverview();
  });

  reqForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const title = reqTitle.value.trim();
    if (title.length < 3) return;
    const res = await apiFetch('/api/governance/requirements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        description: reqDesc.value.trim() || title,
        subsystem: reqSubsystem.value || undefined,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      window.alert(body.error || '提交需求失败');
      return;
    }
    reqTitle.value = '';
    reqDesc.value = '';
    await loadOverview();
  });

  syncGithubBtn?.addEventListener('click', async () => {
    syncGithubBtn.disabled = true;
    try {
      const res = await apiFetch('/api/governance/requirements/sync-github', { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) window.alert(body.error || '同步失败');
      else window.alert(`同步完成：新接单 ${(body.ingestedIssues || []).length} 个 Issue，更新 ${(body.syncedPrs || []).length} 个 PR`);
      await loadOverview();
    } finally {
      syncGithubBtn.disabled = false;
    }
  });

  focusForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const subs = focusSubsystems.value.split(',').map(s => s.trim()).filter(Boolean);
    const nonGoalPatterns = focusNonGoal.value.split(',').map(s => s.trim()).filter(Boolean);
    const res = await apiFetch('/api/governance/focus', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: focusMode.value,
        weeklyBudgetUsd: Number(focusBudget.value) || 25,
        focuses: [{
          id: 'F1-primary',
          title: focusTitle.value.trim(),
          weight: 100,
          subsystems: subs.length ? subs : ['governance', 'quant'],
          goalIds: ['G1'],
        }],
        nonGoals: nonGoalPatterns.map(pattern => ({
          pattern,
          description: `控制台方向锁禁止自动化修改 ${pattern}`,
        })),
        notes: focusNotes.value.trim() || undefined,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      window.alert(body.error || '保存方向锁失败');
      return;
    }
    await loadOverview();
  });

  emergencyBtn?.addEventListener('click', async () => {
    const nextPaused = !currentEmergencyPaused;
    const ok = window.confirm(
      nextPaused
        ? '确认开启全局自动化急停？（将暂停所有非生命线任务与需求执行，保留 order-recovery 与 slTpEngine）'
        : '确认解除全局自动化急停？',
    );
    if (!ok) return;
    const res = await apiFetch('/api/governance/emergency-pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: nextPaused }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      window.alert(body.error || '急停切换失败');
      return;
    }
    await loadOverview();
  });

  dateInput.value = todayStr();
  refreshBtn.addEventListener('click', () => void loadOverview());
  dateInput.addEventListener('change', () => void loadOverview());
  void loadOverview();
})();
