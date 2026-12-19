(function () {
  'use strict';

  const STRATEGY_LABELS = {
    kdj_cross: 'KDJ 金叉死叉',
    ema_cross: 'EMA 20/120',
    macd_cross: 'MACD 交叉',
    ema_kdj_and: 'EMA+KDJ 共振',
    rsi_range: 'RSI 区间反转',
    macd_rsi_or: 'MACD/RSI 组合',
  };

  const METRIC_CONFIG = {
    avgReturnPct: { label: '平均收益', format: v => formatSignedPct(v), invert: false, neutral: 0, scale: 12 },
    avgAlphaPct: { label: '平均 Alpha', format: v => formatSignedPct(v), invert: false, neutral: 0, scale: 10 },
    avgSharpe: { label: 'Sharpe', format: v => formatNum(v, 2), invert: false, neutral: 0, scale: 2.5 },
    avgWinRatePct: { label: '胜率', format: v => formatPct(v), invert: false, neutral: 50, scale: 35 },
    worstMaxDrawdownPct: { label: '最大回撤', format: v => formatPct(v), invert: true, neutral: 6, scale: 10 },
  };

  const state = {
    activeMetric: 'avgReturnPct',
    matrix: [],
    bestStrategyBySymbol: {},
    selectedCellKey: null,
    loopReport: null,
    bgLoopJob: null,
    bgPollTimer: null,
    bgPollInFlight: false,
    dsStatus: null,
    dsHistoryFilter: 'all',
    dsBusy: false,
    dsPollTimer: null,
    dsPollInFlight: false,
    busy: false,
  };

  const $ = id => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNum(value, digits = 2) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return value.toFixed(digits);
  }

  function formatPct(value, digits = 2) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return `${value.toFixed(digits)}%`;
  }

  function formatSignedPct(value, digits = 2) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;
  }

  function formatSignedNum(value, digits = 2) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
  }

  function formatCurrency(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 2,
    }).format(value);
  }

  function formatDate(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return '—';
    const d = new Date(ts * 1000);
    return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 10);
  }

  function formatClockTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString('zh-CN', { hour12: false });
  }

  function isJobActive(job) {
    return Boolean(job && (job.status === 'running' || job.status === 'scheduled'));
  }

  function setStatus(message, tone = '') {
    const el = $('run-status');
    if (!el) return;
    el.textContent = message;
    el.className = 'run-status' + (tone ? ` ${tone}` : '');
  }

  function syncLoopActionButtons() {
    const active = isJobActive(state.bgLoopJob);
    const runLoopBtn = $('btn-run-loop');
    const stopLoopBtn = $('stop-loop-btn');
    if (runLoopBtn) runLoopBtn.disabled = state.busy || active;
    if (stopLoopBtn) {
      stopLoopBtn.hidden = !active;
      stopLoopBtn.disabled = !active;
    }
  }

  function setBusy(busy) {
    state.busy = busy;
    const ids = ['btn-run-regression', 'btn-paper-refresh', 'btn-paper-reset', 'btn-refresh-paper-inline'];
    ids.forEach(id => {
      const btn = $(id);
      if (btn) btn.disabled = busy;
    });
    syncLoopActionButtons();
  }

  function renderWarnings(warnings) {
    const box = $('run-warnings');
    if (!box) return;
    if (!Array.isArray(warnings) || warnings.length === 0) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = `<strong>⚠️ 运行提示 (${warnings.length})</strong><ul>${warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`;
  }

  function updateSelectionCounts() {
    const symbolsCount = document.querySelectorAll('#symbol-checkboxes input[type="checkbox"]:checked').length;
    const strategiesCount = document.querySelectorAll('#strategy-checkboxes input[type="checkbox"]:checked').length;
    const symEl = $('selected-symbols-count');
    const strEl = $('selected-strategies-count');
    if (symEl) symEl.textContent = `已选 ${symbolsCount} 个`;
    if (strEl) strEl.textContent = `已选 ${strategiesCount} 个`;
  }

  function updateAuthUI() {
    const token = window.MarketAuth ? window.MarketAuth.getToken() : '';
    const pill = $('auth-pill');
    const banner = $('auth-banner');
    if (pill) {
      pill.dataset.state = token ? 'authed' : 'unauthed';
      pill.textContent = token ? '● 已登录' : '● 未登录';
    }
    if (banner) {
      banner.hidden = Boolean(token);
    }
  }

  async function apiFetch(url, options = {}) {
    if (!window.MarketAuth) throw new Error('认证模块未加载');
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    const response = await window.MarketAuth.fetch(url, { ...options, headers });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.status === 401) {
      updateAuthUI();
      throw new Error('登录已失效或未登录，请先登录后重试。');
    }
    if (!response.ok) {
      const detail = data?.details?.[0]?.message ? ` (${data.details[0].message})` : '';
      throw new Error((data?.error || `请求失败 (${response.status})`) + detail);
    }
    return data;
  }

  function computePortfolioAllocationFromAccount(account) {
    if (!account || typeof account !== 'object') return null;
    const totalEquity = Number(account.equity) || 0;
    const cash = Number(account.cash) || 0;
    const rawPositions = Array.isArray(account.positions) ? account.positions : [];
    const byClass = new Map();
    const normalizedPositions = [];
    let totalPositionValue = 0;

    for (const pos of rawPositions) {
      const qty = Number(pos.quantity) || 0;
      const mark = Number(pos.markPrice ?? pos.lastPrice) || 0;
      const costBasis = Number(pos.costBasis) || (qty * (Number(pos.averageCost ?? pos.avgPrice) || 0));
      const marketValue = typeof pos.marketValue === 'number' ? pos.marketValue : qty * mark;
      const unrealizedPnl = typeof pos.unrealizedPnl === 'number' ? pos.unrealizedPnl : marketValue - costBasis;
      const unrealizedPnlPct = typeof pos.unrealizedPnlPct === 'number'
        ? pos.unrealizedPnlPct
        : (costBasis > 0 ? (unrealizedPnl / costBasis) * 100 : 0);
      const weightPct = typeof pos.weightPct === 'number'
        ? pos.weightPct
        : (totalEquity > 0 ? (marketValue / totalEquity) * 100 : 0);
      const assetClass = inferAssetClass(pos.symbol, pos.market, pos.assetClass);
      totalPositionValue += marketValue;
      normalizedPositions.push({
        ...pos,
        assetClass,
        marketValue,
        costBasis,
        unrealizedPnl,
        unrealizedPnlPct,
        weightPct,
      });

      const agg = byClass.get(assetClass) || { positionCount: 0, marketValue: 0, costBasis: 0, unrealizedPnl: 0 };
      agg.positionCount += 1;
      agg.marketValue += marketValue;
      agg.costBasis += costBasis;
      agg.unrealizedPnl += unrealizedPnl;
      byClass.set(assetClass, agg);
    }

    const byAssetClass = [...byClass.entries()]
      .map(([assetClass, agg]) => ({
        assetClass,
        positionCount: agg.positionCount,
        marketValue: agg.marketValue,
        costBasis: agg.costBasis,
        weightPct: totalEquity > 0 ? (agg.marketValue / totalEquity) * 100 : 0,
        unrealizedPnl: agg.unrealizedPnl,
        unrealizedPnlPct: agg.costBasis > 0 ? (agg.unrealizedPnl / agg.costBasis) * 100 : 0,
      }))
      .sort((a, b) => b.marketValue - a.marketValue);

    const usAgg = byClass.get('us_equity');
    const usEquitySummary = usAgg
      ? {
          positionCount: usAgg.positionCount,
          marketValue: usAgg.marketValue,
          costBasis: usAgg.costBasis,
          weightPct: totalEquity > 0 ? (usAgg.marketValue / totalEquity) * 100 : 0,
          unrealizedPnl: usAgg.unrealizedPnl,
          unrealizedPnlPct: usAgg.costBasis > 0 ? (usAgg.unrealizedPnl / usAgg.costBasis) * 100 : 0,
        }
      : { positionCount: 0, marketValue: 0, costBasis: 0, weightPct: 0, unrealizedPnl: 0, unrealizedPnlPct: 0 };

    return {
      allocation: {
        totalEquity,
        totalPositionValue,
        totalPositionPct: totalEquity > 0 ? (totalPositionValue / totalEquity) * 100 : 0,
        cash,
        cashPct: totalEquity > 0 ? (cash / totalEquity) * 100 : 0,
        byAssetClass,
        usEquitySummary,
      },
      positions: normalizedPositions,
    };
  }

  function renderPortfolioAllocation(allocation, allPositions, sleeves) {
    if (!allocation || typeof allocation !== 'object') return;
    const posPctEl = $('paper-position-pct');
    const summaryEl = $('paper-alloc-summary');
    const usPnlEl = $('paper-us-pnl-summary');
    const barEl = $('paper-alloc-bar');
    const legendEl = $('paper-alloc-legend');
    const usStripEl = $('paper-us-holdings-strip');

    const totalPosPct = Number(allocation.totalPositionPct) || 0;
    const cashPct = Number(allocation.cashPct) || 0;
    const totalPosVal = Number(allocation.totalPositionValue) || 0;
    const cashVal = Number(allocation.cash) || 0;
    const totalEquity = Number(allocation.totalEquity) || 0;

    if (posPctEl) {
      posPctEl.textContent = formatPct(totalPosPct, 1);
      posPctEl.className = 'kpi-value';
    }

    if (summaryEl) {
      let sleevePart = '';
      if (sleeves && (sleeves.long_term || sleeves.short_term)) {
        const longW = typeof sleeves.long_term?.portfolioWeightPct === 'number'
          ? sleeves.long_term.portfolioWeightPct
          : (totalEquity > 0 ? ((Number(sleeves.long_term?.allocatedUsd) || 0) / totalEquity) * 100 : 0);
        const shortW = typeof sleeves.short_term?.portfolioWeightPct === 'number'
          ? sleeves.short_term.portfolioWeightPct
          : (totalEquity > 0 ? ((Number(sleeves.short_term?.allocatedUsd) || 0) / totalEquity) * 100 : 0);
        sleevePart = ` ｜ 长线 ${formatPct(longW, 1)} · 短线 ${formatPct(shortW, 1)}`;
      }
      summaryEl.textContent = `总持仓 ${formatPct(totalPosPct, 1)} (${formatCurrency(totalPosVal)}) · 现金 ${formatPct(cashPct, 1)} (${formatCurrency(cashVal)})${sleevePart}`;
    }

    if (usPnlEl) {
      const us = allocation.usEquitySummary;
      if (us && us.positionCount > 0) {
        const pnl = Number(us.unrealizedPnl) || 0;
        const pnlPct = Number(us.unrealizedPnlPct) || 0;
        const cls = pnl > 0 ? 'positive' : pnl < 0 ? 'negative' : '';
        usPnlEl.className = `paper-us-pnl-chip ${cls}`;
        usPnlEl.innerHTML = `🇺🇸 美股持仓 ${escapeHtml(String(us.positionCount))} 笔 · 占总盘 <strong>${escapeHtml(formatPct(us.weightPct, 1))}</strong> (${escapeHtml(formatCurrency(us.marketValue))}) · 盈亏 <strong class="${cls}">${escapeHtml(`${pnl >= 0 ? '+' : ''}${formatCurrency(pnl)}`)} (${escapeHtml(formatSignedPct(pnlPct))})</strong>`;
      } else {
        usPnlEl.className = 'paper-us-pnl-chip';
        usPnlEl.textContent = '🇺🇸 美股持仓 0 笔 · 占总盘 0.0% · 盈亏 —';
      }
    }

    const byAssetClass = Array.isArray(allocation.byAssetClass) ? allocation.byAssetClass : [];
    if (barEl) {
      const segments = [];
      for (const item of byAssetClass) {
        const w = Math.max(0, Number(item.weightPct) || 0);
        if (w <= 0) continue;
        const meta = ASSET_CLASS_META[item.assetClass] || ASSET_CLASS_META.us_equity;
        const title = `${meta.label}：占总盘 ${formatPct(w, 1)} (${formatCurrency(item.marketValue)}) · 盈亏 ${formatSignedPct(item.unrealizedPnlPct)}`;
        segments.push(`<div class="paper-alloc-seg paper-alloc-seg-${escapeHtml(item.assetClass)}" style="width:${Math.min(100, w).toFixed(2)}%;" title="${escapeHtml(title)}"></div>`);
      }
      if (cashPct > 0 || segments.length === 0) {
        const cw = segments.length === 0 ? 100 : Math.max(0, cashPct);
        segments.push(`<div class="paper-alloc-seg paper-alloc-seg-cash" style="width:${Math.min(100, cw).toFixed(2)}%;" title="可用现金：${escapeHtml(formatPct(cashPct, 1))} (${escapeHtml(formatCurrency(cashVal))})"></div>`);
      }
      barEl.innerHTML = segments.join('');
    }

    if (legendEl) {
      const items = [];
      for (const item of byAssetClass) {
        const meta = ASSET_CLASS_META[item.assetClass] || ASSET_CLASS_META.us_equity;
        const pnlPct = Number(item.unrealizedPnlPct) || 0;
        const pnlCls = pnlPct > 0 ? 'positive' : pnlPct < 0 ? 'negative' : 'muted';
        items.push(`<span class="paper-alloc-item"><span class="paper-alloc-dot paper-alloc-dot-${escapeHtml(item.assetClass)}"></span><span>${escapeHtml(meta.label)}</span><strong>${escapeHtml(formatPct(item.weightPct, 1))}</strong><span class="muted">${escapeHtml(formatCurrency(item.marketValue))}</span><span class="${pnlCls}">${escapeHtml(formatSignedPct(pnlPct))}</span></span>`);
      }
      items.push(`<span class="paper-alloc-item"><span class="paper-alloc-dot paper-alloc-dot-cash"></span><span>可用现金</span><strong>${escapeHtml(formatPct(cashPct, 1))}</strong><span class="muted">${escapeHtml(formatCurrency(cashVal))}</span></span>`);
      legendEl.innerHTML = items.join('');
    }

    if (usStripEl) {
      const usPositions = (Array.isArray(allPositions) ? allPositions : [])
        .filter(pos => inferAssetClass(pos.symbol, pos.market, pos.assetClass) === 'us_equity')
        .sort((a, b) => (Number(b.weightPct) || 0) - (Number(a.weightPct) || 0));
      if (usPositions.length === 0) {
        usStripEl.hidden = true;
        usStripEl.innerHTML = '';
      } else {
        usStripEl.hidden = false;
        const chips = usPositions.map(pos => {
          const mv = typeof pos.marketValue === 'number'
            ? pos.marketValue
            : (Number(pos.quantity) || 0) * (Number(pos.markPrice ?? pos.lastPrice) || 0);
          const w = typeof pos.weightPct === 'number'
            ? pos.weightPct
            : (totalEquity > 0 ? (mv / totalEquity) * 100 : 0);
          const costBasis = Number(pos.costBasis) || ((Number(pos.quantity) || 0) * (Number(pos.averageCost ?? pos.avgPrice) || 0));
          const pnl = typeof pos.unrealizedPnl === 'number' ? pos.unrealizedPnl : mv - costBasis;
          const pnlPct = typeof pos.unrealizedPnlPct === 'number'
            ? pos.unrealizedPnlPct
            : (costBasis > 0 ? (pnl / costBasis) * 100 : 0);
          const cls = pnlPct > 0 ? 'positive' : pnlPct < 0 ? 'negative' : 'neutral';
          return `<span class="paper-us-holding-pill"><strong>${escapeHtml(pos.symbol)}</strong><span class="ds-weight-tag">占比 ${escapeHtml(formatPct(w, 1))}</span><span class="ds-pnl-pct-badge ${cls}">${escapeHtml(formatSignedPct(pnlPct))}</span><span class="${cls}">${escapeHtml(`${pnl >= 0 ? '+' : ''}${formatCurrency(pnl)}`)}</span></span>`;
        });
        usStripEl.innerHTML = `<span class="paper-us-strip-label">美股持仓盈亏：</span>${chips.join('')}`;
      }
    }
  }

  function renderPaperSummary(account, options = {}) {
    const equityEl = $('paper-equity');
    const cashEl = $('paper-cash');
    const posPctEl = $('paper-position-pct');
    const realizedEl = $('paper-realized');
    const unrealizedEl = $('paper-unrealized');
    const tradesEl = $('paper-trades');
    const ddEl = $('paper-drawdown');

    if (equityEl) equityEl.textContent = formatCurrency(account.equity);
    if (cashEl) cashEl.textContent = formatCurrency(account.cash);
    if (posPctEl) {
      const equity = Number(account.equity) || 0;
      const cash = Number(account.cash) || 0;
      const posPct = equity > 0 ? Math.max(0, ((equity - cash) / equity) * 100) : 0;
      posPctEl.textContent = formatPct(posPct, 1);
    }
    if (realizedEl) {
      realizedEl.textContent = `${account.realizedPnl >= 0 ? '+' : ''}${formatCurrency(account.realizedPnl)}`;
      realizedEl.className = `kpi-value ${account.realizedPnl >= 0 ? 'positive' : 'negative'}`;
    }
    if (unrealizedEl) {
      unrealizedEl.textContent = `${account.unrealizedPnl >= 0 ? '+' : ''}${formatCurrency(account.unrealizedPnl)}`;
      unrealizedEl.className = `kpi-value ${account.unrealizedPnl >= 0 ? 'positive' : 'negative'}`;
    }
    if (tradesEl) tradesEl.textContent = String(Array.isArray(account.ledger) ? account.ledger.length : 0);
    if (ddEl) {
      ddEl.textContent = formatPct(account.maxDrawdownPct);
      ddEl.className = `kpi-value ${account.maxDrawdownPct > 10 ? 'negative' : ''}`;
    }

    if (!options.skipAllocation) {
      const computed = computePortfolioAllocationFromAccount(account);
      if (computed) {
        renderPortfolioAllocation(computed.allocation, computed.positions, state.dsStatus?.sleeves);
      }
    }
  }

  async function refreshPaperAccount() {
    const statusEl = $('paper-status');
    if (!window.MarketAuth || !window.MarketAuth.getToken()) {
      if (statusEl) statusEl.textContent = '登录后可查看或重置独立模拟盘账户。';
      return;
    }
    try {
      if (statusEl) statusEl.textContent = '正在刷新模拟盘账户…';
      const account = await apiFetch('/api/trade/paper/summary', { method: 'GET' });
      renderPaperSummary(account);
      if (statusEl) {
        statusEl.textContent = `已同步模拟盘 · 初始资金 ${formatCurrency(account.initialCapital)} · 手续费 ${account.commissionBps} bps · 滑点 ${account.slippageBps} bps`;
      }
    } catch (error) {
      if (statusEl) statusEl.textContent = `刷新模拟盘失败：${error.message}`;
    }
  }

  async function resetPaperAccount() {
    const statusEl = $('paper-status');
    setBusy(true);
    try {
      const commissionBps = Number($('param-commission').value);
      const slippageBps = Number($('param-slippage').value);
      const account = await apiFetch('/api/trade/paper/reset', {
        method: 'POST',
        body: JSON.stringify({
          initialCapital: 100000,
          commissionBps: Number.isFinite(commissionBps) ? commissionBps : 5,
          slippageBps: Number.isFinite(slippageBps) ? slippageBps : 5,
        }),
      });
      renderPaperSummary(account);
      if (statusEl) statusEl.textContent = '模拟盘账户已重置为 $100,000.00（持仓与流水已清空）。';
      void loadDualSleeveStatus(true);
    } catch (error) {
      if (statusEl) statusEl.textContent = `重置模拟盘失败：${error.message}`;
    } finally {
      setBusy(false);
    }
  }

  function readFormInputs() {
    const instruments = [...document.querySelectorAll('#symbol-checkboxes input[type="checkbox"]:checked')].map(el => ({
      symbol: el.value,
      market: el.dataset.market || 'us',
    }));
    const strategies = [...document.querySelectorAll('#strategy-checkboxes input[type="checkbox"]:checked')].map(el => el.value);

    if (instruments.length === 0) throw new Error('请至少选择一个回测标的');
    if (strategies.length === 0) throw new Error('请至少选择一个量化策略');

    return {
      instruments,
      strategies,
      rounds: Math.min(10, Math.max(2, parseInt($('param-rounds').value, 10) || 10)),
      iterations: Math.min(6, Math.max(1, parseInt($('param-iterations').value, 10) || 4)),
      stopLossPct: Number($('param-sl').value) || 5,
      takeProfitPct: Number($('param-tp').value) || 12,
      cooldownBars: Math.max(0, parseInt($('param-cooldown').value, 10) || 0),
      commissionBps: Math.max(0, Number($('param-commission').value) || 0),
      slippageBps: Math.max(0, Number($('param-slippage').value) || 0),
      fetchMarketData: Boolean($('opt-fetch-market')?.checked),
      continuous: Boolean($('loop-continuous')?.checked),
      intervalSeconds: Math.min(3600, Math.max(10, parseInt($('loop-interval')?.value, 10) || 300)),
    };
  }

  const MARKET_LABELS = {
    us: '美股',
    hk: '港股',
    a: 'A股',
    jp: '日股',
    kr: '韩股',
    eu: '欧股',
    commodity: '大宗',
    crypto: '加密',
    btc: '加密',
    index: '指数',
  };

  const symbolSearchState = {
    timer: null,
    seq: 0,
    results: [],
    activeIndex: -1,
  };

  function setSymbolSearchHint(message, tone = '') {
    const el = $('symbol-search-hint');
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'muted hint';
      return;
    }
    el.hidden = false;
    el.textContent = message;
    el.className = 'muted hint' + (tone ? ` ${tone}` : '');
  }

  function closeSymbolDropdown() {
    const dropdown = $('symbol-search-dropdown');
    const input = $('custom-symbol');
    if (dropdown) {
      dropdown.hidden = true;
      dropdown.innerHTML = '';
    }
    if (input) input.setAttribute('aria-expanded', 'false');
    symbolSearchState.results = [];
    symbolSearchState.activeIndex = -1;
  }

  function addValidatedSymbol(item) {
    if (!item || !item.symbol) return;
    const symbol = String(item.symbol).trim().toUpperCase();
    const market = String(item.market || 'us').trim().toLowerCase();
    const marketLabel = MARKET_LABELS[market] || market;
    const input = $('custom-symbol');

    const existing = [...document.querySelectorAll('#symbol-checkboxes input[type="checkbox"]')].find(
      el => el.value.toUpperCase() === symbol && (el.dataset.market || 'us') === market,
    );
    if (existing) {
      existing.checked = true;
      if (input) input.value = '';
      closeSymbolDropdown();
      updateSelectionCounts();
      setSymbolSearchHint(`已勾选标的 ${symbol}（${item.name || marketLabel}）`, 'ok');
      return;
    }

    const label = document.createElement('label');
    label.className = 'chip-check';
    label.title = item.name ? `${symbol} · ${item.name}` : symbol;
    label.innerHTML =
      `<input type="checkbox" value="${escapeHtml(symbol)}" data-market="${escapeHtml(market)}" checked>`
      + `<span>${escapeHtml(symbol)}</span>`
      + `<small>${escapeHtml(marketLabel)}</small>`
      + `<button type="button" class="chip-remove" title="删除标的 ${escapeHtml(symbol)}" aria-label="删除 ${escapeHtml(symbol)}">×</button>`;
    $('symbol-checkboxes')?.appendChild(label);
    if (input) input.value = '';
    closeSymbolDropdown();
    updateSelectionCounts();
    setSymbolSearchHint(`已添加标的 ${symbol}${item.name ? `（${item.name}）` : ''}`, 'ok');
  }

  function renderSymbolDropdown(results, query) {
    const dropdown = $('symbol-search-dropdown');
    const input = $('custom-symbol');
    if (!dropdown) return;

    symbolSearchState.results = Array.isArray(results) ? results : [];
    symbolSearchState.activeIndex = symbolSearchState.results.length > 0 ? 0 : -1;

    if (symbolSearchState.results.length === 0) {
      dropdown.innerHTML = `<li class="symbol-search-empty">未找到匹配「${escapeHtml(query)}」的股票，请尝试代码（如 NVDA、9988、600519）或中文名。</li>`;
      dropdown.hidden = false;
      if (input) input.setAttribute('aria-expanded', 'true');
      return;
    }

    dropdown.innerHTML = symbolSearchState.results.map((item, idx) => {
      const mLabel = MARKET_LABELS[item.market] || item.market;
      const activeCls = idx === symbolSearchState.activeIndex ? ' active' : '';
      return `
        <li class="symbol-search-item${activeCls}" role="option" data-index="${idx}" aria-selected="${idx === symbolSearchState.activeIndex}">
          <div class="symbol-search-item-main">
            <span class="symbol-search-item-code">${escapeHtml(item.symbol)}</span>
            <span class="symbol-search-item-name">${escapeHtml(item.name || '')}</span>
          </div>
          <div class="symbol-search-item-meta">
            <span>${escapeHtml(item.exchange || '')}</span>
            <span class="symbol-search-market-tag">${escapeHtml(mLabel)}</span>
          </div>
        </li>
      `;
    }).join('');
    dropdown.hidden = false;
    if (input) input.setAttribute('aria-expanded', 'true');
  }

  function updateDropdownActiveItem() {
    const dropdown = $('symbol-search-dropdown');
    if (!dropdown) return;
    dropdown.querySelectorAll('.symbol-search-item').forEach((el, idx) => {
      const active = idx === symbolSearchState.activeIndex;
      el.classList.toggle('active', active);
      el.setAttribute('aria-selected', String(active));
      if (active) el.scrollIntoView({ block: 'nearest' });
    });
  }

  async function searchSymbols(query, autoSelectIfExact = false) {
    const q = (query || '').trim();
    if (!q) {
      closeSymbolDropdown();
      setSymbolSearchHint('');
      return;
    }
    const seq = ++symbolSearchState.seq;
    setSymbolSearchHint(`正在搜索「${q}」…`);
    try {
      const data = await apiFetch(`/api/trade/market/search?q=${encodeURIComponent(q)}`, { method: 'GET' });
      if (seq !== symbolSearchState.seq) return;
      const results = Array.isArray(data?.results) ? data.results : [];
      if (autoSelectIfExact && results.length === 1) {
        addValidatedSymbol(results[0]);
        return;
      }
      renderSymbolDropdown(results, q);
      if (results.length > 0) {
        setSymbolSearchHint(`找到 ${results.length} 个匹配标的，请从下拉列表中点击或按回车选择`);
      } else {
        setSymbolSearchHint(`未找到匹配「${q}」的有效标的，不会添加无效代码`, 'error');
      }
    } catch (error) {
      if (seq !== symbolSearchState.seq) return;
      closeSymbolDropdown();
      setSymbolSearchHint(`搜索失败：${error.message}`, 'error');
    }
  }

  function handleSymbolSearchAction() {
    const input = $('custom-symbol');
    const q = (input?.value || '').trim();
    if (!q) {
      setSymbolSearchHint('请输入股票代码或中文名称进行搜索（如 NVDA、腾讯、9988）', 'error');
      input?.focus();
      return;
    }
    if (symbolSearchState.results.length > 0 && symbolSearchState.activeIndex >= 0) {
      addValidatedSymbol(symbolSearchState.results[symbolSearchState.activeIndex]);
      return;
    }
    searchSymbols(q, false);
  }

  function computeCompositeScore(cell) {
    return (
      cell.avgSharpe * 0.4
      + cell.avgReturnPct * 0.3
      + (cell.avgWinRatePct / 20) * 0.2
      - cell.worstMaxDrawdownPct * 0.1
    );
  }

  function aggregateRegressionResults(results) {
    const grouped = new Map();
    for (const row of results || []) {
      const key = `${row.market}:${row.symbol}::${row.strategy}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(row);
    }

    const matrix = [];
    for (const rows of grouped.values()) {
      const first = rows[0];
      const avg = fn => rows.reduce((s, r) => s + fn(r), 0) / rows.length;
      const cell = {
        symbol: first.symbol,
        market: first.market,
        strategy: first.strategy,
        rounds: rows.length,
        avgReturnPct: avg(r => r.metrics.returnPct),
        avgAlphaPct: avg(r => r.metrics.alphaPct),
        avgSharpe: avg(r => r.metrics.sharpe),
        avgWinRatePct: avg(r => r.metrics.winRatePct),
        worstMaxDrawdownPct: Math.max(...rows.map(r => r.metrics.maxDrawdownPct)),
        totalTrades: rows.reduce((s, r) => s + r.metrics.paperTrades, 0),
        dataSource: first.dataSource,
        roundDetails: rows,
      };
      cell.compositeScore = computeCompositeScore(cell);
      matrix.push(cell);
    }

    const bestStrategyBySymbol = {};
    for (const cell of matrix) {
      const current = bestStrategyBySymbol[cell.symbol];
      if (!current || cell.compositeScore > current.compositeScore) {
        bestStrategyBySymbol[cell.symbol] = cell;
      }
    }

    return { matrix, bestStrategyBySymbol };
  }

  function heatmapStyle(value, metricKey) {
    const cfg = METRIC_CONFIG[metricKey] || METRIC_CONFIG.avgReturnPct;
    if (typeof value !== 'number' || !Number.isFinite(value)) return '';
    const diff = cfg.invert ? (cfg.neutral - value) : (value - cfg.neutral);
    const intensity = Math.min(0.32, Math.max(0.05, Math.abs(diff) / cfg.scale * 0.28));
    if (diff >= 0) {
      return `background: rgba(75, 217, 172, ${intensity.toFixed(3)});`;
    }
    return `background: rgba(255, 124, 139, ${intensity.toFixed(3)});`;
  }

  function renderMatrix() {
    const wrap = $('matrix-table-wrap');
    if (!wrap) return;
    if (!state.matrix.length) {
      wrap.innerHTML = '<div class="empty-state">暂无矩阵数据。</div>';
      return;
    }

    const symbolsOrder = [];
    const symbolMeta = new Map();
    const strategiesOrder = [];
    const cellMap = new Map();

    for (const cell of state.matrix) {
      if (!symbolMeta.has(cell.symbol)) {
        symbolsOrder.push(cell.symbol);
        symbolMeta.set(cell.symbol, { market: cell.market, dataSource: cell.dataSource });
      }
      if (!strategiesOrder.includes(cell.strategy)) {
        strategiesOrder.push(cell.strategy);
      }
      cellMap.set(`${cell.symbol}::${cell.strategy}`, cell);
    }

    const metricKey = state.activeMetric;
    const cfg = METRIC_CONFIG[metricKey] || METRIC_CONFIG.avgReturnPct;

    let html = '<table class="matrix-table"><thead><tr><th>标的 / 数据源</th>';
    for (const strategy of strategiesOrder) {
      const label = STRATEGY_LABELS[strategy] || strategy;
      html += `<th>${escapeHtml(strategy)}<div class="muted" style="font-size:11px;font-weight:400">${escapeHtml(label)}</div></th>`;
    }
    html += '</tr></thead><tbody>';

    for (const symbol of symbolsOrder) {
      const meta = symbolMeta.get(symbol);
      const bestForSym = state.bestStrategyBySymbol[symbol]?.strategy;
      const sourceLabel = meta.dataSource === 'fetched' ? '历史行情' : meta.dataSource === 'provided' ? '自定义K线' : '模拟K线';
      html += `<tr><td class="symbol-col"><div>${escapeHtml(symbol)}</div><div class="symbol-meta"><span>${escapeHtml(meta.market.toUpperCase())}</span><span class="source-tag ${escapeHtml(meta.dataSource)}">${escapeHtml(sourceLabel)}</span></div></td>`;

      for (const strategy of strategiesOrder) {
        const key = `${symbol}::${strategy}`;
        const cell = cellMap.get(key);
        if (!cell) {
          html += '<td class="matrix-cell muted">—</td>';
          continue;
        }
        const value = cell[metricKey];
        const isBest = bestForSym === strategy;
        const isSelected = state.selectedCellKey === key;
        const primaryColor = cfg.invert
          ? (value <= cfg.neutral ? 'positive' : 'negative')
          : (value >= cfg.neutral ? 'positive' : 'negative');

        html += `<td class="matrix-cell${isSelected ? ' selected' : ''}" data-cell-key="${escapeHtml(key)}" style="${heatmapStyle(value, metricKey)}" tabindex="0" role="button" aria-label="查看 ${escapeHtml(symbol)} ${escapeHtml(strategy)} 详情">
          <div class="cell-top">
            <span class="cell-primary ${primaryColor}">${escapeHtml(cfg.format(value))}</span>
            ${isBest ? '<span class="best-badge">🏆 Best</span>' : ''}
          </div>
          <div class="cell-sub">
            <span>胜率 ${escapeHtml(formatPct(cell.avgWinRatePct, 1))}</span>
            <span>回撤 ${escapeHtml(formatPct(cell.worstMaxDrawdownPct, 1))}</span>
            <span>${escapeHtml(String(cell.totalTrades))}笔</span>
          </div>
        </td>`;
      }
      html += '</tr>';
    }
    html += '</tbody></table>';
    wrap.innerHTML = html;

    wrap.querySelectorAll('.matrix-cell[data-cell-key]').forEach(td => {
      const open = () => {
        const key = td.dataset.cellKey;
        const cell = cellMap.get(key);
        if (cell) openCellDrawer(key, cell);
      };
      td.addEventListener('click', open);
      td.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      });
    });
  }

  function openCellDrawer(key, cell) {
    state.selectedCellKey = key;
    renderMatrix();

    const drawer = $('cell-detail-drawer');
    const title = $('drawer-title');
    const subtitle = $('drawer-subtitle');
    const content = $('drawer-content');
    if (!drawer || !content) return;

    drawer.hidden = false;
    if (title) {
      title.textContent = `${cell.symbol} × ${cell.strategy} (${STRATEGY_LABELS[cell.strategy] || cell.strategy})`;
    }
    if (subtitle) {
      subtitle.textContent = `均值收益 ${formatSignedPct(cell.avgReturnPct)} · Alpha ${formatSignedPct(cell.avgAlphaPct)} · Sharpe ${formatNum(cell.avgSharpe, 2)} · 胜率 ${formatPct(cell.avgWinRatePct)} · 最大回撤 ${formatPct(cell.worstMaxDrawdownPct)} · 综合分 ${formatNum(cell.compositeScore, 3)}`;
    }

    const rounds = Array.isArray(cell.roundDetails) ? cell.roundDetails : [];
    if (!rounds.length) {
      content.innerHTML = '<p class="muted">当前单元格未包含逐轮明细。</p>';
      return;
    }

    let roundsHtml = '<div><div class="drawer-subhead">Walk-Forward 逐轮回测明细</div><div class="table-wrap"><table><thead><tr><th>轮次</th><th>测试区间</th><th>策略收益</th><th>基准收益</th><th>Alpha</th><th>Sharpe</th><th>胜率</th><th>最大回撤</th><th>成交笔数</th></tr></thead><tbody>';
    const ledgerRows = [];
    for (const r of rounds) {
      const m = r.metrics;
      roundsHtml += `<tr>
        <td>#${escapeHtml(String(r.round))}</td>
        <td>${escapeHtml(formatDate(r.testStartTime))} ~ ${escapeHtml(formatDate(r.testEndTime))}</td>
        <td class="${m.returnPct >= 0 ? 'positive' : 'negative'}">${escapeHtml(formatSignedPct(m.returnPct))}</td>
        <td class="${m.benchmarkReturnPct >= 0 ? 'positive' : 'negative'}">${escapeHtml(formatSignedPct(m.benchmarkReturnPct))}</td>
        <td class="${m.alphaPct >= 0 ? 'positive' : 'negative'}">${escapeHtml(formatSignedPct(m.alphaPct))}</td>
        <td>${escapeHtml(formatNum(m.sharpe, 2))}</td>
        <td>${escapeHtml(formatPct(m.winRatePct, 1))}</td>
        <td>${escapeHtml(formatPct(m.maxDrawdownPct, 2))}</td>
        <td>${escapeHtml(String(m.paperTrades))}</td>
      </tr>`;
      for (const trade of (r.ledger || [])) {
        ledgerRows.push({ round: r.round, trade });
      }
    }
    roundsHtml += '</tbody></table></div></div>';

    let ledgerHtml = `<div><div class="drawer-subhead">模拟盘成交账本 (共 ${ledgerRows.length} 笔，最多展示前 50 笔)</div>`;
    if (!ledgerRows.length) {
      ledgerHtml += '<p class="muted">该策略在所选区间内无触发成交。</p></div>';
    } else {
      ledgerHtml += '<div class="table-wrap"><table><thead><tr><th>轮次</th><th>日期</th><th>方向</th><th>数量</th><th>参考价</th><th>成交价</th><th>手续费</th><th>已实现盈亏</th><th>盈亏程度</th><th>触发原因</th></tr></thead><tbody>';
      for (const { round, trade } of ledgerRows.slice(0, 50)) {
        const pnlPct = computeTradeRealizedPnlPct(trade);
        const pctCls = pnlPct == null ? 'neutral' : pnlPct > 0 ? 'positive' : pnlPct < 0 ? 'negative' : 'neutral';
        ledgerHtml += `<tr>
          <td>#${escapeHtml(String(round))}</td>
          <td>${escapeHtml(formatDate(trade.timestamp))}</td>
          <td class="${trade.side === 'buy' ? 'positive' : 'negative'}">${escapeHtml(trade.side.toUpperCase())}</td>
          <td>${escapeHtml(formatNum(trade.quantity, 4))}</td>
          <td>${escapeHtml(formatNum(trade.referencePrice, 2))}</td>
          <td>${escapeHtml(formatNum(trade.fillPrice, 2))}</td>
          <td>${escapeHtml(formatNum(trade.commission, 2))}</td>
          <td class="${trade.realizedPnl >= 0 ? 'positive' : 'negative'}">${trade.side === 'sell' ? escapeHtml(formatSignedNum(trade.realizedPnl, 2)) : '—'}</td>
          <td>${trade.side === 'sell' && pnlPct != null ? `<span class="ds-pnl-pct-badge ${pctCls}">${escapeHtml(formatSignedPct(pnlPct))}</span>` : '<span class="muted">—</span>'}</td>
          <td>${escapeHtml(trade.reason)}</td>
        </tr>`;
      }
      ledgerHtml += '</tbody></table></div></div>';
    }

    content.innerHTML = roundsHtml + ledgerHtml;
  }

  function applyParamsToForm(params, label) {
    if (!params) return;
    $('param-sl').value = String(params.stopLossPct);
    $('param-tp').value = String(params.takeProfitPct);
    $('param-cooldown').value = String(params.cooldownBars);
    setStatus(`已采用参数组合【${label || '最优参数'}】：SL ${params.stopLossPct}% / TP ${params.takeProfitPct}% / Cooldown ${params.cooldownBars} 根K线`, 'success');
  }

  function renderLoopTable(report) {
    const wrap = $('loop-table-wrap');
    const applyBestBtn = $('btn-apply-best');
    if (!wrap) return;
    if (!report || !Array.isArray(report.iterations) || !report.iterations.length) {
      wrap.innerHTML = '<div class="empty-state">暂无 Loop 寻优结果。</div>';
      if (applyBestBtn) applyBestBtn.hidden = true;
      return;
    }

    if (applyBestBtn && report.bestIteration) {
      applyBestBtn.hidden = false;
      applyBestBtn.onclick = () => applyParamsToForm(report.bestIteration.params, report.bestIteration.label);
    }

    let html = '<table class="loop-table"><thead><tr><th>迭代</th><th>风控参数 (SL / TP / Cooldown)</th><th>平均收益 (vs 基线)</th><th>Sharpe (vs 基线)</th><th>平均胜率 (vs 基线)</th><th>最差最大回撤 (vs 基线)</th><th>综合评分</th><th>操作</th></tr></thead><tbody>';

    for (const iter of report.iterations) {
      const isBaseline = iter.iteration === 1;
      const badge = iter.isBest
        ? '<span class="best-badge">🏆 最优参数组合</span>'
        : isBaseline
          ? '<span class="source-tag">Baseline</span>'
          : '';

      const deltaHtml = (val, fmt, invert = false) => {
        if (isBaseline) return '<span class="delta-tag muted">基线</span>';
        const good = invert ? val <= 0 : val >= 0;
        return `<span class="delta-tag ${good ? 'positive' : 'negative'}">${escapeHtml(fmt(val))}</span>`;
      };

      html += `<tr class="${iter.isBest ? 'best-row' : ''}">
        <td><strong>#${escapeHtml(String(iter.iteration))} ${escapeHtml(iter.label)}</strong><div>${badge}</div></td>
        <td>
          <span class="param-pill">SL ${escapeHtml(String(iter.params.stopLossPct))}%</span>
          <span class="param-pill">TP ${escapeHtml(String(iter.params.takeProfitPct))}%</span>
          <span class="param-pill">CD ${escapeHtml(String(iter.params.cooldownBars))}</span>
        </td>
        <td class="${iter.avgReturnPct >= 0 ? 'positive' : 'negative'}"><strong>${escapeHtml(formatSignedPct(iter.avgReturnPct))}</strong>${deltaHtml(iter.returnDeltaPct, formatSignedPct)}</td>
        <td><strong>${escapeHtml(formatNum(iter.avgSharpe, 3))}</strong>${deltaHtml(iter.sharpeDelta, v => formatSignedNum(v, 3))}</td>
        <td><strong>${escapeHtml(formatPct(iter.avgWinRatePct))}</strong>${deltaHtml(iter.winRateDeltaPct, formatSignedPct)}</td>
        <td><strong>${escapeHtml(formatPct(iter.worstMaxDrawdownPct))}</strong>${deltaHtml(iter.drawdownDeltaPct, formatSignedPct, true)}</td>
        <td><strong>${escapeHtml(formatNum(iter.compositeScore, 3))}</strong></td>
        <td><button type="button" class="${iter.isBest ? 'primary' : 'secondary'}" data-apply-iter="${escapeHtml(String(iter.iteration))}">${iter.isBest ? '采用此最优参数' : '填入参数'}</button></td>
      </tr>`;
    }

    html += '</tbody></table>';
    wrap.innerHTML = html;

    wrap.querySelectorAll('button[data-apply-iter]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.applyIter);
        const found = report.iterations.find(item => item.iteration === idx);
        if (found) applyParamsToForm(found.params, found.label);
      });
    });
  }

  async function runRegression() {
    let inputs;
    try {
      inputs = readFormInputs();
    } catch (error) {
      setStatus(error.message, 'error');
      return;
    }

    setBusy(true);
    setStatus(`正在运行 ${inputs.instruments.length} 标的 × ${inputs.strategies.length} 策略 × ${inputs.rounds} 轮回测…`, 'running');
    renderWarnings([]);
    const drawer = $('cell-detail-drawer');
    if (drawer) drawer.hidden = true;
    state.selectedCellKey = null;

    try {
      const report = await apiFetch('/api/trade/quant/regression', {
        method: 'POST',
        body: JSON.stringify({
          rounds: inputs.rounds,
          symbols: inputs.instruments,
          strategies: inputs.strategies,
          commissionBps: inputs.commissionBps,
          slippageBps: inputs.slippageBps,
          stopLossPct: inputs.stopLossPct,
          takeProfitPct: inputs.takeProfitPct,
          cooldownBars: inputs.cooldownBars,
          fetchMarketData: inputs.fetchMarketData,
        }),
      });

      const { matrix, bestStrategyBySymbol } = aggregateRegressionResults(report.results);
      state.matrix = matrix;
      state.bestStrategyBySymbol = bestStrategyBySymbol;
      renderMatrix();
      renderWarnings(report.warnings);

      const badge = $('last-run-badge');
      if (badge) {
        badge.textContent = `单次回测完成 · ${matrix.length} 组合 · ${report.rounds} 轮`;
      }
      setStatus(`回测完成：共评估 ${report.results.length} 个 Walk-Forward 切片（SL ${inputs.stopLossPct}% / TP ${inputs.takeProfitPct}% / CD ${inputs.cooldownBars}）`, 'success');
    } catch (error) {
      setStatus(`回测失败：${error.message}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  function stopLoopPolling() {
    if (state.bgPollTimer !== null) {
      clearInterval(state.bgPollTimer);
      state.bgPollTimer = null;
    }
  }

  function renderBackgroundLoopJob(job) {
    state.bgLoopJob = job || null;
    syncLoopActionButtons();

    const banner = $('bg-loop-banner');
    const textEl = $('bg-loop-text');
    const nextRunEl = $('bg-loop-next-run');
    const metaEl = $('bg-loop-meta');
    const progressEl = $('bg-loop-progress-bar');
    const trackEl = progressEl?.parentElement;

    if (!job) {
      if (banner) banner.hidden = true;
      return;
    }

    if (banner) {
      banner.hidden = false;
      banner.dataset.state = job.status;
    }

    const total = Math.max(1, Number(job.totalIterations) || 1);
    const current = Math.min(total, Math.max(0, Number(job.currentIteration) || 0));
    const pct = job.status === 'scheduled' || job.status === 'completed'
      ? 100
      : Math.round((current / total) * 100);

    if (progressEl) progressEl.style.width = `${pct}%`;
    if (trackEl) trackEl.setAttribute('aria-valuenow', String(pct));

    const cycleCount = Number(job.cycleCount) || 1;
    if (textEl) {
      if (job.status === 'running') {
        textEl.textContent = `● 后台运行中（第 ${current}/${total} 轮 · 第 ${cycleCount} 次自循环 · 切换页面不会中断）`;
      } else if (job.status === 'scheduled') {
        textEl.textContent = `● 后台持续自循环等待中（已完成第 ${cycleCount} 次自循环 · 切换页面不会中断）`;
      } else if (job.status === 'completed') {
        textEl.textContent = `✓ 后台已完成（${formatClockTime(job.completedAt || job.updatedAt)}）`;
      } else if (job.status === 'stopped') {
        textEl.textContent = `⏹ 后台循环已停止（${formatClockTime(job.completedAt || job.updatedAt)}）`;
      } else {
        textEl.textContent = `✕ 后台寻优失败：${job.error || '未知错误'}`;
      }
    }

    if (nextRunEl) {
      if (job.status === 'scheduled' && job.nextRunAt) {
        nextRunEl.hidden = false;
        nextRunEl.textContent = `下次自动循环时间：${formatClockTime(job.nextRunAt)}`;
      } else if (job.status === 'running' && job.continuous) {
        nextRunEl.hidden = false;
        nextRunEl.textContent = `自循环间隔：每 ${Math.round((job.intervalSeconds || 300) / 60)} 分钟`;
      } else {
        nextRunEl.hidden = true;
        nextRunEl.textContent = '';
      }
    }

    if (metaEl) {
      if (job.bestIteration) {
        metaEl.hidden = false;
        metaEl.textContent = `当前最优：#${job.bestIteration.iteration} ${job.bestIteration.label} (Score ${formatNum(job.bestIteration.compositeScore, 3)})`;
      } else {
        metaEl.hidden = true;
        metaEl.textContent = '';
      }
    }

    if (Array.isArray(job.iterations) && job.iterations.length > 0) {
      state.loopReport = job;
      renderLoopTable(job);
    }

    if (Array.isArray(job.bestMatrix) && job.bestMatrix.length > 0) {
      state.matrix = job.bestMatrix;
      state.bestStrategyBySymbol = job.bestStrategyBySymbol || {};
      renderMatrix();
    }

    if (Array.isArray(job.warnings) && job.warnings.length > 0) {
      renderWarnings(job.warnings);
    }

    const best = job.bestIteration;
    const badge = $('last-run-badge');
    if (badge && best) {
      badge.textContent = `Loop 最优：#${best.iteration} ${best.label} (Score ${formatNum(best.compositeScore, 3)})`;
    }

    if (job.status === 'running') {
      setStatus(`后台 Loop 寻优运行中：已完成 ${current}/${total} 轮（第 ${cycleCount} 次自循环，切换页面不会中断）`, 'running');
    } else if (job.status === 'scheduled') {
      setStatus(
        `第 ${cycleCount} 次后台 Loop 已完成，下次自动循环时间 ${formatClockTime(job.nextRunAt)}`,
        'success',
      );
    } else if (job.status === 'completed') {
      setStatus(
        best
          ? `后台 Loop 寻优完成：最优组合为 #${best.iteration} ${best.label}（SL ${best.params.stopLossPct}% / TP ${best.params.takeProfitPct}% / CD ${best.params.cooldownBars}，综合分 ${formatNum(best.compositeScore, 3)}）`
          : '后台 Loop 寻优已完成。',
        'success',
      );
    } else if (job.status === 'stopped') {
      setStatus('后台 Loop 寻优已停止，当前已保留最新一轮最优结果。');
    } else if (job.status === 'failed') {
      setStatus(`后台 Loop 寻优失败：${job.error || '未知错误'}`, 'error');
    }
  }

  async function pollLoopJobStatus() {
    if (state.bgPollInFlight) return;
    if (!window.MarketAuth || !window.MarketAuth.getToken()) {
      stopLoopPolling();
      return;
    }
    state.bgPollInFlight = true;
    try {
      const data = await apiFetch('/api/trade/quant/loop/status', { method: 'GET' });
      const job = data.activeJob || data.latestJob || null;
      if (!job) {
        stopLoopPolling();
        return;
      }
      renderBackgroundLoopJob(job);
      if (isJobActive(job)) {
        startLoopPolling();
      } else {
        stopLoopPolling();
      }
    } catch {
      // Keep polling silently on transient network hiccup while authenticated.
    } finally {
      state.bgPollInFlight = false;
    }
  }

  function startLoopPolling() {
    if (state.bgPollTimer !== null) return;
    state.bgPollTimer = setInterval(() => {
      void pollLoopJobStatus();
    }, 2000);
  }

  async function restoreBackgroundLoopStatus() {
    if (!window.MarketAuth || !window.MarketAuth.getToken()) {
      stopLoopPolling();
      return;
    }
    await pollLoopJobStatus();
  }

  async function runLoopOptimization() {
    let inputs;
    try {
      inputs = readFormInputs();
    } catch (error) {
      setStatus(error.message, 'error');
      return;
    }

    setStatus('正在提交后台 Loop 寻优任务…', 'running');
    renderWarnings([]);
    const drawer = $('cell-detail-drawer');
    if (drawer) drawer.hidden = true;
    state.selectedCellKey = null;

    const runLoopBtn = $('btn-run-loop');
    if (runLoopBtn) runLoopBtn.disabled = true;

    try {
      const data = await apiFetch('/api/trade/quant/loop/start', {
        method: 'POST',
        body: JSON.stringify({
          rounds: inputs.rounds,
          iterations: inputs.iterations,
          instruments: inputs.instruments,
          strategies: inputs.strategies,
          commissionBps: inputs.commissionBps,
          slippageBps: inputs.slippageBps,
          fetchMarketData: inputs.fetchMarketData,
          continuous: inputs.continuous,
          intervalSeconds: inputs.intervalSeconds,
        }),
      });

      if (data?.job) {
        renderBackgroundLoopJob(data.job);
        if (isJobActive(data.job)) {
          startLoopPolling();
        }
      }
    } catch (error) {
      syncLoopActionButtons();
      setStatus(`启动后台 Loop 寻优失败：${error.message}`, 'error');
    }
  }

  async function stopLoopOptimization() {
    const stopBtn = $('stop-loop-btn');
    if (stopBtn) stopBtn.disabled = true;
    setStatus('正在停止后台 Loop 循环…', 'running');
    try {
      const data = await apiFetch('/api/trade/quant/loop/stop', {
        method: 'POST',
      });
      stopLoopPolling();
      if (data?.job) {
        renderBackgroundLoopJob(data.job);
      } else {
        state.bgLoopJob = null;
        syncLoopActionButtons();
        setStatus('后台 Loop 循环已停止。');
      }
    } catch (error) {
      syncLoopActionButtons();
      setStatus(`停止后台 Loop 失败：${error.message}`, 'error');
    }
  }

  /* ========================================================================
   * Dual-Sleeve Isolated Paper Trading Console (Long-Term + Short-Term)
   * ======================================================================== */

  function formatActionTimestamp(value) {
    if (value == null || value === '') return '—';
    let d;
    if (typeof value === 'number' && Number.isFinite(value)) {
      d = new Date(value > 1e12 ? value : value * 1000);
    } else {
      d = new Date(value);
    }
    if (Number.isNaN(d.getTime())) return String(value);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatBudgetPct(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const pct = value <= 1 ? value * 100 : value;
    return `${Math.round(pct)}%`;
  }

  function formatMacroRegimeLabel(macroRegime) {
    if (!macroRegime) return '—';
    if (typeof macroRegime === 'string') return macroRegime;
    if (typeof macroRegime === 'object') {
      const label = macroRegime.label || macroRegime.regime || macroRegime.state || macroRegime.name;
      const score = typeof macroRegime.score === 'number' ? ` (${formatNum(macroRegime.score, 1)})` : '';
      return label ? `${label}${score}` : JSON.stringify(macroRegime);
    }
    return String(macroRegime);
  }

  function setDsStatus(message, tone = '') {
    const el = $('ds-status-text');
    if (!el) return;
    el.textContent = message;
    el.className = 'run-status' + (tone ? ` ${tone}` : '');
  }

  function renderDsWarnings(warnings) {
    const box = $('ds-warnings');
    if (!box) return;
    if (!Array.isArray(warnings) || warnings.length === 0) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = `<strong>⚠️ 模拟盘提示 (${warnings.length})</strong><ul>${warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`;
  }

  function syncDsButtons() {
    const running = Boolean(state.dsStatus?.running);
    const busy = state.dsBusy;
    const runBtn = $('btn-ds-run');
    const startBtn = $('btn-ds-auto-start');
    const stopBtn = $('btn-ds-auto-stop');
    const intervalSel = $('ds-auto-interval');
    const submitBtn = $('btn-ds-order-submit');

    if (runBtn) runBtn.disabled = busy;
    if (startBtn) startBtn.disabled = busy || running;
    if (stopBtn) stopBtn.disabled = busy || !running;
    if (intervalSel) intervalSel.disabled = busy || running;
    const longSel = $('ds-long-interval');
    if (longSel) longSel.disabled = busy || running;
    if (submitBtn) submitBtn.disabled = busy;
  }

  function setDsBusy(busy) {
    state.dsBusy = busy;
    syncDsButtons();
  }

  function stopDsPolling() {
    if (state.dsPollTimer !== null) {
      clearInterval(state.dsPollTimer);
      state.dsPollTimer = null;
    }
  }

  function startDsPolling() {
    if (state.dsPollTimer !== null) return;
    state.dsPollTimer = setInterval(() => {
      void loadDualSleeveStatus(true);
    }, 15000);
  }

  const COMMODITY_SYMBOLS = new Set([
    'GC=F', 'SI=F', 'CL=F', 'HG=F',
    'GLD', 'SLV', 'USO', 'CPER', 'URA', 'DBC', 'XLE', 'UNG', 'PPLT', 'PALL',
  ]);
  const BOND_CASH_SYMBOLS = new Set(['SGOV', 'TLT', 'SHY', 'IEF', 'BIL', 'BND', 'TIP']);
  const ASSET_CLASS_META = {
    us_equity: { label: '美股', cls: 'ds-asset-us_equity' },
    commodity: { label: '大宗商品', cls: 'ds-asset-commodity' },
    hk_equity: { label: '港股', cls: 'ds-asset-hk_equity' },
    crypto: { label: '加密', cls: 'ds-asset-crypto' },
    bond_cash: { label: '美债', cls: 'ds-asset-bond_cash' },
  };

  function inferAssetClass(symbol, market, explicitAssetClass) {
    if (explicitAssetClass && ASSET_CLASS_META[explicitAssetClass]) {
      return explicitAssetClass;
    }
    const upper = String(symbol || '').trim().toUpperCase();
    const base = upper.replace(/\.(US|HK|SS|SZ)$/i, '');
    const mkt = String(market || '').trim().toLowerCase();
    if (mkt === 'commodity' || upper.endsWith('=F') || COMMODITY_SYMBOLS.has(upper) || COMMODITY_SYMBOLS.has(base)) {
      return 'commodity';
    }
    if (BOND_CASH_SYMBOLS.has(upper) || BOND_CASH_SYMBOLS.has(base)) {
      return 'bond_cash';
    }
    if (mkt === 'crypto' || mkt === 'btc' || upper.endsWith('-USD') || /^(BTC|ETH|SOL|XRP|DOGE)/.test(base)) {
      return 'crypto';
    }
    if (mkt === 'hk' || upper.endsWith('.HK')) {
      return 'hk_equity';
    }
    return 'us_equity';
  }

  function renderAssetClassBadge(symbol, market, explicitAssetClass) {
    const clsKey = inferAssetClass(symbol, market, explicitAssetClass);
    const meta = ASSET_CLASS_META[clsKey] || ASSET_CLASS_META.us_equity;
    return `<span class="ds-asset-badge ${meta.cls}">${escapeHtml(meta.label)}</span>`;
  }

  function parseTimestampMs(value) {
    if (value == null || value === '') return 0;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value > 1e12 ? value : value * 1000;
    }
    const ms = Date.parse(String(value));
    return Number.isFinite(ms) ? ms : 0;
  }

  function formatHistoryTimestamp(value) {
    const ms = parseTimestampMs(value);
    if (!ms) return value ? String(value) : '—';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '—';
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatQty(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return Number(value.toFixed(4)).toString();
  }

  function computeTradeRealizedPnlPct(trade) {
    if (!trade || typeof trade !== 'object') return null;
    const side = String(trade.side || trade.action || '').trim().toLowerCase();
    if (side !== 'sell') return null;
    if (typeof trade.realizedPnlPct === 'number' && Number.isFinite(trade.realizedPnlPct)) {
      return trade.realizedPnlPct;
    }
    const qty = Number(trade.quantity);
    const fillPrice = Number(trade.fillPrice ?? trade.price ?? trade.referencePrice);
    const commission = Number(trade.commission) || 0;
    const realizedPnl = Number(trade.realizedPnl);
    if (!Number.isFinite(qty) || !Number.isFinite(fillPrice) || !Number.isFinite(realizedPnl)) {
      return null;
    }
    const inferredCost = qty * fillPrice - commission - realizedPnl;
    if (!Number.isFinite(inferredCost) || inferredCost <= 1e-9) return 0;
    return (realizedPnl / inferredCost) * 100;
  }

  function renderSleevePositionsTable(containerId, positions, emptyText, totalEquity = 0) {
    const container = $(containerId);
    if (!container) return;
    const list = Array.isArray(positions) ? positions : [];
    if (list.length === 0) {
      container.innerHTML = `<div class="ds-empty">${escapeHtml(emptyText)}</div>`;
      return;
    }

    let html = '<table class="ds-positions-table"><thead><tr><th>标的</th><th>持仓占比</th><th>数量</th><th>成本价</th><th>现价</th><th>浮盈亏 / 程度</th><th>SL / TP</th><th>策略理由</th></tr></thead><tbody>';
    for (const pos of list) {
      const assetBadge = renderAssetClassBadge(pos.symbol, pos.market, pos.assetClass);
      const avgPrice = pos.averageCost ?? pos.avgPrice;
      const lastPrice = pos.markPrice ?? pos.lastPrice;
      const marketValue = typeof pos.marketValue === 'number'
        ? pos.marketValue
        : (Number(pos.quantity) || 0) * (Number(lastPrice) || 0);
      const costBasis = Number(pos.costBasis) || ((Number(pos.quantity) || 0) * (Number(avgPrice) || 0));
      const weightPct = typeof pos.weightPct === 'number' && Number.isFinite(pos.weightPct)
        ? pos.weightPct
        : (totalEquity > 0 ? (marketValue / totalEquity) * 100 : null);
      const pnl = typeof pos.unrealizedPnl === 'number' ? pos.unrealizedPnl : (marketValue - costBasis);
      const pnlPct = typeof pos.unrealizedPnlPct === 'number'
        ? pos.unrealizedPnlPct
        : (costBasis > 0 ? (pnl / costBasis) * 100 : null);
      const pnlClass = (pnlPct != null ? pnlPct : (pnl ?? 0)) >= 0 ? 'positive' : 'negative';
      const pnlBadgeCls = pnlPct == null ? 'neutral' : pnlPct > 0 ? 'positive' : pnlPct < 0 ? 'negative' : 'neutral';
      const pnlText = pnlPct != null
        ? `<span class="ds-pnl-pct-badge ${pnlBadgeCls}">${escapeHtml(formatSignedPct(pnlPct))}</span>${pnl != null ? `<div class="ds-sub-num">${escapeHtml(`${pnl >= 0 ? '+' : ''}${formatCurrency(pnl)}`)}</div>` : ''}`
        : (pnl != null ? `<strong>${escapeHtml(`${pnl >= 0 ? '+' : ''}${formatCurrency(pnl)}`)}</strong>` : '—');
      const slText = typeof pos.stopLossPct === 'number' ? `-${formatNum(pos.stopLossPct, 1)}%` : '—';
      const tpText = typeof pos.takeProfitPct === 'number' ? `+${formatNum(pos.takeProfitPct, 1)}%` : '—';
      const reasonText = pos.lastSignalReason || pos.reason || '—';
      const weightFill = weightPct != null ? Math.min(100, Math.max(0, weightPct)) : 0;

      html += `<tr>
        <td>
          <div class="ds-sym-code">${escapeHtml(pos.symbol)}</div>
          <div class="ds-sym-meta-row">${assetBadge}</div>
        </td>
        <td class="ds-weight-cell">
          <strong>${weightPct != null ? escapeHtml(formatPct(weightPct, 1)) : '—'}</strong>
          <div class="ds-sub-num muted">${escapeHtml(formatCurrency(marketValue))}</div>
          ${weightPct != null ? `<div class="ds-weight-bar" title="占整个模拟盘 ${escapeHtml(formatPct(weightPct, 2))}"><div class="ds-weight-bar-fill" style="width:${weightFill.toFixed(1)}%;"></div></div>` : ''}
        </td>
        <td>${escapeHtml(formatQty(pos.quantity))}</td>
        <td>${escapeHtml(formatNum(avgPrice, 2))}</td>
        <td>${escapeHtml(formatNum(lastPrice, 2))}</td>
        <td class="${pnlClass}">${pnlText}</td>
        <td class="ds-sltp-cell"><span class="negative">${escapeHtml(slText)}</span> / <span class="positive">${escapeHtml(tpText)}</span></td>
        <td class="ds-reason-cell" title="${escapeHtml(reasonText)}">${escapeHtml(reasonText)}</td>
      </tr>`;
    }
    html += '</tbody></table>';
    container.innerHTML = html;
  }

  function renderDiscoveryRadar(candidates) {
    const bodyEl = $('ds-discovery-body');
    const metaEl = $('ds-discovery-meta');
    if (!bodyEl) return;

    const list = Array.isArray(candidates)
      ? [...candidates].sort((a, b) => (Number(b?.score) || 0) - (Number(a?.score) || 0))
      : [];

    if (list.length === 0) {
      if (metaEl) metaEl.textContent = '候选 0 个';
      bodyEl.innerHTML = '<div class="ds-empty">等待自主全市场扫描，点击上方「立即执行一轮」触发美股、大宗商品、港股与加密资产评分。</div>';
      return;
    }

    const counts = {};
    for (const item of list) {
      const cls = inferAssetClass(item.symbol, item.market, item.assetClass);
      counts[cls] = (counts[cls] || 0) + 1;
    }
    if (metaEl) {
      const breakdown = Object.entries(counts)
        .map(([k, v]) => `${(ASSET_CLASS_META[k] || ASSET_CLASS_META.us_equity).label} ${v}`)
        .join(' · ');
      metaEl.textContent = `候选 ${list.length} 个${breakdown ? ` · ${breakdown}` : ''}`;
    }

    let html = '<table class="ds-discovery-table"><thead><tr><th class="col-left">标的</th><th class="col-left">资产类型</th><th>综合评分</th><th>最新价</th><th>涨跌幅</th><th>适配仓位</th><th class="col-left">扫描信号原因</th></tr></thead><tbody>';
    for (const item of list) {
      const score = typeof item.score === 'number' && Number.isFinite(item.score) ? Math.round(item.score) : null;
      const scoreCls = score == null ? 'ds-score-low' : score >= 75 ? 'ds-score-high' : score >= 50 ? 'ds-score-mid' : 'ds-score-low';
      const assetBadge = renderAssetClassBadge(item.symbol, item.market, item.assetClass);
      const fitRaw = String(item.sleeveFit || '').toLowerCase();
      let fitBadge = '<span class="ds-sleeve-badge ds-sleeve-badge-neutral">—</span>';
      if (fitRaw === 'long_term' || fitRaw === 'long') {
        fitBadge = '<span class="ds-sleeve-badge ds-sleeve-badge-long">长线</span>';
      } else if (fitRaw === 'short_term' || fitRaw === 'short') {
        fitBadge = '<span class="ds-sleeve-badge ds-sleeve-badge-short">短线</span>';
      } else if (fitRaw === 'both' || fitRaw === 'dual') {
        fitBadge = '<span class="ds-sleeve-badge ds-sleeve-badge-both">长短双轨</span>';
      } else if (item.sleeveFit) {
        fitBadge = `<span class="ds-sleeve-badge ds-sleeve-badge-neutral">${escapeHtml(item.sleeveFit)}</span>`;
      }
      const chg = typeof item.changePct === 'number' && Number.isFinite(item.changePct) ? item.changePct : null;
      const chgCls = chg == null ? 'muted' : chg >= 0 ? 'positive' : 'negative';
      const reasonText = item.reason || '—';

      html += `<tr>
        <td class="col-left">
          <strong class="ds-sym-code">${escapeHtml(item.symbol || '—')}</strong>
          ${item.held ? '<span class="ds-held-badge">已持仓</span>' : ''}
        </td>
        <td class="col-left">${assetBadge}</td>
        <td><span class="ds-score-pill ${scoreCls}">${score != null ? escapeHtml(String(score)) : '—'}</span></td>
        <td>${typeof item.price === 'number' && Number.isFinite(item.price) ? escapeHtml(formatNum(item.price, 2)) : '—'}</td>
        <td class="${chgCls}">${chg != null ? escapeHtml(formatSignedPct(chg)) : '—'}</td>
        <td>${fitBadge}</td>
        <td class="ds-disc-reason" title="${escapeHtml(reasonText)}">${escapeHtml(reasonText)}</td>
      </tr>`;
    }
    html += '</tbody></table>';
    bodyEl.innerHTML = html;
  }

  function normalizeTradeRecord(raw, defaultSleeve = null) {
    if (!raw || typeof raw !== 'object') return null;
    const symbol = String(raw.symbol || '').trim();
    const market = String(raw.market || '').trim().toLowerCase();
    const side = String(raw.side || raw.action || '').trim().toLowerCase();
    const sleeve = raw.sleeve || defaultSleeve || null;
    const fillPrice = typeof raw.fillPrice === 'number'
      ? raw.fillPrice
      : (typeof raw.price === 'number' ? raw.price : (typeof raw.referencePrice === 'number' ? raw.referencePrice : null));
    const quantity = typeof raw.quantity === 'number' ? raw.quantity : null;
    const commission = typeof raw.commission === 'number' && Number.isFinite(raw.commission) ? raw.commission : 0;
    const realizedPnl = typeof raw.realizedPnl === 'number' && Number.isFinite(raw.realizedPnl) ? raw.realizedPnl : null;
    const realizedPnlPct = computeTradeRealizedPnlPct({
      side,
      quantity,
      fillPrice,
      commission,
      realizedPnl,
      realizedPnlPct: raw.realizedPnlPct,
    });
    const rawTime = raw.executedAt || raw.timestamp || null;
    const timestampMs = parseTimestampMs(rawTime);
    const reason = raw.signalReason || raw.reason || '';
    const assetClass = inferAssetClass(symbol, market, raw.assetClass);
    const dedupeKey = raw.id
      ? `id:${raw.id}`
      : `k:${symbol}|${side}|${timestampMs}|${fillPrice ?? ''}|${quantity ?? ''}`;

    return {
      id: raw.id || null,
      dedupeKey,
      symbol,
      market,
      assetClass,
      sleeve,
      side,
      quantity,
      fillPrice,
      referencePrice: typeof raw.referencePrice === 'number' ? raw.referencePrice : null,
      commission,
      realizedPnl,
      realizedPnlPct,
      timestamp: rawTime,
      timestampMs,
      reason,
    };
  }

  function buildTradeHistory(data) {
    if (!data || typeof data !== 'object') return [];
    const seen = new Set();
    const out = [];
    const pushList = (list, defaultSleeve = null) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const norm = normalizeTradeRecord(item, defaultSleeve);
        if (!norm || seen.has(norm.dedupeKey)) continue;
        seen.add(norm.dedupeKey);
        out.push(norm);
      }
    };

    if (Array.isArray(data.tradeHistory) && data.tradeHistory.length > 0) {
      pushList(data.tradeHistory, null);
    } else {
      pushList(data.sleeves?.long_term?.trades, 'long_term');
      pushList(data.sleeves?.short_term?.trades, 'short_term');
      pushList(data.accountSummary?.ledger, null);
      if (out.length === 0) {
        pushList(data.recentActions, null);
      }
    }

    out.sort((a, b) => b.timestampMs - a.timestampMs);
    return out;
  }

  function resolveHistorySummary(data, trades) {
    const srv = data?.historySummary;
    if (srv && typeof srv === 'object' && (Number(srv.totalTrades) > 0 || trades.length === 0)) {
      const sellTrades = Number(srv.sellTrades) || 0;
      const winningTrades = Number(srv.winningTrades) || 0;
      const losingTrades = Number(srv.losingTrades) || 0;
      const hasClosed = sellTrades > 0 || (winningTrades + losingTrades) > 0;
      return {
        totalTrades: Number(srv.totalTrades) || trades.length,
        sellTrades,
        totalRealizedPnl: typeof srv.totalRealizedPnl === 'number' && Number.isFinite(srv.totalRealizedPnl) ? srv.totalRealizedPnl : 0,
        totalRealizedPnlPct: hasClosed && typeof srv.totalRealizedPnlPct === 'number' && Number.isFinite(srv.totalRealizedPnlPct) ? srv.totalRealizedPnlPct : null,
        winRatePct: hasClosed && typeof srv.winRatePct === 'number' && Number.isFinite(srv.winRatePct) ? srv.winRatePct : null,
        totalCommission: typeof srv.totalCommission === 'number' && Number.isFinite(srv.totalCommission) ? srv.totalCommission : 0,
      };
    }

    let sellTrades = 0;
    let winningTrades = 0;
    let losingTrades = 0;
    let totalRealizedPnl = 0;
    let totalClosedCost = 0;
    let totalCommission = 0;
    for (const t of trades) {
      totalCommission += t.commission || 0;
      if (typeof t.realizedPnl === 'number' && Number.isFinite(t.realizedPnl)) {
        totalRealizedPnl += t.realizedPnl;
      }
      if (t.side === 'sell') {
        sellTrades += 1;
        if (typeof t.realizedPnl === 'number') {
          if (t.realizedPnl > 0) winningTrades += 1;
          else if (t.realizedPnl < 0) losingTrades += 1;
          const inferredCost = (Number(t.quantity) || 0) * (Number(t.fillPrice) || 0) - (t.commission || 0) - t.realizedPnl;
          if (Number.isFinite(inferredCost) && inferredCost > 0) {
            totalClosedCost += inferredCost;
          }
        }
      }
    }
    const decided = winningTrades + losingTrades;
    const winRatePct = decided > 0 ? (winningTrades / decided) * 100 : (sellTrades > 0 ? 0 : null);
    const totalRealizedPnlPct = sellTrades > 0 && totalClosedCost > 0 ? (totalRealizedPnl / totalClosedCost) * 100 : null;
    return {
      totalTrades: trades.length,
      sellTrades,
      totalRealizedPnl,
      totalRealizedPnlPct,
      winRatePct,
      totalCommission,
    };
  }

  function matchesHistoryFilter(trade, filter) {
    if (filter === 'all') return true;
    if (filter === 'long_term') return trade.sleeve === 'long_term';
    if (filter === 'short_term') return trade.sleeve === 'short_term';
    if (filter === 'us_equity') return trade.assetClass === 'us_equity';
    if (filter === 'commodity') return trade.assetClass === 'commodity';
    if (filter === 'hk_crypto') return trade.assetClass === 'hk_equity' || trade.assetClass === 'crypto';
    return true;
  }

  function renderDualSleeveTradeHistory(data) {
    const listEl = $('ds-recent-actions');
    const countEl = $('ds-actions-count');
    const allTrades = buildTradeHistory(data);
    const summary = resolveHistorySummary(data, allTrades);

    const totalEl = $('ds-hist-total');
    const pnlEl = $('ds-hist-pnl');
    const winRateEl = $('ds-hist-winrate');
    const commEl = $('ds-hist-commission');

    if (totalEl) totalEl.textContent = String(summary.totalTrades);
    if (pnlEl) {
      const pnlVal = summary.totalRealizedPnl;
      const pctSuffix = summary.totalRealizedPnlPct != null ? ` (${formatSignedPct(summary.totalRealizedPnlPct)})` : '';
      pnlEl.textContent = `${pnlVal >= 0 ? '+' : ''}${formatCurrency(pnlVal)}${pctSuffix}`;
      pnlEl.className = pnlVal > 0 ? 'positive' : pnlVal < 0 ? 'negative' : '';
    }
    if (winRateEl) {
      winRateEl.textContent = summary.winRatePct != null ? formatPct(summary.winRatePct, 1) : '—';
      winRateEl.className = summary.winRatePct != null ? (summary.winRatePct >= 50 ? 'positive' : 'negative') : '';
    }
    if (commEl) commEl.textContent = formatCurrency(summary.totalCommission);

    const filter = state.dsHistoryFilter || 'all';
    const filtered = allTrades.filter(t => matchesHistoryFilter(t, filter));
    const shown = filtered.slice(0, 100);

    if (countEl) {
      countEl.textContent = filter === 'all'
        ? `共 ${allTrades.length} 笔${allTrades.length > 100 ? '（展示最新 100 笔）' : ''}`
        : `筛选 ${filtered.length} / 共 ${allTrades.length} 笔`;
    }
    if (!listEl) return;

    if (allTrades.length === 0) {
      listEl.innerHTML = '<div class="ds-empty">暂无模拟成交记录，点击上方按钮执行双轨交易或手动提交模拟单。</div>';
      return;
    }
    if (shown.length === 0) {
      listEl.innerHTML = '<div class="ds-empty">当前筛选条件下暂无成交记录，请切换上方筛选标签。</div>';
      return;
    }

    let html = '<table class="ds-history-table"><thead><tr><th class="col-left">时间</th><th class="col-left">仓位</th><th class="col-left">资产</th><th class="col-left">标的</th><th class="col-left">方向</th><th>数量</th><th>成交价</th><th>已实现盈亏</th><th>盈亏程度</th><th class="col-left">策略 / 触发原因</th></tr></thead><tbody>';
    for (const trade of shown) {
      let sleeveBadge = '<span class="ds-sleeve-badge ds-sleeve-badge-neutral">模拟盘</span>';
      if (trade.sleeve === 'long_term') {
        sleeveBadge = '<span class="ds-sleeve-badge ds-sleeve-badge-long">长线</span>';
      } else if (trade.sleeve === 'short_term') {
        sleeveBadge = '<span class="ds-sleeve-badge ds-sleeve-badge-short">短线</span>';
      }
      const assetBadge = renderAssetClassBadge(trade.symbol, trade.market, trade.assetClass);
      const isBuy = trade.side === 'buy';
      const isSell = trade.side === 'sell';
      const sideLabel = isBuy ? '买入' : isSell ? '卖出' : (trade.side || '—').toUpperCase();
      const sideCls = isBuy ? 'ds-side-buy' : 'ds-side-sell';
      const showPnl = (isSell || (trade.realizedPnl != null && trade.realizedPnl !== 0)) && trade.realizedPnl != null;
      const pnlCls = showPnl ? (trade.realizedPnl >= 0 ? 'positive' : 'negative') : 'muted';
      const pnlStr = showPnl ? `${trade.realizedPnl >= 0 ? '+' : ''}${formatCurrency(trade.realizedPnl)}` : '—';
      const pnlPct = showPnl ? trade.realizedPnlPct : null;
      const pnlPctCls = pnlPct == null ? 'neutral' : pnlPct > 0 ? 'positive' : pnlPct < 0 ? 'negative' : 'neutral';
      const pnlPctHtml = pnlPct != null
        ? `<span class="ds-pnl-pct-badge ${pnlPctCls}">${escapeHtml(formatSignedPct(pnlPct))}</span>`
        : '<span class="muted">—</span>';
      const reasonText = trade.reason || '—';

      html += `<tr>
        <td class="col-left ds-hist-time">${escapeHtml(formatHistoryTimestamp(trade.timestamp))}</td>
        <td class="col-left">${sleeveBadge}</td>
        <td class="col-left">${assetBadge}</td>
        <td class="col-left"><strong class="ds-sym-code">${escapeHtml(trade.symbol || '—')}</strong></td>
        <td class="col-left"><span class="ds-side-badge ${sideCls}">${escapeHtml(sideLabel)}</span></td>
        <td>${escapeHtml(formatQty(trade.quantity))}</td>
        <td>${escapeHtml(formatNum(trade.fillPrice, 2))}</td>
        <td class="${pnlCls}"><strong>${escapeHtml(pnlStr)}</strong></td>
        <td>${pnlPctHtml}</td>
        <td class="col-left ds-hist-reason" title="${escapeHtml(reasonText)}">${escapeHtml(reasonText)}</td>
      </tr>`;
    }
    html += '</tbody></table>';
    listEl.innerHTML = html;
  }

  function renderDualSleeveStatus(data) {
    if (!data || typeof data !== 'object') return;
    state.dsStatus = data;

    const running = Boolean(data.running);
    const shortMin = Math.max(1, Math.round((Number(data.shortTermIntervalSeconds || data.intervalSeconds) || 300) / 60));
    const longMin = Math.max(1, Math.round((Number(data.longTermIntervalSeconds) || 3600) / 60));

    const autoPill = $('ds-auto-pill');
    if (autoPill) {
      autoPill.dataset.state = running ? 'running' : 'idle';
      autoPill.textContent = running ? `● 自动运行中（短线每 ${shortMin}m · 长线每 ${longMin}m）` : '自动模拟未开启';
    }

    const intervalSel = $('ds-auto-interval');
    const shortSec = data.shortTermIntervalSeconds || data.intervalSeconds;
    if (intervalSel && shortSec) {
      const candidate = String(shortSec);
      if ([...intervalSel.options].some(opt => opt.value === candidate)) {
        intervalSel.value = candidate;
      }
    }
    const longSel = $('ds-long-interval');
    if (longSel && data.longTermIntervalSeconds) {
      const candidate = String(data.longTermIntervalSeconds);
      if ([...longSel.options].some(opt => opt.value === candidate)) {
        longSel.value = candidate;
      }
    }
    if (running) {
      const nextS = data.nextShortTermRunAt ? formatActionTimestamp(data.nextShortTermRunAt) : '—';
      const nextL = data.nextLongTermRunAt ? formatActionTimestamp(data.nextLongTermRunAt) : '—';
      setDsStatus(`🟢 美股优先双轨自动运行中 · 下次短线 ${nextS} ｜ 下次长线 ${nextL}`, 'success');
    }

    const macroBadge = $('ds-macro-badge');
    if (macroBadge) {
      macroBadge.textContent = `宏观状态：${formatMacroRegimeLabel(data.macroRegime)}`;
    }

    const runMeta = $('ds-run-meta');
    if (runMeta) {
      const count = Number(data.runCount) || 0;
      const lastAt = data.lastRunAt ? formatActionTimestamp(data.lastRunAt) : '—';
      runMeta.textContent = `已执行 ${count} 轮 · 最近运行 ${lastAt}`;
    }

    const longSleeve = data.sleeves?.long_term || {};
    const shortSleeve = data.sleeves?.short_term || {};

    const longPctEl = $('ds-long-budget-pct');
    const shortPctEl = $('ds-short-budget-pct');
    if (longPctEl) longPctEl.textContent = formatBudgetPct(longSleeve.budgetPct, '60%');
    if (shortPctEl) shortPctEl.textContent = formatBudgetPct(shortSleeve.budgetPct, '40%');

    const totalEquity = Number(data.portfolioAllocation?.totalEquity ?? data.accountSummary?.equity) || 0;
    const longAllocEl = $('ds-long-allocated');
    const shortAllocEl = $('ds-short-allocated');
    if (longAllocEl) longAllocEl.textContent = formatCurrency(longSleeve.allocatedUsd);
    if (shortAllocEl) shortAllocEl.textContent = formatCurrency(shortSleeve.allocatedUsd);

    const longWeightEl = $('ds-long-weight');
    const shortWeightEl = $('ds-short-weight');
    const longWeightPct = typeof longSleeve.portfolioWeightPct === 'number'
      ? longSleeve.portfolioWeightPct
      : (totalEquity > 0 ? ((Number(longSleeve.allocatedUsd) || 0) / totalEquity) * 100 : 0);
    const shortWeightPct = typeof shortSleeve.portfolioWeightPct === 'number'
      ? shortSleeve.portfolioWeightPct
      : (totalEquity > 0 ? ((Number(shortSleeve.allocatedUsd) || 0) / totalEquity) * 100 : 0);
    if (longWeightEl) longWeightEl.textContent = formatPct(longWeightPct, 1);
    if (shortWeightEl) shortWeightEl.textContent = formatPct(shortWeightPct, 1);

    const longPosCount = Array.isArray(longSleeve.positions) ? longSleeve.positions.length : 0;
    const shortPosCount = Array.isArray(shortSleeve.positions) ? shortSleeve.positions.length : 0;
    const longTradesCount = Array.isArray(longSleeve.trades) ? longSleeve.trades.length : (Number(longSleeve.trades) || 0);
    const shortTradesCount = Array.isArray(shortSleeve.trades) ? shortSleeve.trades.length : (Number(shortSleeve.trades) || 0);

    if ($('ds-long-pos-count')) $('ds-long-pos-count').textContent = String(longPosCount);
    if ($('ds-short-pos-count')) $('ds-short-pos-count').textContent = String(shortPosCount);
    if ($('ds-long-trades-count')) $('ds-long-trades-count').textContent = String(longTradesCount);
    if ($('ds-short-trades-count')) $('ds-short-trades-count').textContent = String(shortTradesCount);

    renderSleevePositionsTable('ds-long-positions', longSleeve.positions, '暂无长线模拟持仓', totalEquity);
    renderSleevePositionsTable('ds-short-positions', shortSleeve.positions, '暂无短线模拟持仓', totalEquity);
    renderDiscoveryRadar(data.discoveredCandidates);
    renderDualSleeveTradeHistory(data);
    renderDsWarnings(data.warnings);

    const allSleevePositions = [
      ...(Array.isArray(longSleeve.positions) ? longSleeve.positions : []),
      ...(Array.isArray(shortSleeve.positions) ? shortSleeve.positions : []),
    ];
    if (data.accountSummary && typeof data.accountSummary === 'object') {
      renderPaperSummary(data.accountSummary, { skipAllocation: Boolean(data.portfolioAllocation) });
    }
    if (data.portfolioAllocation && typeof data.portfolioAllocation === 'object') {
      renderPortfolioAllocation(data.portfolioAllocation, allSleevePositions, data.sleeves);
    }

    if (running) {
      startDsPolling();
    } else {
      stopDsPolling();
    }
    syncDsButtons();
  }

  async function loadDualSleeveStatus(silent = false) {
    if (state.dsPollInFlight) return;
    if (!window.MarketAuth || !window.MarketAuth.getToken()) {
      stopDsPolling();
      if (!silent) setDsStatus('登录后可查看或运行双轨模拟盘交易。');
      return;
    }
    state.dsPollInFlight = true;
    try {
      const data = await apiFetch('/api/trade/paper/dual-sleeve/status', { method: 'GET' });
      renderDualSleeveStatus(data);
      if (!silent) {
        setDsStatus('已同步双轨模拟盘最新状态。', 'success');
      }
    } catch (error) {
      if (!silent) {
        setDsStatus(`加载双轨模拟盘状态失败：${error.message}`, 'error');
      }
    } finally {
      state.dsPollInFlight = false;
    }
  }

  async function runDualSleeveCycle() {
    setDsBusy(true);
    setDsStatus('正在执行一轮短线 + 长线双轨模拟交易…', 'running');
    try {
      const data = await apiFetch('/api/trade/paper/dual-sleeve/run', { method: 'POST' });
      renderDualSleeveStatus(data);
      await refreshPaperAccount();
      setDsStatus(`已完成第 ${Number(data?.runCount) || 1} 轮双轨模拟交易（100% 虚拟资金）。`, 'success');
    } catch (error) {
      setDsStatus(`执行双轨模拟交易失败：${error.message}`, 'error');
    } finally {
      setDsBusy(false);
    }
  }

  async function startDualSleeveAuto() {
    const shortTermIntervalSeconds = Math.max(60, parseInt($('ds-auto-interval')?.value, 10) || 300);
    const longTermIntervalSeconds = Math.max(300, parseInt($('ds-long-interval')?.value, 10) || 3600);
    setDsBusy(true);
    setDsStatus(`正在开启双轨自动模拟（短线每 ${Math.round(shortTermIntervalSeconds / 60)} 分钟 · 长线每 ${Math.round(longTermIntervalSeconds / 60)} 分钟）…`, 'running');
    try {
      const data = await apiFetch('/api/trade/paper/dual-sleeve/auto/start', {
        method: 'POST',
        body: JSON.stringify({ shortTermIntervalSeconds, longTermIntervalSeconds }),
      });
      renderDualSleeveStatus(data);
      await refreshPaperAccount();
      setDsStatus(`后台自动模拟交易已开启（短线每 ${Math.round(shortTermIntervalSeconds / 60)} 分钟 · 长线每 ${Math.round(longTermIntervalSeconds / 60)} 分钟）。`, 'success');
    } catch (error) {
      setDsStatus(`开启后台自动模拟交易失败：${error.message}`, 'error');
    } finally {
      setDsBusy(false);
    }
  }

  async function stopDualSleeveAuto() {
    setDsBusy(true);
    setDsStatus('正在停止后台自动模拟交易…', 'running');
    try {
      const data = await apiFetch('/api/trade/paper/dual-sleeve/auto/stop', { method: 'POST' });
      renderDualSleeveStatus(data);
      await refreshPaperAccount();
      setDsStatus('已停止后台自动模拟交易，当前模拟持仓与流水已保留。');
    } catch (error) {
      setDsStatus(`停止后台自动模拟失败：${error.message}`, 'error');
    } finally {
      setDsBusy(false);
    }
  }

  function inferMarketFromSymbol(symbol) {
    const upper = String(symbol || '').trim().toUpperCase();
    if (!upper) return null;
    if (upper.endsWith('.HK') || /^\d{3,5}$/.test(upper)) return 'hk';
    if (upper.endsWith('.SS') || upper.endsWith('.SZ') || /^\d{6}$/.test(upper)) return 'a';
    if (upper.endsWith('=F')) return 'commodity';
    if (upper.endsWith('-USD') || upper.startsWith('BTC') || upper.startsWith('ETH')) return 'crypto';
    if (upper.endsWith('.US')) return 'us';
    return null;
  }

  async function submitDualSleeveOrder(event) {
    event.preventDefault();
    const sleeve = $('ds-order-sleeve')?.value === 'short_term' ? 'short_term' : 'long_term';
    const symbolInput = $('ds-order-symbol');
    const symbol = (symbolInput?.value || '').trim().toUpperCase();
    const market = $('ds-order-market')?.value || 'us';
    const side = $('ds-order-side')?.value === 'sell' ? 'sell' : 'buy';
    const notionalUsd = Number($('ds-order-notional')?.value);
    const stopLossPct = Number($('ds-order-sl')?.value);
    const takeProfitPct = Number($('ds-order-tp')?.value);

    if (!symbol) {
      setDsStatus('请输入要模拟下单的标的代码（如 AAPL.US / GC=F / CL=F / SLV.US）。', 'error');
      symbolInput?.focus();
      return;
    }
    if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) {
      setDsStatus('请输入有效的模拟下单金额 (USD)。', 'error');
      return;
    }

    setDsBusy(true);
    setDsStatus(`正在提交模拟${side === 'buy' ? '买入' : '卖出'}单：${symbol} ($${notionalUsd})…`, 'running');
    try {
      const payload = {
        sleeve,
        symbol,
        market,
        side,
        notionalUsd,
      };
      if (side === 'buy') {
        payload.stopLossPct = Number.isFinite(stopLossPct) && stopLossPct > 0 ? stopLossPct : (sleeve === 'long_term' ? 8 : 4);
        payload.takeProfitPct = Number.isFinite(takeProfitPct) && takeProfitPct > 0 ? takeProfitPct : (sleeve === 'long_term' ? 20 : 10);
      }
      const data = await apiFetch('/api/trade/paper/dual-sleeve/order', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      renderDualSleeveStatus(data?.status && typeof data.status === 'object' ? data.status : data);
      await refreshPaperAccount();
      setDsStatus(`模拟单已成交：${sleeve === 'long_term' ? '长线' : '短线'} ${side === 'buy' ? '买入' : '卖出'} ${symbol} (${formatCurrency(notionalUsd)})`, 'success');
    } catch (error) {
      setDsStatus(`模拟下单失败：${error.message}`, 'error');
    } finally {
      setDsBusy(false);
    }
  }

  function init() {
    if (window.MarketAuth) {
      const authForm = $('quant-auth-form');
      if (authForm) window.MarketAuth.mount(authForm);
      window.MarketAuth.subscribe(() => {
        updateAuthUI();
        refreshPaperAccount();
        void loadDualSleeveStatus(true);
        void restoreBackgroundLoopStatus();
      });
    }
    updateAuthUI();
    updateSelectionCounts();
    refreshPaperAccount();
    void loadDualSleeveStatus(true);
    void restoreBackgroundLoopStatus();

    const continuousToggle = $('loop-continuous');
    const intervalSelect = $('loop-interval');
    if (continuousToggle && intervalSelect) {
      const syncIntervalState = () => {
        intervalSelect.disabled = !continuousToggle.checked;
      };
      continuousToggle.addEventListener('change', syncIntervalState);
      syncIntervalState();
    }

    $('symbol-checkboxes')?.addEventListener('change', updateSelectionCounts);
    $('symbol-checkboxes')?.addEventListener('click', event => {
      const removeBtn = event.target.closest('.chip-remove');
      if (!removeBtn) return;
      event.preventDefault();
      event.stopPropagation();
      const chip = removeBtn.closest('.chip-check');
      if (chip) {
        const sym = chip.querySelector('input[type="checkbox"]')?.value || '';
        chip.remove();
        updateSelectionCounts();
        if (sym) setSymbolSearchHint(`已移除标的 ${sym}`);
      }
    });
    $('strategy-checkboxes')?.addEventListener('change', updateSelectionCounts);
    $('btn-add-symbol')?.addEventListener('click', handleSymbolSearchAction);

    const customSymbolInput = $('custom-symbol');
    customSymbolInput?.addEventListener('input', () => {
      clearTimeout(symbolSearchState.timer);
      const q = customSymbolInput.value.trim();
      if (!q) {
        closeSymbolDropdown();
        setSymbolSearchHint('');
        return;
      }
      symbolSearchState.timer = setTimeout(() => {
        searchSymbols(q, false);
      }, 250);
    });
    customSymbolInput?.addEventListener('keydown', event => {
      const hasResults = symbolSearchState.results.length > 0;
      if (event.key === 'ArrowDown' && hasResults) {
        event.preventDefault();
        symbolSearchState.activeIndex = (symbolSearchState.activeIndex + 1) % symbolSearchState.results.length;
        updateDropdownActiveItem();
      } else if (event.key === 'ArrowUp' && hasResults) {
        event.preventDefault();
        symbolSearchState.activeIndex = (symbolSearchState.activeIndex - 1 + symbolSearchState.results.length) % symbolSearchState.results.length;
        updateDropdownActiveItem();
      } else if (event.key === 'Escape') {
        closeSymbolDropdown();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        handleSymbolSearchAction();
      }
    });

    $('symbol-search-dropdown')?.addEventListener('mousedown', event => {
      const itemEl = event.target.closest('.symbol-search-item');
      if (!itemEl) return;
      event.preventDefault();
      const idx = Number(itemEl.dataset.index);
      const chosen = symbolSearchState.results[idx];
      if (chosen) addValidatedSymbol(chosen);
    });

    document.addEventListener('click', event => {
      if (!event.target.closest('.symbol-search-box') && !event.target.closest('#btn-add-symbol')) {
        closeSymbolDropdown();
      }
    });

    $('btn-run-regression')?.addEventListener('click', runRegression);
    $('btn-run-loop')?.addEventListener('click', runLoopOptimization);
    $('stop-loop-btn')?.addEventListener('click', stopLoopOptimization);
    $('btn-paper-refresh')?.addEventListener('click', refreshPaperAccount);
    $('btn-refresh-paper-inline')?.addEventListener('click', refreshPaperAccount);
    $('btn-paper-reset')?.addEventListener('click', resetPaperAccount);

    $('btn-ds-run')?.addEventListener('click', runDualSleeveCycle);
    $('btn-ds-auto-start')?.addEventListener('click', startDualSleeveAuto);
    $('btn-ds-auto-stop')?.addEventListener('click', stopDualSleeveAuto);
    $('ds-manual-order-form')?.addEventListener('submit', submitDualSleeveOrder);
    $('ds-order-sleeve')?.addEventListener('change', event => {
      const isShort = event.target.value === 'short_term';
      const slEl = $('ds-order-sl');
      const tpEl = $('ds-order-tp');
      if (slEl) slEl.value = isShort ? '4' : '8';
      if (tpEl) tpEl.value = isShort ? '10' : '20';
    });
    $('ds-order-symbol')?.addEventListener('blur', event => {
      const inferred = inferMarketFromSymbol(event.target.value);
      const marketSel = $('ds-order-market');
      if (inferred && marketSel) marketSel.value = inferred;
    });

    $('ds-history-filters')?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-filter]');
      if (!btn) return;
      state.dsHistoryFilter = btn.dataset.filter || 'all';
      document.querySelectorAll('#ds-history-filters button[data-filter]').forEach(item => {
        item.setAttribute('aria-pressed', String(item === btn));
      });
      renderDualSleeveTradeHistory(state.dsStatus);
    });

    window.addEventListener('beforeunload', () => {
      // Only stop client-side polling; never stop server-side background jobs.
      stopLoopPolling();
      stopDsPolling();
    });

    $('drawer-close')?.addEventListener('click', () => {
      const drawer = $('cell-detail-drawer');
      if (drawer) drawer.hidden = true;
      state.selectedCellKey = null;
      renderMatrix();
    });

    $('metric-pills')?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-metric]');
      if (!btn) return;
      state.activeMetric = btn.dataset.metric;
      document.querySelectorAll('#metric-pills button[data-metric]').forEach(item => {
        item.setAttribute('aria-pressed', String(item === btn));
      });
      renderMatrix();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
