(function () {
  'use strict';

  const auth = window.MarketAuth;
  const el = (id) => document.getElementById(id);
  let state = {
    runs: [],
    activeRunId: null,
    activeRun: null,
    activeTab: 'timeline',
    activeRound: null,
    timer: null,
  };

  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function showError(msg) {
    const box = el('error-box');
    if (!msg) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    box.textContent = msg;
  }

  function statusTone(status) {
    if (['approved', 'committed', 'pushed'].includes(status)) return 'ok';
    if (['policy_violation', 'rejected', 'blocked'].includes(status)) return 'err';
    if (['running', 'awaiting_review', 'continue_requested'].includes(status)) return 'warn';
    return 'info';
  }

  function statusLabel(status) {
    const map = {
      created: '已创建',
      running: 'GPT 执行中',
      awaiting_review: '待 Helium 审核',
      continue_requested: '继续下一轮',
      approved: '审核已通过',
      committed: '已提交 Git',
      pushed: '已推送 GitHub',
      blocked: '已阻塞',
      rejected: '已驳回',
      max_rounds_reached: '达轮次上限',
      policy_violation: '违规拦截',
    };
    return map[status] || status;
  }

  function gateLabel(gateState) {
    const map = {
      locked: 'GitHub 门禁: 锁定中',
      approved_ready_to_commit: 'GitHub 门禁: 已放行待提交',
      committed: 'GitHub 门禁: 已提交',
      pushed: 'GitHub 门禁: 已推送',
      blocked: 'GitHub 门禁: 拦截',
      blocked_policy_violation: 'GitHub 门禁: 违规锁死',
      locked_blocked: 'GitHub 门禁: 阻塞锁定',
      locked_rejected: 'GitHub 门禁: 驳回锁定',
    };
    return map[gateState] || `GitHub 门禁: ${gateState}`;
  }

  function eventLabel(type) {
    const map = {
      run_created: '创建任务',
      round_started: '启动轮次',
      codex_session: 'Codex 会话',
      codex_command: 'GPT 命令',
      codex_file_change: 'GPT 文件变更',
      codex_tool_call: 'GPT 工具调用',
      codex_message: 'GPT 消息',
      codex_error: 'GPT 错误',
      round_finished: '轮次结束',
      helium_review: 'Helium 审核',
      policy_violation: '安全违规',
      git_gate_blocked: '门禁拦截',
      git_committed: 'Git 提交',
      git_pushed: 'GitHub 推送',
      session_reset: '重置会话',
    };
    return map[type] || type;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function fmtDuration(ms) {
    if (!ms) return '0s';
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  async function apiGet(url) {
    const res = await auth.fetch(url);
    if (res.status === 401) {
      updateAuthUi();
      throw new Error('请先登录后再查看审计记录');
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  function updateAuthUi() {
    const loggedIn = Boolean(auth.getToken());
    const pill = el('auth-pill');
    pill.dataset.state = loggedIn ? 'in' : 'out';
    pill.textContent = loggedIn ? '已登录' : '未登录';
    el('auth-banner').hidden = loggedIn;
    el('dl-app').hidden = !loggedIn;
  }

  function renderRunsList() {
    const list = el('runs-list');
    list.replaceChildren();
    el('runs-count').textContent = String(state.runs.length);
    if (!state.runs.length) {
      list.appendChild(node('p', 'muted small', '还没有任务记录'));
      return;
    }
    for (const r of state.runs) {
      const btn = node('button', `run-item${r.runId === state.activeRunId ? ' active' : ''}`);
      btn.type = 'button';
      const top = node('div', 'badge-row');
      top.appendChild(node('span', `badge ${statusTone(r.status)}`, statusLabel(r.status)));
      if (r.pushed) top.appendChild(node('span', 'badge ok', '已推 GitHub'));
      btn.appendChild(top);
      btn.appendChild(node('div', 'run-item-goal', r.goal));
      const meta = node('div', 'run-item-meta');
      meta.appendChild(node('span', '', `轮次 ${r.currentRound}/${r.maxRounds} · 命令 ${r.totals?.commands ?? 0}`));
      meta.appendChild(node('span', '', r.runId));
      btn.appendChild(meta);
      btn.addEventListener('click', () => { void selectRun(r.runId); });
      list.appendChild(btn);
    }
  }

  function renderRunHeader(run) {
    const sb = el('d-status-badge');
    sb.className = `badge ${statusTone(run.status)}`;
    sb.textContent = statusLabel(run.status);
    const gb = el('d-gate-badge');
    gb.className = `badge ${run.gitGate?.pushed || run.gitGate?.committedSha || run.gitGate?.state === 'approved_ready_to_commit' ? 'ok' : (String(run.gitGate?.state).includes('block') ? 'err' : 'warn')}`;
    gb.textContent = gateLabel(run.gitGate?.state || 'locked');
    el('d-model-badge').textContent = `${run.model} (${run.reasoningEffort}) · ${run.sandboxMode}`;
    el('d-goal').textContent = run.goal;
    el('d-meta').textContent = `Run ID: ${run.runId} · 分支: ${run.branch || '—'} · Codex 会话: ${run.codexSessionId || '未建立'} · 更新: ${fmtTime(run.updatedAt)}`;

    const kpis = el('d-kpis');
    kpis.replaceChildren();
    const items = [
      ['轮次进度', `${run.currentRound} / ${run.maxRounds}`],
      ['GPT 命令数', String(run.totals?.commands ?? 0)],
      ['失败命令', String(run.totals?.failedCommands ?? 0)],
      ['文件变更事件', String(run.totals?.fileChanges ?? 0)],
      ['工具调用', String(run.totals?.toolCalls ?? 0)],
      ['总耗时', fmtDuration(run.totals?.durationMs ?? 0)],
      ['Tokens (入/出)', `${run.totals?.inputTokens ?? 0} / ${run.totals?.outputTokens ?? 0}`],
    ];
    for (const [k, v] of items) {
      const card = node('div', 'kpi');
      card.appendChild(node('div', 'kpi-label', k));
      card.appendChild(node('div', 'kpi-val', v));
      kpis.appendChild(card);
    }

    const rFilter = el('filter-round');
    const prevFilter = rFilter.value;
    rFilter.replaceChildren(node('option', '', '全部轮次'));
    rFilter.firstChild.value = '';
    const rSelect = el('round-select');
    rSelect.replaceChildren();
    for (const rd of run.rounds || []) {
      const o1 = node('option', '', `第 ${rd.round} 轮 (${statusLabel(rd.status)})`);
      o1.value = String(rd.round);
      rFilter.appendChild(o1);
      const o2 = node('option', '', `第 ${rd.round} 轮 · ${rd.commandCount} 命令`);
      o2.value = String(rd.round);
      rSelect.appendChild(o2);
    }
    if (prevFilter) rFilter.value = prevFilter;
    if (run.rounds?.length) {
      state.activeRound = state.activeRound && run.rounds.some((x) => x.round === state.activeRound)
        ? state.activeRound
        : run.rounds[run.rounds.length - 1].round;
      rSelect.value = String(state.activeRound);
    } else {
      state.activeRound = null;
    }

    const crit = el('g-criteria');
    crit.replaceChildren();
    if (run.acceptanceCriteria?.length) {
      run.acceptanceCriteria.forEach((c) => crit.appendChild(node('li', '', c)));
    } else {
      crit.appendChild(node('li', 'muted', '未显式指定'));
    }
    const paths = el('g-paths');
    paths.replaceChildren();
    if (run.allowedPaths?.length) {
      run.allowedPaths.forEach((p) => paths.appendChild(node('li', '', p)));
    } else {
      paths.appendChild(node('li', 'muted', '未限制（仍禁止改动无关未提交文件）'));
    }
    el('g-review').textContent = run.latestReview ? JSON.stringify(run.latestReview, null, 2) : '尚无 Helium 审核记录';
    el('g-gate').textContent = JSON.stringify(run.gitGate || {}, null, 2);
  }

  async function loadEvents() {
    if (!state.activeRunId) return;
    const params = new URLSearchParams({ limit: '400' });
    const round = el('filter-round').value;
    const type = el('filter-type').value;
    if (round) params.set('round', round);
    if (type) params.set('type', type);
    const data = await apiGet(`/api/dual-loop/runs/${encodeURIComponent(state.activeRunId)}/events?${params.toString()}`);
    el('events-meta').textContent = `显示 ${data.events.length} / ${data.total} 条事件`;
    const list = el('events-list');
    list.replaceChildren();
    if (!data.events.length) {
      list.appendChild(node('p', 'muted small', '当前筛选条件下暂无事件'));
      return;
    }
    for (const evt of [...data.events].reverse()) {
      const cls = ['policy_violation', 'git_gate_blocked', 'codex_error'].includes(evt.type)
        ? 'evt-row err'
        : (evt.type === 'helium_review' || evt.type === 'git_committed' || evt.type === 'git_pushed' ? 'evt-row review' : 'evt-row');
      const row = node('div', cls);
      const head = node('div', 'evt-head');
      const tags = node('div', 'evt-tags');
      tags.appendChild(node('span', `badge ${cls.includes('err') ? 'err' : (cls.includes('review') ? 'ok' : 'info')}`, eventLabel(evt.type)));
      tags.appendChild(node('span', 'badge neutral', evt.actor || 'system'));
      if (evt.round > 0) tags.appendChild(node('span', 'badge neutral', `R${evt.round}`));
      head.appendChild(tags);
      head.appendChild(node('span', 'muted small', fmtTime(evt.timestamp)));
      row.appendChild(head);
      row.appendChild(node('div', 'evt-summary', evt.summary));
      if (evt.data !== undefined) {
        const det = node('details', 'evt-details');
        det.appendChild(node('summary', '', '查看原始详情'));
        det.appendChild(node('pre', 'code-box', JSON.stringify(evt.data, null, 2)));
        row.appendChild(det);
      }
      list.appendChild(row);
    }
  }

  async function loadRoundDetail() {
    if (!state.activeRunId || !state.activeRound) {
      el('r-task').textContent = '暂无轮次';
      el('r-review').textContent = '';
      el('r-result').textContent = '';
      el('r-diff').textContent = '';
      el('round-meta').textContent = '';
      return;
    }
    const d = await apiGet(`/api/dual-loop/runs/${encodeURIComponent(state.activeRunId)}/rounds/${state.activeRound}`);
    el('round-meta').textContent = d.summary
      ? `耗时 ${fmtDuration(d.summary.durationMs)} · exit=${d.summary.exitCode} · 变更文件 ${d.summary.changedFiles?.length ?? 0} 个`
      : '';
    el('r-task').textContent = d.task || '无';
    el('r-review').textContent = d.review ? JSON.stringify(d.review, null, 2) : '本轮尚无 Helium 审核';
    el('r-result').textContent = d.result ? JSON.stringify(d.result, null, 2) : (d.stderr ? `无结构化结果\n\nstderr:\n${d.stderr}` : '无');
    el('r-diff').textContent = d.diff || '本轮无已追踪文件 Diff';
  }

  async function selectRun(runId) {
    state.activeRunId = runId;
    renderRunsList();
    const run = await apiGet(`/api/dual-loop/runs/${encodeURIComponent(runId)}`);
    state.activeRun = run;
    el('empty-detail').hidden = true;
    el('run-detail').hidden = false;
    renderRunHeader(run);
    await Promise.all([loadEvents(), loadRoundDetail()]);
  }

  async function refreshAll() {
    if (!auth.getToken()) return;
    try {
      showError('');
      const data = await apiGet('/api/dual-loop/runs');
      state.runs = data.runs || [];
      renderRunsList();
      if (!state.runs.length) {
        state.activeRunId = null;
        el('empty-detail').hidden = false;
        el('run-detail').hidden = true;
        return;
      }
      const nextId = state.activeRunId && state.runs.some((r) => r.runId === state.activeRunId)
        ? state.activeRunId
        : state.runs[0].runId;
      await selectRun(nextId);
    } catch (err) {
      showError(err.message || String(err));
    }
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('[role="tab"]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    el('tab-timeline').hidden = tab !== 'timeline';
    el('tab-round').hidden = tab !== 'round';
    el('tab-gate').hidden = tab !== 'gate';
  }

  function setupPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (!el('auto-refresh-toggle').checked || !auth.getToken()) return;
      void refreshAll();
    }, 5000);
  }

  document.addEventListener('DOMContentLoaded', () => {
    auth.mount(el('dl-auth-form'));
    auth.subscribe(() => { updateAuthUi(); void refreshAll(); });
    updateAuthUi();

    el('refresh-btn').addEventListener('click', () => { void refreshAll(); });
    el('filter-round').addEventListener('change', () => { void loadEvents(); });
    el('filter-type').addEventListener('change', () => { void loadEvents(); });
    el('round-select').addEventListener('change', (ev) => {
      state.activeRound = Number(ev.target.value) || null;
      void loadRoundDetail();
    });
    document.querySelectorAll('[role="tab"]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    setupPolling();
    void refreshAll();
  });
})();
