(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const tradingMarkets = ['us', 'hk', 'a', 'btc'];
  const chartMarkets = [...tradingMarkets, 'index', 'commodity', 'jp', 'eu', 'kr', 'crypto', 'macro', 'fx'];
  const readOnly = () => !tradingMarkets.includes(state.market);
  const marketLabels = { us: '美股', hk: '港股', a: 'A股', jp: '日股', eu: '欧洲股市', kr: '韩国股市', crypto: '虚拟货币', commodity: '大宗商品', macro: '宏观/汇率' };
  const indexGroups = { '^GSPC': 'us', '^IXIC': 'us', '^DJI': 'us', '^HSI': 'hk', '^HSTECH': 'hk', '000001.SS': 'a', '399001.SZ': 'a', '^N225': 'jp', '^STOXX50E': 'eu', '^GDAXI': 'eu', '^FTSE': 'eu', '^KS11': 'kr', '^KQ11': 'kr' };
  const indexAliases = { SPX: '^GSPC', SSE: '000001.SS', SZSE: '399001.SZ' };
  function chartSymbol(symbol, market) {
    const input = symbol.trim().toUpperCase();
    if (market !== 'index') return input;
    if (Object.hasOwn(indexAliases, input)) return indexAliases[input];
    return Object.hasOwn(indexGroups, '^' + input) ? '^' + input : input;
  }
  const benchmarkGroup = item => Object.hasOwn(marketLabels, item.group) ? item.group : item.market === 'index' ? indexGroups[item.symbol] : item.market === 'btc' ? 'crypto' : item.market === 'fx' ? 'macro' : item.market;
  let benchmarkFilter = 'all';
  let benchmarksCollapsed = false;
  let priorityOnly = true;
  let drawerOpen = false;
  let privacyMasked = false;
  const state = { token: '', session: 0, symbol: 'AAPL', market: 'us', timeframe: '1d', benchmarks: [], signals: [], deliveries: [], orders: [], protections: [], news: [], selected: null, quote: null, socket: null, busy: false, requested: new Set() };
  const brokerLabels = { longbridge: '长桥', futu: '富途牛牛', binance: '币安' };
  const brokerNames = { longbridge: 'Longbridge', futu: 'Futu', binance: 'Binance' };
  const activeBrokerKey = 'mp_active_trading_broker';
  state.activeBroker = 'longbridge'; state.accountData = {}; state.brokerStatuses = {};
  try {
    const savedBroker = localStorage.getItem(activeBrokerKey);
    if (Object.hasOwn(brokerLabels, savedBroker)) state.activeBroker = savedBroker;
  } catch { /* Trading remains available when storage is disabled. */ }
  const query = new URLSearchParams(location.search);
  const oauthGuardKey = 'mp_longbridge_oauth_attempt';
  const oauthReturned = query.has('longbridge_oauth') || query.has('futu_oauth') || query.has('binance_oauth');
  try {
    $('broker-auto-redirect').checked = localStorage.getItem('broker-auto-redirect') === 'true';
    $('broker-oauth-region').value = localStorage.getItem('broker-oauth-region') === 'cn' ? 'cn' : 'global';
    if (query.get('longbridge_oauth') === 'error') sessionStorage.setItem(oauthGuardKey, 'error');
    else if (query.get('longbridge_oauth') === 'success') sessionStorage.removeItem(oauthGuardKey);
  } catch { /* Login remains available when storage is disabled. */ }
  if (oauthReturned) {
    const cleanUrl = new URL(location.href);
    cleanUrl.searchParams.delete('longbridge_oauth'); cleanUrl.searchParams.delete('reason');
    cleanUrl.searchParams.delete('futu_oauth'); cleanUrl.searchParams.delete('binance_oauth');
    window.history?.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
  }
  let pendingSignalId = query.get('signalId');
  if (chartMarkets.includes(query.get('market'))) state.market = query.get('market');
  if (query.get('symbol')?.trim() && query.get('symbol').trim().length <= 32) state.symbol = chartSymbol(query.get('symbol'), state.market);
  let orderView = 'active';
  let chart;
  let chartError;
  let pendingOrder = null;
  let orderPreviewRevision = 0;
  let drawTarget = null;
  const lineNames = { 'entry-price': '入场', 'stop-loss': '止损', 'take-profit': '止盈' };
  let backtest = null;
  let backtestRevision = 0;
  let backtestBusy = false;
  let scanBusy = false, scanRevision = 0;
  const quantConditions = { ema: { type: 'ema_cross', direction: 'golden' },
    kdj: { type: 'kdj_cross', direction: 'golden' }, macd: { type: 'macd_cross', direction: 'golden' },
    rsi: { type: 'rsi_range', mode: 'oversold' }, boll: { type: 'boll_breakout', band: 'upper', operator: 'cross_above' } };
  const selectedQuantStrategy = () => ({ operator: $('quant-backtest-mode').value,
    conditions: Object.entries(quantConditions).filter(([key]) => $('quant-condition-' + key).checked).map(([, value]) => value) });
  let sessionAbort = new AbortController();
  let chartAbort;
  let chartRevision = 0;
  let benchmarkRevision = 0;
  let overviewPending = false;
  let overviewTimer;
  let chartTimer;
  let reconnectTimer;
  let reconnectAttempt = 0;
  const notificationChannels = ['discord', 'feishu', 'email', 'telegram', 'bark', 'ntfy', 'webhook'];
  const notificationFields = ['barkUrl', 'ntfyTopic', 'telegramChatId', 'email', 'feishuOpenId', 'webhookUrl'];
  const notificationEvents = ['news', 'signal', 'order', 'protection', 'daily_review', 'pre_market'];
  let dailyReview = null, dailyReviewBusy = false, dailyReviewRevision = 0;
  let preMarketMarket = 'hk', preMarketBusy = false, preMarketRevision = 0;
  let preMarketSettings = null, preMarketPendingPush = null;
  let notificationSettings = null;
  let notificationRevision = 0;
  let notificationBusy = false;
  let desktopEnabled = false;
  const desktopAlerts = new Set();
  try { desktopEnabled = localStorage.getItem('mp_desktop_notifications') === 'true'; } catch { /* Optional persistence. */ }
  const number = (value, digits = 2) => value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN', { maximumFractionDigits: digits }) : '—';
  const price = value => number(value, 6);
  const benchmarkPrice = (value, display) => {
    const formatted = display ? number(value, display.precision) : price(value);
    return formatted !== '—' && display?.unit === 'percent' ? formatted + '%' : formatted;
  };
  const stamp = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
  const sameSymbol = (a, b, market) => {
    const clean = symbol => {
      const normalized = String(symbol || '').toUpperCase().replace(/^(US|HK|SH|SZ)\./, '').replace(/\.(US|HK|SH|SZ)$/, '');
      return market === 'hk' ? normalized.replace(/^0+(?=\d)/, '') : normalized;
    };
    return clean(a) === clean(b);
  };
  const current = item => item.market === state.market && sameSymbol(item.symbol, state.symbol, state.market);
  const selectedSignal = () => state.signals.find(signal => signal.id === state.selected?.signalId);
  const upsert = (list, item) => {
    if (!item?.id) return;
    const i = list.findIndex(row => row.id === item.id);
    if (i < 0) list.unshift(item);
    else if (list !== state.orders || (item.version ?? 0) >= (list[i].version ?? 0)) list[i] = { ...list[i], ...item };
    if (list.length > 100 && list !== state.orders) list.length = 100;
    if (list === state.orders) {
      for (let j = list.length - 1; j >= 100; j--) {
        if (!list[j].reviewRequired && !['pending','submitted','partial_filled','reconciliation'].includes(list[j].status)) list.splice(j, 1);
      }
    }
  };
  const node = (tag, text, className) => { const el = document.createElement(tag); if (text != null) el.textContent = text; if (className) el.className = className; return el; };
  const notice = (message, error = false) => { $('notice').textContent = message; $('notice').className = 'notice' + (error ? ' error' : ''); };
  function setMonetary(el, rawText) {
    if (!el) return;
    el.dataset.rawValue = rawText;
    el.textContent = privacyMasked ? '****' : rawText;
  }
  function applyPrivacyMask() {
    const toggle = $('privacy-mask-toggle');
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(privacyMasked));
      toggle.textContent = privacyMasked ? '🙈' : '👁';
    }
    ['pill-net-assets', 'net-assets', 'available-cash'].forEach(id => {
      const el = $(id);
      if (!el) return;
      const raw = el.dataset.rawValue ?? el.textContent;
      setMonetary(el, raw);
    });
    renderBrokerAccounts();
    renderMainPositions();
  }
  function setWsStatus(text, statusKey) {
    $('ws-status').textContent = text;
    const dot = $('pill-ws-dot');
    if (dot) {
      dot.dataset.status = statusKey;
      dot.setAttribute('title', '行情' + text);
    }
  }
  function setDrawerOpen(open) {
    const next = typeof open === 'boolean' ? open : !drawerOpen;
    drawerOpen = next;
    const drawer = $('account-drawer');
    const backdrop = $('account-drawer-backdrop');
    const trigger = $('account-drawer-open');
    if (drawer) {
      if (drawer.classList?.toggle) drawer.classList.toggle('open', next);
      else if (next) drawer.classList?.add('open');
      else drawer.classList?.remove('open');
      drawer.setAttribute('aria-hidden', String(!next));
    }
    if (backdrop) {
      if (backdrop.classList?.toggle) backdrop.classList.toggle('open', next);
      else if (next) backdrop.classList?.add('open');
      else backdrop.classList?.remove('open');
      backdrop.setAttribute('aria-hidden', String(!next));
    }
    if (trigger) trigger.setAttribute('aria-expanded', String(next));
  }
  function syncAuthUI() {
    const authed = !!state.token;
    if (document.body?.classList) {
      if (document.body.classList.toggle) document.body.classList.toggle('is-authenticated', authed);
      else if (authed) document.body.classList.add('is-authenticated');
      else document.body.classList.remove('is-authenticated');
    }
    const userChip = $('topbar-user');
    const userEmail = $('topbar-user-email');
    if (userChip) userChip.hidden = !authed;
    if (userEmail) userEmail.textContent = authed ? ($('login-email').value.trim() || '已登录') : '';
  }
  function setActiveBroker(broker) {
    if (!Object.hasOwn(brokerLabels, broker) || state.busy) return;
    state.activeBroker = broker;
    try { localStorage.setItem(activeBrokerKey, broker); } catch { /* Optional preference. */ }
    renderBrokerAccounts();
    renderMainPositions();
    updateSizeMode();
  }
  function currencyBalances(cashByCurrency) {
    if (Array.isArray(cashByCurrency)) return cashByCurrency;
    if (!cashByCurrency || typeof cashByCurrency !== 'object') return [];
    return Object.entries(cashByCurrency).map(([currency, value]) =>
      value != null && typeof value === 'object' ? { ...value, currency } : { currency, amount: value });
  }
  function renderBrokerAccounts() {
    $('active-trading-broker').value = state.activeBroker;
    $('active-trading-broker').disabled = !state.token || state.busy;
    $('order-active-broker').textContent = '交易账户 · ' + brokerLabels[state.activeBroker];
    $('order-active-broker').dataset.broker = state.activeBroker;
    const pillBroker = $('pill-active-broker');
    if (pillBroker) pillBroker.textContent = brokerLabels[state.activeBroker];
    const data = state.accountData;
    const accounts = data.aggregatedAccount?.accounts || [];
    const entries = Array.isArray(accounts) ? accounts : Object.entries(accounts).map(([broker, account]) => ({ ...account, broker }));
    const host = $('broker-account-cards'); host.replaceChildren();
    Object.keys(brokerLabels).forEach(broker => {
      const entry = entries.find(item => item?.broker === broker);
      const snapshot = entry?.accountSnapshot || entry?.snapshot || (entry?.totalAssets != null || entry?.availableCash != null ? entry : null) || data[broker + 'Snapshot'] ||
        (data.accountSnapshot && (data.accountSnapshot.broker || 'longbridge') === broker ? data.accountSnapshot : {});
      const status = { ...entry, ...entry?.status, ...state.brokerStatuses[broker] };
      const connected = !status.oauthNeedsReauth && status.connected === true;
      const active = state.activeBroker === broker;
      const card = node('article', null, 'broker-account-card' + (active ? ' is-active' : ''));
      card.dataset.broker = broker;
      card.setAttribute('aria-label', brokerLabels[broker] + (active ? ' · 当前交易账户' : ''));
      const heading = node('div', null, 'panel-heading');
      const name = node('h3', brokerLabels[broker]); name.append(node('span', brokerNames[broker], 'muted'));
      heading.append(name, node('span', status.oauthNeedsReauth ? '需重新授权' : connected ? '已连接' : status.connected === false ? '未连接' : '状态未知', 'broker-connection-badge' + (connected ? ' connected' : '')));
      const balances = node('div', null, 'broker-balances');
      [['净资产', 'totalAssets'], ['可用现金', 'availableCash']].forEach(([label, key]) => {
        const balance = node('div');
        const valueEl = node('strong');
        setMonetary(valueEl, number(snapshot[key]) + (snapshot.currency ? ' ' + snapshot.currency : ''));
        balance.append(node('span', label, 'muted'), valueEl);
        balances.append(balance);
      });
      const currencies = node('div', null, 'broker-currencies');
      currencyBalances(snapshot.cashByCurrency || entry?.cashByCurrency).forEach(item => {
        if (!item?.currency) return;
        const amount = item.availableCash ?? item.cash ?? item.totalCash ?? item.amount ?? item.balance ?? item.available ?? item.free;
        const pill = node('span', null, 'currency-pill');
        setMonetary(pill, item.currency + ' ' + number(amount, 8));
        pill.dataset.currency = item.currency; currencies.append(pill);
      });
      if (!currencies.children.length) currencies.append(node('span', '暂无币种明细', 'muted hint'));
      const switcher = node('button', '设为交易账户', 'secondary broker-quick-switch');
      switcher.type = 'button'; switcher.dataset.broker = broker;
      switcher.setAttribute('aria-pressed', String(active));
      switcher.setAttribute('aria-label', '设为交易账户 · ' + brokerLabels[broker]);
      switcher.disabled = !state.token || state.busy;
      switcher.addEventListener('click', () => { if (!switcher.disabled) setActiveBroker(broker); });
      card.append(heading, balances, currencies, switcher); host.append(card);
    });
  }
  function showAccountSummary(data) {
    state.accountData = data;
    [['longbridge', 'brokerStatus'], ['futu', 'futuStatus'], ['binance', 'binanceStatus']].forEach(([broker, key]) => {
      if (data[key]) state.brokerStatuses[broker] = data[key];
    });
    const account = data.aggregatedAccount || data.accountSnapshot;
    if (account) {
      const assets = account.totalNetAssets ?? account.totalAssets;
      const cash = account.totalAvailableCash ?? account.availableCash;
      const cur = account.baseCurrency ?? account.currency ?? '';
      const netText = number(assets) + ' ' + cur;
      const cashText = number(cash) + ' ' + cur;
      const pctText = number(account.totalPositionPct) + '%';
      setMonetary($('net-assets'), netText);
      setMonetary($('available-cash'), cashText);
      $('position-pct').textContent = pctText;
      setMonetary($('pill-net-assets'), netText.trim());
      if ($('pill-position-pct')) $('pill-position-pct').textContent = pctText;
      $('account-source').textContent = (data.aggregatedAccount ? '多账户汇总' : account.broker || '账户') + ' · ' + (account.source || 'live') + ' · ' + stamp(account.fetchedAt);
    }
    renderBrokerAccounts();
    renderMainPositions();
  }
  function renderMainPositions() {
    const body = $('main-positions-body');
    const statusEl = $('main-positions-status');
    if (!body) return;
    const rows = [];
    const accounts = state.accountData?.aggregatedAccount?.accounts;
    if (accounts) {
      for (const [broker, snap] of Object.entries(accounts)) {
        if (!snap || !Array.isArray(snap.positions)) continue;
        for (const p of snap.positions) rows.push({ ...p, _broker: brokerLabels[broker] || broker });
      }
    } else if (state.accountData?.accountSnapshot?.positions) {
      for (const p of state.accountData.accountSnapshot.positions) rows.push({ ...p, _broker: brokerLabels[state.accountData.accountSnapshot.broker] || '长桥' });
    }
    body.replaceChildren();
    if (!rows.length) {
      const tr = node('tr'); const td = node('td', state.token ? '暂无实时持仓' : '登录后加载持仓', 'empty'); td.colSpan = 8;
      tr.append(td); body.append(tr);
      if (statusEl) statusEl.textContent = state.token ? '暂无持仓' : '登录后加载持仓';
      return;
    }
    if (statusEl) statusEl.textContent = '共 ' + rows.length + ' 笔持仓 · 点击代码查看 K 线';
    rows.forEach(item => {
      const tr = node('tr');
      tr.append(node('td', item._broker));
      const symTd = node('td');
      const symBtn = node('button', item.symbol + (item.currency ? ' · ' + item.currency : ''), 'link-btn');
      symBtn.type = 'button';
      symBtn.addEventListener('click', () => {
        setDrawerOpen(false);
        newTicket();
        changeSymbol(item.symbol, item.market || state.market);
      });
      symTd.append(symBtn); tr.append(symTd);
      tr.append(node('td', number(item.quantity)));
      tr.append(node('td', price(item.costPrice)));
      tr.append(node('td', price(item.currentPrice)));
      const mvTd = node('td');
      setMonetary(mvTd, price(item.marketValue));
      tr.append(mvTd);
      const pnlTd = node('td', null, Number(item.unrealizedPnl) >= 0 ? 'positive' : 'negative');
      setMonetary(pnlTd, (Number(item.unrealizedPnl) > 0 ? '+' : '') + number(item.unrealizedPnl));
      tr.append(pnlTd);
      tr.append(node('td', number(item.positionPct) + '%'));
      body.append(tr);
    });
  }
  function button(text, action, id, disabled = false) {
    const el = node('button', text, 'secondary');
    el.type = 'button'; el.dataset.action = action; el.dataset.id = id; el.disabled = disabled || state.busy;
    return el;
  }
  function expiry(signal) {
    return !signal || ['cancelled', 'expired'].includes(signal.status) || (signal.expiresAt && new Date(signal.expiresAt).getTime() <= Date.now());
  }
  function actionable(delivery, ignore = false) {
    if (!ignore && delivery && state.orders.some(o => o.deliveryId === delivery.id && o.orderRole === 'entry')) return false;
    return delivery && ['pending', 'order_failed'].includes(delivery.status) && (ignore || !expiry(state.signals.find(signal => signal.id === delivery.signalId)));
  }
  const currentDirection = () => ($('direction').value === 'sell' ? 'sell' : 'buy');
  const currentOrderType = () => ($('order-type').value === 'MO' ? 'MO' : 'LO');
  const priceTick = (market = state.market) => (market === 'btc' || market === 'crypto' ? 1e-8 : 0.01);
  const formatLimitPrice = (value, market = state.market) => Number(Number(value).toFixed(market === 'btc' || market === 'crypto' ? 6 : 2));
  function autoFillLimitPrice() {
    if (readOnly() || currentOrderType() !== 'LO' || $('entry-price').value !== '' || !(state.quote?.price > 0)) return;
    $('entry-price').value = formatLimitPrice(state.quote.price, state.market);
  }
  function syncTicket() {
    const signal = selectedSignal();
    const delivery = state.deliveries.find(item => item.id === state.selected?.id);
    const dir = currentDirection();
    const orderType = currentOrderType();
    const isMarket = orderType === 'MO';
    $('direction').disabled = !!delivery;
    $('direction-buy').disabled = !!delivery;
    $('direction-sell').disabled = !!delivery;
    $('direction-buy').setAttribute('aria-pressed', String(dir === 'buy'));
    $('direction-sell').setAttribute('aria-pressed', String(dir === 'sell'));
    $('order-type-lo').setAttribute('aria-pressed', String(!isMarket));
    $('order-type-mo').setAttribute('aria-pressed', String(isMarket));
    $('entry-price-label').textContent = '限价';
    $('entry-price-wrap').hidden = isMarket;
    $('entry-price').disabled = isMarket;
    $('entry-price').min = '0';
    $('entry-price').step = state.market === 'btc' || state.market === 'crypto' ? 'any' : '0.01';
    $('market-price-hint').hidden = !isMarket;
    $('market-price-hint').textContent = '按市价成交（预估价 = 最新价 ' + (state.quote?.price > 0 ? price(state.quote.price) : '—') + '）';
    $('ticket-context').textContent = readOnly() ? '只读基准 · ' + state.symbol + ' / ' + state.market.toUpperCase() : delivery ? '推送 ' + delivery.id.slice(0, 8) + ' · ' + (signal?.symbol || state.symbol) + ' · ' + delivery.status : '直接下单 · ' + state.symbol + ' / ' + state.market.toUpperCase();
    $('ticket-readonly').hidden = !readOnly();
    $('place-order').textContent = delivery ? '预览调整后的推送' : '预览 · ' + (isMarket ? '市价' : '限价') + (dir === 'buy' ? '买入' : '卖出');
    $('place-order').dataset.direction = dir;
    $('place-order').className = 'primary ' + (dir === 'buy' ? 'btn-buy' : 'btn-sell');
    $('place-order').disabled = !state.token || state.busy || readOnly() || (!!delivery && !actionable(delivery));
    $('confirm-delivery').hidden = !delivery || readOnly();
    $('confirm-delivery').disabled = state.busy || readOnly() || !actionable(delivery);
    $('ticket-fields').disabled = !state.token || state.busy || readOnly();
    updatePreview();
  }
  function lineControls() {
    const disabled = !state.token || state.busy || readOnly() || !!pendingOrder;
    const isMarket = currentOrderType() === 'MO';
    if (isMarket && drawTarget === 'entry-price') drawTarget = null;
    for (const id of Object.keys(lineNames)) {
      $('draw-' + id).disabled = disabled || (id === 'entry-price' && isMarket);
      $('draw-' + id).setAttribute('aria-pressed', String(id === drawTarget));
    }
    $('clear-lines').disabled = disabled;
    $('line-hint').textContent = readOnly() ? '只读标的，无法绘制委托线。' : drawTarget
      ? '点击 K 线图设置' + lineNames[drawTarget] + '价，再点工具按钮取消。'
      : '选择价格线后点击图表，拖动标签微调。红色为风险区，绿色为收益区。';
  }
  function invalidateTicket() {
    orderPreviewRevision++;
    if (pendingOrder) dismissOrderConfirmation();
    drawTarget = null;
    state.pendingLevels = null;
  }
  function setChartPrice(value, id = drawTarget) {
    if (!id || !Object.hasOwn(lineNames, id) || !(value > 0) || readOnly() || !state.token || state.busy || pendingOrder) return;
    if (id === 'entry-price' && currentOrderType() === 'MO') return;
    invalidateTicket();
    $(id).value = value;
    // Freeze the visible entry when drawing a protection level against a live quote.
    if (currentOrderType() === 'LO' && !$('entry-price').value && state.quote?.price > 0) $('entry-price').value = formatLimitPrice(state.quote.price, state.market);
    updatePreview();
  }
  function protectionNote(broker) {
    const status = state.brokerStatuses.longbridge;
    if (broker !== 'longbridge' || status?.authType === 'oauth_mcp' || (status?.orderMode && status.orderMode !== 'A'))
      return '此账户不跟踪止盈止损。确认只提交入场委托，不会自动平仓。';
    return '仅长桥非 OAuth 的 A 模式支持跟踪。成交后按成交价等比例调整阈值，仅提醒，不自动平仓。';
  }
  function effectiveEntryPrice() {
    if (currentOrderType() === 'LO' && $('entry-price').value !== '') {
      const entered = Number($('entry-price').value);
      if (Number.isFinite(entered) && entered >= priceTick()) return entered;
    }
    const latest = Number(state.quote?.price);
    return Number.isFinite(latest) && latest > 0 ? latest : null;
  }
  function levels() {
    return { entryPrice: effectiveEntryPrice(), stopLossPrice: $('stop-loss').value, takeProfitPrice: $('take-profit').value };
  }
  function updatePreview() {
    const values = levels();
    const entry = Number(values.entryPrice), sl = Number(values.stopLossPrice), tp = Number(values.takeProfitPrice);
    const sign = currentDirection() === 'buy' ? 1 : -1;
    const risk = (entry - sl) * sign, reward = (tp - entry) * sign;
    $('rr-preview').textContent = entry > 0 && sl > 0 && tp > 0 ? risk > 0 && reward > 0 ? 'R:R 1 : ' + number(reward / risk) + ' · 风险 ' + number(risk / entry * 100) + '% / 收益 ' + number(reward / entry * 100) + '%' : 'SL / TP 必须位于入场价的正确方向' : 'R:R — · 填写入场、止损与止盈价';
    lineControls();
    const isMarket = currentOrderType() === 'MO';
    const hasEntry = isMarket ? values.entryPrice > 0 : ($('entry-price').value !== '' && values.entryPrice > 0);
    if (!values.stopLossPrice && !values.takeProfitPrice && !hasEntry) values.entryPrice = null;
    chart?.setLevels({ ...values, direction: currentDirection(), editable: !!state.token && !state.busy && !readOnly() && !pendingOrder }, state.protections.filter(item => current(item) && item.status === 'active'));
  }
  function traceLink(kind, id) {
    const a = node('a', '查看依据与逐步评论 ↗');
    a.href = '/dashboard/decisions.html?kind=' + kind + '&id=' + encodeURIComponent(id);
    a.target = '_blank'; a.rel = 'noopener';
    return a;
  }
  function renderSignals() {
    const host = $('signal-feed'); host.replaceChildren();
    const rows = state.deliveries.map(delivery => ({ delivery, signal: state.signals.find(signal => signal.id === delivery.signalId) }));
    state.signals.filter(signal => !state.deliveries.some(delivery => delivery.signalId === signal.id)).forEach(signal => rows.push({ signal }));
    if (!rows.length) host.append(node('p', '暂无信号', 'empty'));
    rows.forEach(({ signal, delivery }) => {
      if (!signal) return;
      const card = node('article', null, 'feed-card' + (signal.id === state.selected?.signalId ? ' selected' : ''));
      const title = button(signal.symbol + ' · ' + (signal.direction === 'long' ? '做多' : '做空') + ' · ' + number(signal.confidence) + '%', 'load-signal', delivery?.id || signal.id);
      title.className = 'feed-title'; title.disabled = false;
      card.append(title, node('p', signal.reasoning || 'AI 交易建议'), node('p', stamp(signal.createdAt) + ' · ' + (delivery?.status || signal.status) + (expiry(signal) ? ' · 已失效' : ''), 'muted'));
      card.append(traceLink('signal', signal.id));
      const risk = delivery?.riskCheckResult;
      if (risk) card.append(node('p', '风控 ' + risk.status + ' · ' + [...(risk.warningMessages || []), ...(risk.blockReasons || [])].join('；'), risk.status === 'pass' ? 'muted' : 'negative'));
      if (delivery) {
        const actions = node('div', null, 'actions');
        actions.append(button('Confirm 下单', 'confirm', delivery.id, !actionable(delivery)), button('Adjust 调整', 'adjust', delivery.id, !actionable(delivery)), button('Ignore 忽略', 'ignore', delivery.id, !actionable(delivery, true)));
        card.append(actions);
      }
      host.append(card);
    });
  }
  function sortNews(items) {
    const timestamp = value => { const time = value == null ? NaN : new Date(value).getTime(); return Number.isFinite(time) ? time : -Infinity; };
    return items.sort((a, b) => timestamp(b.newsItem.publishedAt) - timestamp(a.newsItem.publishedAt) || timestamp(b.newsItem.createdAt) - timestamp(a.newsItem.createdAt)).slice(0, 50);
  }
  function renderNews() {
    state.news = sortNews(state.news);
    const host = $('news-feed'); host.replaceChildren();
    const available = state.news.filter(({ newsItem }) => !window.NewsQualityFilter.isDemoNews(newsItem));
    const visibleNews = priorityOnly ? available.filter(({ newsItem }) => window.NewsQualityFilter.priorityNews(newsItem).pass) : available;
    if (!visibleNews.length) host.append(node('p', state.news.length ? '暂无高信号资讯' : '等待实时资讯推送', 'empty'));
    const events = new Map();
    const byHeadline = new Map();
    const byEvent = new Map();
    for (const row of visibleNews) {
      const item = row.newsItem;
      const time = Date.parse(item.publishedAt || item.createdAt);
      const title = window.NewsQualityFilter.headlineKey(item);
      const copy = byHeadline.get(title);
      const duplicate = copy && Number.isFinite(time) && Math.abs(time - copy.time) < 86400000;
      const key = byEvent.get(item.eventKey) || (duplicate ? copy.key : item.eventKey || item.id);
      if (title && !duplicate) byHeadline.set(title, { key, time });
      if (item.eventKey) byEvent.set(item.eventKey, key);
      if (!events.has(key)) events.set(key, { ...row, sources: new Map() });
      const group = events.get(key);
      for (const source of item.timeline || []) if (!window.NewsQualityFilter.isDemoNews(source)) group.sources.set(source.id, source);
      group.sources.set(row.newsItem.id, row.newsItem);
    }
    $('news-filter-count').textContent = (priorityOnly ? '精选 ' : '全部 ') + events.size + ' 个事件';
    events.forEach(({ newsItem, analysis, sources }) => {
      const isVip = newsItem.source === 'vip_social' || /^\[VIP[·•]/.test((newsItem.title || '').trim());
      const card = node('article', null, isVip ? 'feed-card vip-card' : 'feed-card');
      const headRow = node('div', null, 'feed-card-badges');
      if (isVip) headRow.append(node('span', '🔴 VIP 突发', 'vip-badge'));
      headRow.append(node('span', '事件', 'news-tag news-tag-event'));
      card.append(headRow);
      const symbol = analysis?.symbol || newsItem.symbols?.[0];
      if (symbol && chartMarkets.includes(analysis?.market || newsItem.market)) {
        const title = button(newsItem.title, 'load-news', newsItem.id); title.className = 'feed-title'; title.disabled = false; card.append(title);
      } else card.append(node('strong', newsItem.title));

      const impact = newsItem.impactAnalysis;
      if (impact) {
        const box = node('div', null, 'news-impact-box');
        const dirCls = impact.direction === 'bullish' ? 'dir-bull' : impact.direction === 'bearish' ? 'dir-bear' : 'dir-two';
        const header = node('div', null, 'news-impact-head');
        header.append(node('span', '方向分析', 'news-tag news-tag-analysis'), node('span', impact.directionLabel || '双向波动 ⚖️', 'news-dir-badge ' + dirCls));
        box.append(header);
        if (impact.analysis) box.append(node('p', impact.analysis, 'news-impact-text'));
        if (Array.isArray(impact.symbols) && impact.symbols.length) {
          const symRow = node('div', null, 'news-impact-symbols');
          symRow.append(node('span', '涉及标的：', 'muted'));
          impact.symbols.slice(0, 5).forEach(sym => {
            const chip = button(sym, 'load-impact-symbol', sym);
            chip.className = 'news-sym-chip';
            chip.disabled = false;
            chip.title = '点击在图表查看 ' + sym;
            symRow.append(chip);
          });
          box.append(symRow);
        }
        card.append(box);
      } else if (analysis?.summary || newsItem.aiSummary) {
        card.append(node('p', analysis?.summary || newsItem.aiSummary || '', 'muted'));
      }
      card.append(node('p', (newsItem.source || '') + ' · ' + stamp(newsItem.publishedAt), 'muted'));
      const addSource = (host, item) => {
        if (!item.url) return;
        try {
          const url = new URL(item.url);
          if (!['https:', 'http:'].includes(url.protocol)) return;
          const link = node('a', '阅读原文 ↗');
          link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; host.append(link);
        } catch { /* Invalid source URL: omit the link. */ }
      };
      if (sources.size > 1) {
        const rows = [...sources.values()].sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
        const details = node('details');
        details.append(node('summary', rows.length + ' 篇报道 · 最早 ' + stamp(rows[0].publishedAt)));
        for (const item of rows) {
          const entry = node('p', stamp(item.publishedAt) + ' · ' + item.source + ' · ' + item.title + ' ', 'muted');
          addSource(entry, item);
          details.append(entry);
        }
        card.append(details);
      } else addSource(card, newsItem);
      host.append(card);
    });
  }
  const reconciliationInputs = new Map();
  function orderMessage(order) {
    if (order.reviewRequired) return '待核对 · ' + (order.failureMessage || '券商成交记录存在冲突');
    if (order.status === 'handoff') return '待操作，请前往券商完成委托';
    if (order.status === 'notify_only') {
      const text = { pending: '待发送', sent: '已发送', failed: '发送失败', unknown: '发送结果待核实' };
      return '仅提醒，未提交委托 · ' + (text[order.notificationState] || text.unknown);
    }
    if (order.status === 'reconciliation') return '待核对，请先向券商确认，勿重复提交';
    return ({ submitted: '已提交委托', partial_filled: '部分成交', filled: '已成交',
      pending: '等待处理', cancelled: '已撤单', failed: '委托失败' })[order.status] || order.status;
  }
  function protectionCloseState(p) {
    const pending = ['pending', 'submitted', 'partial_filled', 'reconciliation'];
    const entry = p.entryOrderId && state.orders.find(order => order.id === p.entryOrderId);
    const exit = state.orders.find(order => (order.reviewRequired || pending.includes(order.status)) && (
      order.id === p.takeProfitOrderId || (order.orderRole === 'exit' && (
        order.protectionId === p.id || (p.entryOrderId && order.parentOrderId === p.entryOrderId)
      ))
    ));
    const id = exit?.id || p.takeProfitOrderId;
    if (entry?.reviewRequired || exit?.reviewRequired ||
        (p.stopLossOrderId && state.orders.some(order => order.id === p.stopLossOrderId && order.reviewRequired))) {
      return { label: '请先核对券商结果，勿重复平仓', id };
    }
    if (p.status === 'pending_entry') return { label: '等待入场成交' };
    if (exit || p.status === 'triggered') {
      const label = exit?.status === 'reconciliation' ? '请先核对券商结果，勿重复平仓'
        : id ? '平仓委托处理中' : '止损已触发';
      return { label, id };
    }
    if (entry && pending.includes(entry.status)) return { label: '等待入场单最终成交数量' };
    if (state.requested.has('protection:' + p.id)) return { label: '已请求平仓，等待回报' };
    return { label: '保护跟踪中', canClose: p.status === 'active' && Number(p.quantity) > 0 };
  }
  function renderMonitor() {
    const orders = $('active-orders'); orders.replaceChildren();
    const active = orderView === 'history' ? state.orders : state.orders.filter(order => order.reviewRequired || ['pending', 'submitted', 'partial_filled', 'reconciliation', 'handoff', 'notify_only'].includes(order.status));
    if (!active.length) orders.append(node('p', orderView === 'history' ? '暂无订单历史' : '暂无活动委托', 'empty'));
    active.forEach(order => {
      const card = node('article', null, 'monitor-card');
      card.append(node('strong', order.symbol + ' · ' + (order.direction === 'buy' ? '买入' : '卖出')), node('p', orderMessage(order) + ' · ' + number(order.filledQuantity || 0) + ' / ' + number(order.quantity) + ' · ' + (order.orderRole || 'entry'), 'muted'));
      const deepLink = window.DashUtils.safeUrl(order.deepLink, true);
      if (deepLink) { const link = node('a', 'Mode B · 打开券商 ↗', 'secondary'); link.href = deepLink; link.target = '_blank'; link.rel = 'noopener noreferrer'; card.append(link); }
      card.append(node('p', stamp(order.createdAt) + (order.failureMessage ? ' · ' + order.failureMessage : ''), 'muted'));
      const cancellable = !order.reviewRequired && order.executionMode === 'A' && !/^(?:LB-)?(?:MANUAL|DEEPLINK)-/i.test(order.brokerOrderId) && (!order.orderRole || order.orderRole === 'entry') && ['submitted', 'partial_filled'].includes(order.status) && order.brokerOrderId && !order.deepLink;
      if (cancellable) card.append(button(state.requested.has('order:' + order.id) ? '已请求撤单 · 等待回报' : 'Cancel Order · 撤单', 'cancel', order.id, state.requested.has('order:' + order.id)));
      if (order.status === 'reconciliation' || order.reviewRequired) {
        const actions = node('div', null, 'actions');
        const resolving = state.requested.has('reconcile:' + order.id);
        let fields = reconciliationInputs.get(order.id);
        if (!fields || fields.version !== order.version) {
          const qty = node('input');
          qty.type = 'number'; qty.min = String(order.filledQuantity || 0); qty.max = String(order.quantity);
          qty.step = '0.000001'; qty.placeholder = '券商累计成交量';
          const ref = node('input');
          ref.maxLength = 256; ref.placeholder = '核对依据或回执编号';
          fields = { qty, ref, version: order.version };
          reconciliationInputs.set(order.id, fields);
        }
        card.append(fields.qty, fields.ref);
        actions.append(
          button(resolving ? '处理中…' : '标记已撤单/解锁', 'resolve-reconciliation-cancelled', order.id, resolving),
          button(resolving ? '处理中…' : '标记已成交/解锁', 'resolve-reconciliation-filled', order.id, resolving),
        );
        card.append(actions);
      }
      orders.append(card);
    });
    const protections = $('active-protections'); protections.replaceChildren();
    const live = state.protections.filter(item => ['active', 'pending_entry', 'triggered'].includes(item.status));
    if (!live.length) protections.append(node('p', '暂无活动保护', 'empty'));
    live.forEach(p => {
      const card = node('article', null, 'monitor-card');
      const close = protectionCloseState(p);
      const title = button(p.symbol + ' · ' + close.label, 'load-protection', p.id); title.className = 'feed-title'; title.disabled = false;
      card.append(title, node('p', '数量 ' + number(p.quantity) + ' · Entry ' + price(p.entryPrice)), node('p', 'SL ' + price(p.stopLossPrice) + ' / TP ' + price(p.takeProfitPrice) + ' / 移动 ' + number(p.trailingStopPct) + '%', 'muted'));
      if (close.id) card.append(node('p', '平仓单号 ' + close.id, 'muted'));
      if (p.status === 'active') card.append(button(close.canClose ? '手动平仓' : '暂不可平仓', 'close', p.id, !close.canClose));
      protections.append(card);
    });
    chart?.setActivity(state.orders.filter(current), state.signals.filter(current));
    updatePreview();
  }
  function render() { renderSignals(); renderMonitor(); syncTicket(); renderBrokerAccounts(); }

  function renderBenchmarks() {
    const filters = $('benchmark-filters');
    if (!filters.children.length) {
      Object.entries({ all: '全部', ...marketLabels }).forEach(([group, label]) => {
        const filter = node('button', null, 'secondary'); filter.type = 'button'; filter.dataset.group = group;
        filter.append(node('span', label, 'benchmark-filter-label'));
        filter.dataset.compactLabel = { eu: '欧股', kr: '韩股' }[group] || label;
        filter.setAttribute('aria-label', label);
        filter.setAttribute('aria-controls', 'benchmark-strip');
        filter.addEventListener('click', () => { benchmarkFilter = group; $('benchmark-strip').scrollLeft = 0; renderBenchmarks(); });
        filters.append(filter);
      });
    }
    Array.from(filters.children).forEach(filter => filter.setAttribute('aria-pressed', String(benchmarkFilter === filter.dataset.group)));
    const host = $('benchmark-strip'); host.replaceChildren();
    state.benchmarks.filter(item => benchmarkFilter === 'all' || benchmarkGroup(item) === benchmarkFilter).forEach(item => {
      const card = node('button', null, 'benchmark-card'); card.type = 'button';
      const group = benchmarkGroup(item);
      card.dataset.group = group || 'index';
      card.dataset.marketLabel = marketLabels[group] || '大盘指数';
      card.setAttribute('aria-pressed', String(current(item)));
      const change = item.changePct;
      const hasChange = change != null && change !== '' && Number.isFinite(Number(change));
      card.append(node('strong', item.name || item.symbol, 'benchmark-label'), node('span', item.symbol, 'benchmark-symbol muted'), node('strong', benchmarkPrice(item.quote?.price, item.display)), node('span', hasChange ? (change >= 0 ? '+' : '') + number(change) + '%' : '—', 'benchmark-change ' + (hasChange ? change >= 0 ? 'positive' : 'negative' : 'muted')));
      card.setAttribute('title', [item.name || item.symbol, item.symbol, card.dataset.marketLabel, item.display?.description].filter(Boolean).join(' · '));
      card.setAttribute('aria-label', card.dataset.marketLabel + ' · ' + card.textContent);
      card.addEventListener('click', () => {
        newTicket(); changeSymbol(item.symbol, item.market); quoteReceived(item.quote);
      });
      host.append(card);
    });
    const summary = $('macro-rate-spread');
    const spread = state.benchmarks.find(item => item.rateSpread)?.rateSpread;
    summary.hidden = !spread || !['all', 'macro'].includes(benchmarkFilter);
    summary.textContent = spread ? spread.label + '：' + (Number.isFinite(spread.value) ? (spread.value > 0 ? '+' : '') + number(spread.value) + ' bp' : '—') + '（13周作为3M参考）' : '';
  }
  async function refreshBenchmarks() {
    const session = state.session, revision = ++benchmarkRevision;
    $('benchmarks-status').textContent = '正在刷新基准行情…';
    try {
      const data = await api('/api/market/benchmarks');
      if (session !== state.session || revision !== benchmarkRevision) return;
      if (!Array.isArray(data)) throw new Error('基准行情响应无效');
      state.benchmarks = data.filter(item => item && typeof item.symbol === 'string' && item.symbol.trim() && chartMarkets.includes(item.market));
      renderBenchmarks();
      $('benchmarks-status').textContent = state.benchmarks.length ? '点击查看图表 · 更新 ' + new Date().toLocaleTimeString('zh-CN') : '暂无基准行情，稍后点击刷新重试';
    } catch (error) {
      if (session !== state.session || revision !== benchmarkRevision || error.name === 'AbortError') return;
      state.benchmarks = []; renderBenchmarks();
      $('benchmarks-status').textContent = '基准行情暂不可用，稍后点击刷新重试';
    }
  }

  async function api(path, body, signal = sessionAbort.signal, method = body === undefined ? 'GET' : 'POST') {
    const response = await window.MarketAuth.fetch(path, { method, cache: 'no-store', headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal });
    if (response.status === 204 && response.ok) return null;
    if (response.status === 401) { throw new Error('登录已过期，请重新登录。'); }
    let data;
    try { data = await response.json(); } catch { throw new Error('服务响应无效，请刷新状态后检查。'); }
    if (!response.ok) {
      const details = data.details;
      const messages = Array.isArray(details) ? details.map(item => item.message) : [...(details?.warningMessages || []), ...(details?.blockReasons || [])];
      throw new Error((data.error || 'HTTP ' + response.status) + (messages.length ? ' · ' + messages.join('；') : ''));
    }
    return data;
  }
  const riskKeys = ['customSinglePositionLimit', 'customTotalPositionLimit', 'customSingleOrderLimit', 'maxDailyLossPct', 'defaultStopLossPct', 'defaultTakeProfitPct', 'maxOpenPositions'];
  let watchlist = [], rules = [], analysis = null;
  let watchlistSaving = null;
  let stockSearchResults = [], stockSearchRevision = 0, stockSearchTimer, stockSearchAbort;
  let riskLoaded = false, rulesLoaded = false, brokerLoaded = false, futuStatus = null, binanceBound = false;
  let analysisRevision = 0, newsReadyAt = 0, newsTimer;
  const featureBusy = new Map();
  function featureStatus(id, message, error = false) {
    $(id).textContent = message; $(id).className = 'hint ' + (error ? 'negative' : 'muted');
  }
  function featureControls() {
    const auth = !!state.token;
    dailyReviewControls();
    preMarketControls();
    $('quant-backtest-fields').disabled = !auth || backtestBusy || scanBusy;
    $('quant-backtest-run').disabled = !auth || backtestBusy || scanBusy;
    $('quant-scan-run').disabled = !auth || backtestBusy || scanBusy;
    $('quant-backtest-plot').disabled = !auth || backtestBusy || !backtest || !current(backtest) || !chart;
    $('broker-binance-oauth-start').disabled = !auth || featureBusy.has('binance');
    $('broker-binance-disconnect').disabled = !auth || !binanceBound || featureBusy.has('binance');
    $('broker-oauth-start').disabled = !auth || featureBusy.has('broker');
    $('broker-oauth-region').disabled = !auth || featureBusy.has('broker');
    $('broker-futu-oauth-start').disabled = !auth || featureBusy.has('futu');
    $('broker-futu-disconnect').disabled = !auth || featureBusy.has('futu') || futuStatus?.source !== 'user';
    $('broker-open').disabled = !auth; $('risk-open').disabled = !auth;
    $('rule-nl-open').disabled = !auth;
    $('rule-nl-text').disabled = !auth || featureBusy.has('rules') || featureBusy.has('nl');
    $('rule-nl-parse').disabled = !auth || featureBusy.has('rules') || featureBusy.has('nl');
    $('watchlist-add').disabled = !auth || featureBusy.has('watchlist') || watchlist.some(current);
    $('watchlist-add').textContent = watchlistSaving && current(watchlistSaving) ? '加入中…' : watchlist.some(current) ? '⭐ 已加入自选' : '⭐ 加入自选';
    $('stock-search').disabled = !auth;
    $('stock-search-submit').disabled = !auth;
    renderStockSearchResults();
    $('news-refresh').disabled = !auth || featureBusy.has('news') || Date.now() < newsReadyAt;
    $('analyze').disabled = !auth || featureBusy.has('analysis');
    const signal = analysis?.technicalSignal;
    $('analysis-fill').disabled = !auth || readOnly() || !signal || !['buy', 'sell'].includes(signal.action) || ![signal.suggestedEntryPrice, signal.suggestedStopLossPrice, signal.suggestedTakeProfitPrice].every(value => Number(value) > 0);
    $('broker-fields').disabled = !auth || !brokerLoaded || featureBusy.has('broker');
    $('manual-position-fields').disabled = !auth || !brokerLoaded || featureBusy.has('broker');
    $('risk-fields').disabled = !auth || !riskLoaded || featureBusy.has('risk');
    $('rule-fields').disabled = !auth || !rulesLoaded || featureBusy.has('rules') || featureBusy.has('nl');
    $('rules-evaluate-all').disabled = !auth || !rulesLoaded || featureBusy.has('rules');
  }
  // Every feature request is tied to the authenticated session. Mutations are serialized per feature.
  async function featureTask(key, statusId, task) {
    if (!state.token || featureBusy.has(key)) return;
    const session = state.session;
    const run = Symbol(key);
    const active = () => session === state.session && featureBusy.get(key) === run;
    featureBusy.set(key, run); featureControls();
    try { await task(active); }
    catch (error) { if (active() && error.name !== 'AbortError') featureStatus(statusId, error.message, true); }
    finally { if (active()) {
      featureBusy.delete(key);
      if (key === 'watchlist') renderWatchlist();
      if (key === 'rules') renderRules();
      featureControls();
    } }
  }
  function renderWatchlist() {
    const host = $('watchlist-items'); host.replaceChildren();
    watchlist.forEach(item => {
      const row = node('div', null, 'watchlist-item');
      const load = button((item.alias || item.symbol) + ' · ' + item.market.toUpperCase() + ' · ' + price(item.quote?.price) + (item.changePct == null ? '' : ' / ' + number(item.changePct) + '%'), 'watch-load', item.id);
      load.disabled = false; load.setAttribute('aria-pressed', String(current(item)));
      load.addEventListener('click', () => { newTicket(); changeSymbol(item.symbol, item.market); quoteReceived(item.quote); });
      const remove = button('✕', 'watch-remove', item.id, featureBusy.has('watchlist'));
      remove.setAttribute('aria-label', '移除自选 ' + item.symbol);
      remove.addEventListener('click', () => { void updateWatchlist(item.id); });
      row.append(load, remove); host.append(row);
    });
    featureControls();
  }
  async function loadWatchlist() {
    await featureTask('watchlist', 'watchlist-status', async active => {
      const data = await api('/api/market/watchlist');
      if (!active()) return;
      if (!Array.isArray(data)) throw new Error('自选列表响应无效');
      watchlist = data; renderWatchlist(); featureStatus('watchlist-status', watchlist.length ? '点击自选查看行情' : '暂无自选，点击加入当前标的');
    });
  }
  async function updateWatchlist(id, stock) {
    const target = stock || { symbol: state.symbol, market: state.market };
    const searchRevision = stockSearchRevision;
    const status = (message, error = false) => {
      featureStatus('watchlist-status', message, error);
      if (stock && searchRevision === stockSearchRevision) featureStatus('stock-search-status', message, error);
    };
    await featureTask('watchlist', 'watchlist-status', async active => {
      let success = '';
      watchlistSaving = id ? null : target;
      status(id ? '正在移除自选…' : '正在加入自选 · ' + target.symbol + '…');
      renderWatchlist();
      try {
        if (id) {
          await api('/api/market/watchlist/' + encodeURIComponent(id), undefined, sessionAbort.signal, 'DELETE');
          if (!active()) return;
          watchlist = watchlist.filter(item => item.id !== id);
          success = '已移除自选';
        } else {
          const saved = await api('/api/market/watchlist', { symbol: target.symbol, market: target.market,
            ...(stock ? { alias: stock.name.slice(0, 64) } : {}) });
          if (!active()) return;
          upsert(watchlist, saved);
          watchlistSaving = null;
          success = '已加入自选 · ' + saved.symbol;
          if (stock) { newTicket(); changeSymbol(saved.symbol, saved.market); }
        }
        renderWatchlist(); status(success);
        const data = await api('/api/market/watchlist');
        if (!active()) return;
        if (!Array.isArray(data)) throw new Error('自选列表响应无效');
        watchlist = data; renderWatchlist();
      } catch (error) {
        if (active() && error.name !== 'AbortError') status(success ? success + '；列表刷新失败 · ' + error.message : error.message + ' · 请重试。', true);
      } finally {
        if (active()) watchlistSaving = null;
      }
    });
  }
  function cancelStockSearch() {
    clearTimeout(stockSearchTimer); stockSearchAbort?.abort(); stockSearchAbort = null; stockSearchRevision++;
  }
  function renderStockSearchResults() {
    const host = $('stock-search-results'); host.replaceChildren();
    host.hidden = !stockSearchResults.length;
    stockSearchResults.forEach(stock => {
      const existing = watchlist.some(item => item.market === stock.market && sameSymbol(item.symbol, stock.symbol, stock.market));
      const saving = watchlistSaving?.market === stock.market && sameSymbol(watchlistSaving.symbol, stock.symbol, stock.market);
      const row = node('li', null, 'stock-search-result');
      const description = node('div');
      const title = stock.nameCn && stock.nameCn !== stock.name
        ? stock.nameCn + ' · ' + stock.name
        : (stock.nameCn || stock.name);
      description.append(node('strong', title), node('p', stock.symbol + ' · ' + stock.market.toUpperCase() + ' · ' + stock.exchange + ' · ' + stock.type, 'muted hint'));
      const add = button(saving ? '加入中…' : existing ? '查看自选' : '+ 加入自选', 'stock-search-add', stock.symbol, !state.token || featureBusy.has('watchlist'));
      add.setAttribute('aria-busy', String(saving));
      add.setAttribute('aria-label', (existing ? '查看自选 ' : '加入自选 ') + stock.name + ' ' + stock.symbol);
      add.addEventListener('click', () => {
        if (add.disabled || !state.token || featureBusy.has('watchlist')) return;
        if (existing) { newTicket(); changeSymbol(stock.symbol, stock.market); }
        else void updateWatchlist(undefined, stock);
      });
      row.append(description, add); host.append(row);
    });
  }
  async function searchStocks() {
    cancelStockSearch();
    const q = $('stock-search').value.trim();
    stockSearchResults = []; renderStockSearchResults();
    if (!state.token || !q) { featureStatus('stock-search-status', ''); return; }
    const session = state.session, revision = stockSearchRevision;
    const active = () => session === state.session && revision === stockSearchRevision;
    const controller = new AbortController(); stockSearchAbort = controller;
    featureStatus('stock-search-status', '正在搜索…');
    try {
      const data = await api('/api/market/search?' + new URLSearchParams({ q }), undefined, controller.signal);
      if (!active()) return;
      if (!Array.isArray(data.results)) throw new Error('搜索结果响应无效');
      stockSearchResults = data.results; renderStockSearchResults();
      featureStatus('stock-search-status', (data.fallback ? '在线搜索暂不可用，显示本地常用股票。' : '') + (data.results.length ? '点击加入自选并查看行情' : '未找到匹配股票，请尝试其他代码或公司名称。'));
    } catch (error) {
      if (active() && error.name !== 'AbortError') featureStatus('stock-search-status', error.message + ' · 请重试搜索。', true);
    } finally { if (active()) stockSearchAbort = null; }
  }
  function scheduleStockSearch() {
    cancelStockSearch(); stockSearchResults = []; renderStockSearchResults();
    featureStatus('stock-search-status', '');
    if (state.token && $('stock-search').value.trim()) stockSearchTimer = setTimeout(() => { void searchStocks(); }, 300);
  }
  function tickNewsCooldown() {
    clearTimeout(newsTimer);
    const seconds = Math.ceil((newsReadyAt - Date.now()) / 1000);
    $('news-refresh').textContent = seconds > 0 ? '🔄 ' + seconds + 's 后可刷新' : '🔄 立即抓新闻';
    featureControls();
    if (seconds > 0) newsTimer = setTimeout(tickNewsCooldown, 1000);
  }
  async function refreshNews() {
    if (Date.now() < newsReadyAt) return;
    await featureTask('news', 'news-refresh-status', async active => {
      featureStatus('news-refresh-status', '正在抓取新闻…');
      const data = await api('/api/market/news/refresh', {});
      if (!active()) return;
      newsReadyAt = Date.now() + Math.max(0, Number(data.retryAfterMs) || 15000);
      tickNewsCooldown();
      const incoming = (data.recentNews || []).map(newsItem => ({ newsItem, analysis: state.news.find(row => row.newsItem.id === newsItem.id)?.analysis }));
      state.news.forEach(item => { if (!incoming.some(row => row.newsItem.id === item.newsItem.id)) incoming.push(item); });
      state.news = sortNews(incoming); renderNews();
      featureStatus('news-refresh-status', data.cooldown ? '抓取冷却中，已更新最近新闻。' : '抓取完成 · 新增 ' + number(data.persistedCount || 0) + ' 条');
    });
  }
  function clearAnalysis() {
    analysisRevision++; analysis = null; featureBusy.delete('analysis');
    $('analysis-result').replaceChildren(); featureStatus('analysis-status', '选择标的后点击智能分析'); featureControls();
  }
  async function analyzeSymbol() {
    if (!state.token || featureBusy.has('analysis')) return;
    const revision = ++analysisRevision;
    const request = { symbol: state.symbol, market: state.market, timeframe: state.timeframe, includeAi: $('analysis-include-ai').checked };
    await featureTask('analysis', 'analysis-status', async active => {
      featureStatus('analysis-status', '正在分析 ' + request.symbol + '…');
      const data = await api('/api/market/analyze', request);
      if (!active() || revision !== analysisRevision) return;
      analysis = data;
      const signal = data.technicalSignal || {}, boll = data.bollinger?.latest;
      const host = $('analysis-result'); host.replaceChildren();
      host.append(node('strong', '评分 ' + number(signal.score) + ' / 100 · ' + (signal.bias || '—') + ' · ' + (signal.action || 'hold')),
        node('p', 'RSI(14) ' + number(data.rsi?.latest?.value) + ' · BOLL 下轨 ' + price(boll?.lower) + ' / 中轨 ' + price(boll?.middle) + ' / 上轨 ' + price(boll?.upper)),
        node('p', '入场 ' + price(signal.suggestedEntryPrice) + ' / SL ' + price(signal.suggestedStopLossPrice) + ' / TP ' + price(signal.suggestedTakeProfitPrice)));
      const reasons = node('ul'); (signal.reasons || []).forEach(reason => reasons.append(node('li', reason))); host.append(reasons);
      if (request.includeAi) host.append(node('p', data.aiSynthesis?.status === 'completed' ? 'AI 综合解读：' + data.aiSynthesis.summary : 'AI 综合解读暂不可用 · ' + (data.aiSynthesis?.reason || 'unavailable')));
      host.append(data.decisionId ? traceLink('technical', data.decisionId) :
        node('p', '本次分析未归档，请检查数据库迁移 023。', 'negative'));
      chart?.setData(data); quoteReceived(data.quote); renderMonitor(); updatePreview();
      featureStatus('analysis-status', request.symbol + ' · ' + request.timeframe + ' · 技术评分为启发式参考');
    });
  }
  function fillAnalysis() {
    if ($('analysis-fill').disabled || !analysis) return;
    const signal = analysis.technicalSignal;
    newTicket(); $('direction').value = signal.action; $('order-type').value = 'LO';
    $('entry-price').value = signal.suggestedEntryPrice; $('stop-loss').value = signal.suggestedStopLossPrice; $('take-profit').value = signal.suggestedTakeProfitPrice;
    syncTicket(); featureStatus('analysis-status', '买卖点已带入委托单，请核对后提交。');
  }
  async function beginBrokerOAuth(automatic = false) {
    await featureTask('broker', 'broker-status', async active => {
      // Persist before starting a network request so reloads and failed callbacks cannot loop.
      try { sessionStorage.setItem(oauthGuardKey, 'pending'); }
      catch { if (automatic) return; }
      const result = await api('/api/account/broker/longbridge/oauth/start', { region: $('broker-oauth-region').value || 'global' });
      if (!active()) return;
      const destination = new URL(result.authorizeUrl);
      if (destination.protocol !== 'https:' && !(destination.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname))) throw new Error('授权地址无效');
      window.location.assign(destination.toString());
    });
  }
  function showBinanceStatus(status) {
    state.brokerStatuses.binance = status; renderBrokerAccounts();
    binanceBound = status.source === 'user' || status.connected || status.oauthNeedsReauth;
    featureStatus('broker-binance-status', status.oauthNeedsReauth ? '币安授权已失效，请重新 OAuth 登录' : status.connected ? '币安已连接 · OAuth MCP' : '尚未绑定币安账户');
    featureControls();
  }
  async function loadBinanceStatus(active) {
    try {
      const status = await api('/api/account/broker/binance');
      if (active()) showBinanceStatus(status);
    } catch (error) {
      if (active() && error.name !== 'AbortError') featureStatus('broker-binance-status', error.message, true);
    }
  }
  async function beginBinanceOAuth() {
    await featureTask('binance', 'broker-binance-status', async active => {
      const result = await api('/api/account/broker/binance/oauth/start', {});
      if (!active()) return;
      const destination = new URL(result.authorizeUrl);
      if (destination.protocol !== 'https:' && !(destination.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname))) throw new Error('授权地址无效');
      window.location.assign(destination.toString());
    });
  }
  async function disconnectBinance() {
    await featureTask('binance', 'broker-binance-status', async active => {
      const result = await api('/api/account/broker/binance', undefined, sessionAbort.signal, 'DELETE');
      if (!active()) return;
      showBinanceStatus(result.binanceStatus);
      void refreshOverview();
    });
  }
  async function reconnectBroker() {
    const session = state.session;
    try {
      const status = await api('/api/account/broker/longbridge');
      if (session !== state.session) return;
      showBrokerStatus(status);
      let attempted = true;
      try { attempted = !!sessionStorage.getItem(oauthGuardKey); } catch { /* Automatic redirects require a durable loop guard. */ }
      if ($('broker-auto-redirect').checked && !oauthReturned && !attempted &&
        (status.connected === false || status.oauthNeedsReauth === true)) await beginBrokerOAuth(true);
    } catch (error) {
      if (session === state.session && error.name !== 'AbortError') featureStatus('broker-status', error.message, true);
    }
  }
  function showFutuStatus(status) {
    state.brokerStatuses.futu = status; renderBrokerAccounts();
    futuStatus = status;
    featureStatus('broker-futu-status', status.oauthNeedsReauth ? '富途授权已失效，请重新 OAuth 登录' :
      status.connected ? '富途已连接 · ' + (status.authType === 'oauth_mcp' ? 'OAuth MCP' : '已绑定账户') : '尚未绑定富途账户');
    featureControls();
  }
  async function loadFutu(active) {
    if (featureBusy.has('futu')) return;
    const status = await api('/api/account/broker/futu');
    if (active()) showFutuStatus(status);
  }
  async function beginFutuOAuth() {
    await featureTask('futu', 'broker-futu-status', async active => {
      // A slow status read must neither block login nor overwrite its fallback link.
      featureBusy.delete('futu-status');
      featureStatus('broker-futu-status', '正在打开富途授权页…');
      const result = await api('/api/account/broker/futu/oauth/start', {});
      if (!active()) return;
      const destination = new URL(result.authorizeUrl);
      if (destination.username || destination.password || (destination.protocol !== 'https:' &&
        !(destination.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname)))) throw new Error('授权地址无效');
      const message = node('span', '正在跳转，也可点击：');
      const link = node('a', '打开富途授权页 ↗');
      link.href = destination.toString(); link.target = '_blank'; link.rel = 'noopener noreferrer';
      $('broker-futu-status').replaceChildren(message, link);
      try { window.location.assign(destination.toString()); }
      catch { message.textContent = '自动跳转未完成，请点击：'; }
    });
  }
  async function disconnectFutu() {
    await featureTask('futu', 'broker-futu-status', async active => {
      featureBusy.delete('futu-status');
      const result = await api('/api/account/broker/futu', undefined, sessionAbort.signal, 'DELETE');
      if (active()) { showFutuStatus(result.futuStatus); void refreshOverview(); }
    });
  }
  function clearBrokerSecrets() { ['appKey', 'appSecret', 'accessToken'].forEach(key => { $('broker-' + key).value = ''; }); }
  function showBrokerStatus(status) {
    state.brokerStatuses.longbridge = status; renderBrokerAccounts();
    featureStatus('broker-status', status.oauthNeedsReauth ? '长桥授权已失效，请重新 OAuth 登录' : status.connected ? '已连接 · ' + (status.authType === 'oauth_mcp' ? 'OAuth / ' + status.region : '来源 ' + status.source) + ' · ' + (status.maskedAppKey || '') + ' · Mode ' + status.orderMode : '尚未绑定长桥账户');
    $('broker-orderMode').value = status.orderMode || 'B';
    if (status.region) $('broker-oauth-region').value = status.region;
    $('broker-disconnect').disabled = status.source !== 'user';
  }
  function showHoldings(data) {
    const account = data.accountSnapshot || {};
    const host = $('broker-holdings'); host.replaceChildren();
    (account.positions || []).forEach(item => {
      const row = node('tr');
      [item.symbol + (item.currency ? ' / ' + item.currency : ''), number(item.quantity), price(item.costPrice), price(item.currentPrice), number(item.unrealizedPnl), number(item.positionPct)].forEach(value => row.append(node('td', value)));
      host.append(row);
    });
    featureStatus('holdings-status', '长桥 · ' + (account.source || 'live') + ' · ' + stamp(account.fetchedAt) + (!(account.positions || []).length ? ' · 暂无实时持仓' : ''));
    const manual = $('manual-positions'); manual.replaceChildren();
    (data.manualPositions || []).forEach(item => {
      const row = node('article', null, 'monitor-card'); row.append(node('p', item.symbol + ' / ' + item.market + ' · 数量 ' + number(item.quantity) + ' · 成本 ' + price(item.avgCost)));
      const remove = button('删除', 'manual-remove', item.id);
      remove.addEventListener('click', () => { void brokerAction('/api/account/manual-positions/' + encodeURIComponent(item.id), undefined, 'DELETE'); });
      row.append(remove); manual.append(row);
    });
  }
  async function loadBroker(active) {
    const [status, summary] = await Promise.allSettled([api('/api/account/broker/longbridge'), api('/api/account/summary'), loadBinanceStatus(active)]);
    if (!active()) return;
    if (summary.status === 'fulfilled') { showHoldings(summary.value); showAccountSummary(summary.value); }
    else {
      $('broker-holdings').replaceChildren(); $('manual-positions').replaceChildren();
      featureStatus('holdings-status', '持仓刷新失败 · ' + summary.reason.message, true);
    }
    if (status.status === 'rejected') throw status.reason;
    brokerLoaded = true; showBrokerStatus(status.value);
  }
  async function brokerAction(path, body, method = 'POST') {
    await featureTask('broker', 'broker-status', async active => {
      try { await api(path, body, sessionAbort.signal, method); }
      finally { if (active()) clearBrokerSecrets(); }
      if (!active()) return;
      await loadBroker(active); if (active()) void refreshOverview();
    });
  }
  function showRisk(data) {
    $('risk-riskPreference').value = data.riskPreference;
    riskKeys.forEach(key => { $('risk-' + key).value = data[key] ?? ''; });
    const limits = data.riskLimits || {};
    $('risk-limits').textContent = '当前限制 · ' + Object.entries(limits).map(([key, value]) => key + ': ' + number(value)).join(' / ');
    riskLoaded = true;
  }
  function renderRules() {
    const host = $('rules-list'); host.replaceChildren();
    if (!rules.length) host.append(node('p', '暂无交易规则', 'empty'));
    rules.forEach(rule => {
      const card = node('article', null, 'monitor-card');
      card.append(node('strong', rule.name + ' · ' + rule.symbol + ' / ' + rule.market), node('p', (rule.enabled ? '已启用' : '已停用') + ' · ' + (rule.dryRun ? '模拟' : '信号提醒') + ' · ' + rule.conditionType + ' ' + Object.values(rule.conditionParams || {}).join(' / ')), node('p', 'signal_only · ' + rule.direction + ' · ' + number(rule.positionPct) + '% · SL ' + number(rule.stopLossPct) + '% / TP ' + number(rule.takeProfitPct) + '%'));
      const actions = node('div', null, 'actions');
      [['评估', 'evaluate'], [rule.enabled ? '停用' : '启用', 'toggle'], ['删除', 'delete']].forEach(([label, action]) => {
        const control = button(label, 'rule-' + action, rule.id, featureBusy.has('rules'));
        control.addEventListener('click', () => { void ruleAction(action, rule); }); actions.append(control);
      });
      card.append(actions); host.append(card);
    });
  }
  async function loadRules(active) {
    const data = await api('/api/rules');
    if (!active()) return;
    if (!Array.isArray(data)) throw new Error('规则列表响应无效');
    rules = data; rulesLoaded = true; renderRules();
  }
  async function ruleAction(action, rule, body) {
    await featureTask('rules', 'rules-status', async active => {
      const base = '/api/rules' + (rule ? '/' + encodeURIComponent(rule.id) : '');
      let result;
      if (action === 'evaluate') result = await api(base + '/evaluate', {});
      else if (action === 'all') result = await api('/api/rules/evaluate-all', {});
      else if (action === 'toggle') await api(base, { enabled: !rule.enabled }, sessionAbort.signal, 'PUT');
      else if (action === 'delete') await api(base, undefined, sessionAbort.signal, 'DELETE');
      else await api(base, body);
      if (!active()) return;
      featureStatus('rules-status', result ? (result.results || [result]).map(item => (item.ruleId || '') + ' · ' + item.status + (item.error ? ' · ' + item.error : '')).join('；') || '没有可评估的规则' : '规则已保存');
      await loadRules(active);
    });
    renderRules();
  }
  function syncRuleThreshold() {
    const type = $('rule-conditionType').value;
    const priceRule = ['price_above', 'price_below'].includes(type);
    const usesThreshold = priceRule || ['rsi_oversold', 'rsi_overbought', 'tech_score_above'].includes(type);
    $('rule-threshold').disabled = !usesThreshold;
    $('rule-threshold').required = priceRule;
    $('rule-threshold').min = priceRule ? '0.000001' : '0';
    if (priceRule) $('rule-threshold').removeAttribute('max'); else $('rule-threshold').max = '100';
  }
  async function parseNaturalRule() {
    if (featureBusy.has('rules')) return;
    await featureTask('nl', 'rule-nl-preview', async active => {
      featureStatus('rule-nl-preview', '正在解析…');
      const data = await api('/api/rules/parse-nl', { text: $('rule-nl-text').value.trim() });
      if (!active()) return;
      const rule = data.rule;
      ['name', 'symbol', 'market', 'conditionType', 'actionType', 'direction', 'positionPct', 'stopLossPct', 'takeProfitPct', 'trailingStopPct'].forEach(key => { $('rule-' + key).value = rule[key] == null ? '' : String(rule[key]); });
      $('rule-dryRun').checked = rule.dryRun;
      $('rule-threshold').value = String(rule.conditionParams.price ?? rule.conditionParams.threshold ?? rule.conditionParams.score ?? '');
      syncRuleThreshold();
      featureStatus('rule-nl-preview', [data.explanation, ...(data.warnings || []), '已填入下方表单，确认后点击创建规则，再点击评估。'].join('；'));
    });
  }
  let symbolNameTimer = null;
  let symbolNameAbort = null;
  let symbolNameRevision = 0;
  function renderSymbolName(nameCn) {
    const el = $('symbol-name');
    if (!el) return;
    const text = typeof nameCn === 'string' ? nameCn.trim() : '';
    el.textContent = text;
    el.title = text;
    el.hidden = !text;
  }
  function cancelSymbolNameLookup() {
    clearTimeout(symbolNameTimer);
    symbolNameAbort?.abort();
    symbolNameAbort = null;
    symbolNameRevision++;
  }
  async function lookupSymbolName(rawSymbol, market) {
    cancelSymbolNameLookup();
    const trimmed = String(rawSymbol || '').trim();
    if (!state.token || !trimmed) { renderSymbolName(''); return; }
    const session = state.session, revision = symbolNameRevision;
    const active = () => session === state.session && revision === symbolNameRevision;
    const controller = new AbortController();
    symbolNameAbort = controller;
    try {
      const data = await api('/api/market/symbol-name?' + new URLSearchParams({ symbol: trimmed, market }), undefined, controller.signal);
      if (!active()) return;
      renderSymbolName(data?.nameCn || '');
    } catch {
      if (active()) renderSymbolName('');
    } finally {
      if (active()) symbolNameAbort = null;
    }
  }
  function scheduleSymbolNameLookup() {
    cancelSymbolNameLookup();
    const raw = $('symbol')?.value?.trim();
    if (!state.token || !raw) { renderSymbolName(''); return; }
    symbolNameTimer = setTimeout(() => { void lookupSymbolName($('symbol').value, $('market').value); }, 250);
  }
  function resetFeatures() {
    clearBacktest();
    scanRevision++; scanBusy = false; $('quant-scan-results').replaceChildren(); featureStatus('quant-scan-status', '');
    cancelStockSearch(); stockSearchResults = []; $('stock-search').value = ''; featureStatus('stock-search-status', '');
    cancelSymbolNameLookup(); renderSymbolName('');
    featureBusy.clear(); watchlistSaving = null; watchlist = []; rules = []; riskLoaded = false; rulesLoaded = false; brokerLoaded = false; futuStatus = null; binanceBound = false;
    newsReadyAt = 0; clearTimeout(newsTimer); clearAnalysis(); clearBrokerSecrets();
    ['broker-modal', 'risk-modal'].forEach(id => { if ($(id).open) $(id).close(); });
    ['broker-holdings', 'manual-positions', 'rules-list', 'risk-limits'].forEach(id => $(id).replaceChildren());
    ['broker-status', 'broker-futu-status', 'broker-binance-status', 'holdings-status', 'risk-status', 'rules-status', 'watchlist-status', 'news-refresh-status', 'rule-nl-preview'].forEach(id => featureStatus(id, ''));
    riskKeys.forEach(key => { $('risk-' + key).value = ''; });
    ['manual-symbol', 'manual-quantity', 'manual-avgCost', 'rule-name', 'rule-symbol', 'rule-threshold', 'rule-stopLossPct', 'rule-takeProfitPct', 'rule-trailingStopPct', 'rule-nl-text'].forEach(id => { $(id).value = ''; });
    $('risk-riskPreference').value = 'balanced'; $('manual-market').value = 'us';
    $('rule-market').value = 'us'; $('rule-conditionType').value = 'price_above'; $('rule-actionType').value = 'signal_only';
    $('rule-direction').value = 'buy'; $('rule-positionPct').value = '10'; $('rule-dryRun').checked = true; syncRuleThreshold();
    renderWatchlist(); tickNewsCooldown(); featureControls();
  }

  function settingsStatus(message, error = false) {
    $('notification-settings-status').textContent = message;
    $('notification-settings-status').className = 'hint ' + (error ? 'negative' : 'muted');
  }
  function settingsControls() {
    const busyOrLoggedOut = !state.token || notificationBusy;
    const disabled = busyOrLoggedOut || !notificationSettings;
    $('notification-settings-fields').disabled = busyOrLoggedOut;
    $('notification-settings-save').disabled = disabled;
    $('notification-test').disabled = disabled;
    $('notification-settings-open').disabled = !state.token;
  }
  function dailyReviewControls() {
    $('daily-review-open').disabled = !state.token;
    $('daily-review-push').disabled = !state.token || !dailyReview || dailyReviewBusy;
  }
  function renderDailyReview(review) {
    dailyReview = review;
    $('daily-review-title').textContent = review.title;
    $('daily-review-generated').textContent = '生成时间：' + stamp(review.generatedAt) + ' · 可用行情 ' + review.benchmarksCount + ' 项';
    const host = $('daily-review-sections'); host.replaceChildren();
    review.sections.forEach(section => {
      const card = node('section', null, 'daily-review-section');
      card.append(node('h3', section.title));
      const list = node('ul'); section.items.forEach(item => list.append(node('li', item)));
      card.append(list); host.append(card);
    });
  }
  async function openDailyReview() {
    if (!state.token || $('daily-review-modal').open) return;
    const session = state.session, revision = ++dailyReviewRevision;
    dailyReview = null; dailyReviewBusy = true;
    $('daily-review-sections').replaceChildren(); $('daily-review-generated').textContent = '';
    $('daily-review-modal').showModal(); dailyReviewControls();
    featureStatus('daily-review-status', '正在生成每日复盘…');
    try {
      const review = await api('/api/trade/market-review');
      if (session !== state.session || revision !== dailyReviewRevision) return;
      renderDailyReview(review); featureStatus('daily-review-status', '已加载，可按已保存的通知偏好推送。');
    } catch (error) {
      if (session === state.session && revision === dailyReviewRevision && error.name !== 'AbortError') featureStatus('daily-review-status', error.message, true);
    } finally {
      if (session === state.session && revision === dailyReviewRevision) { dailyReviewBusy = false; dailyReviewControls(); }
    }
  }
  async function pushDailyReview() {
    if (!state.token || !dailyReview || dailyReviewBusy) return;
    const session = state.session, revision = dailyReviewRevision;
    dailyReviewBusy = true; dailyReviewControls(); featureStatus('daily-review-status', '正在推送…');
    try {
      const data = await api('/api/trade/market-review/push', {});
      if (session !== state.session || revision !== dailyReviewRevision) return;
      renderDailyReview(data.review);
      const deliveries = Object.entries(data.results || {});
      const labels = { sent: '已发送', failed: '失败', skipped: '已跳过' };
      featureStatus('daily-review-status', deliveries.length
        ? deliveries.map(([channel, result]) => channel + '：' + (labels[result.status] || '未知')).join(' · ')
        : '未启用通知渠道，请在通知设置中配置。', deliveries.some(([, result]) => result.status === 'failed'));
    } catch (error) {
      if (session === state.session && revision === dailyReviewRevision && error.name !== 'AbortError') featureStatus('daily-review-status', error.message, true);
    } finally {
      if (session === state.session && revision === dailyReviewRevision) { dailyReviewBusy = false; dailyReviewControls(); }
    }
  }
  function clearDailyReview() {
    dailyReviewRevision++; dailyReview = null; dailyReviewBusy = false;
    $('daily-review-sections').replaceChildren(); $('daily-review-generated').textContent = '';
    $('daily-review-title').textContent = '每日市场复盘'; featureStatus('daily-review-status', ''); dailyReviewControls();
  }
  function preMarketControls() {
    const auth = !!state.token;
    const editable = auth && !!preMarketSettings && !preMarketBusy;
    $('pre-market-open').disabled = !auth;
    for (const field of ['enable-hk', 'enable-us', 'strategy-prompt', 'tab-hk', 'tab-us', 'save-settings', 'push']) {
      $('pre-market-' + field).disabled = !editable;
    }
    $('pre-market-refresh').disabled = !auth || preMarketBusy;
    $('pre-market-refresh').textContent = preMarketSettings ? '生成 / 刷新报告' : '重新加载设置';
    $('pre-market-tab-hk').classList.toggle('active', preMarketMarket === 'hk');
    $('pre-market-tab-us').classList.toggle('active', preMarketMarket === 'us');
  }
  function displayPreMarketSettings(settings) {
    if (!Array.isArray(settings?.enabledMarkets) || typeof settings?.strategyPrompt !== 'string') {
      throw new Error('盘前设置无效，请重新加载。');
    }
    preMarketSettings = settings;
    $('pre-market-strategy-prompt').value = settings.strategyPrompt;
    $('pre-market-enable-hk').checked = settings.enabledMarkets.includes('hk');
    $('pre-market-enable-us').checked = settings.enabledMarkets.includes('us');
  }
  function preMarketPromptOverride() {
    const prompt = $('pre-market-strategy-prompt').value.trim();
    return prompt === preMarketSettings.strategyPrompt ? undefined : prompt;
  }
  function samePreMarketMarkets(left, right) {
    return Array.isArray(right) && ['hk', 'us'].every(m => left.includes(m) === right.includes(m));
  }
  function renderPreMarketReport(report) {
    $('pre-market-title').textContent = report.title;
    const aiTag = report.aiStatus === 'completed'
      ? ('AI 研判已生成' + (report.aiModel ? ' (' + report.aiModel + ')' : ''))
      : (report.aiStatus === 'failed' ? 'AI 暂不可用，已展示结构化数据' : '未配置 AI，展示结构化数据');
    $('pre-market-generated').textContent = '生成时间：' + stamp(report.generatedAt) + ' · 可用行情 ' + report.benchmarksCount + ' 项 · ' + aiTag;
    const host = $('pre-market-sections'); host.replaceChildren();
    (report.sections || []).forEach(section => {
      const card = node('section', null, 'daily-review-section');
      card.append(node('h3', section.title));
      const list = node('ul'); (section.items || []).forEach(item => list.append(node('li', item)));
      card.append(list); host.append(card);
    });
  }
  async function loadPreMarketReport(market = preMarketMarket) {
    if (!state.token || preMarketBusy) return;
    if (!preMarketSettings) return openPreMarket();
    preMarketMarket = market;
    const session = state.session, revision = ++preMarketRevision;
    preMarketBusy = true; preMarketControls();
    $('pre-market-sections').replaceChildren();
    featureStatus('pre-market-status', '正在生成' + (market === 'hk' ? '港股' : '美股') + '盘前宏观与大盘分析…');
    try {
      const promptVal = preMarketPromptOverride();
      const qs = new URLSearchParams({ market });
      if (promptVal !== undefined) qs.set('strategyPrompt', promptVal);
      const report = await api('/api/trade/pre-market/report?' + qs.toString());
      if (session !== state.session || revision !== preMarketRevision) return;
      renderPreMarketReport(report);
      featureStatus('pre-market-status', '报告已生成，可调整策略方向提示后刷新或立即推送。');
    } catch (error) {
      if (session === state.session && revision === preMarketRevision && error.name !== 'AbortError') {
        featureStatus('pre-market-status', error.message, true);
      }
    } finally {
      if (session === state.session && revision === preMarketRevision) { preMarketBusy = false; preMarketControls(); }
    }
  }
  async function openPreMarket() {
    if (!state.token || preMarketBusy || ($('pre-market-modal').open && preMarketSettings)) return;
    const session = state.session, revision = ++preMarketRevision;
    preMarketBusy = true;
    $('pre-market-sections').replaceChildren(); $('pre-market-generated').textContent = '';
    if (!$('pre-market-modal').open) $('pre-market-modal').showModal();
    preMarketControls();
    featureStatus('pre-market-status', '正在加载盘前分析配置…');
    try {
      const settings = await api('/api/trade/pre-market/settings');
      if (session !== state.session || revision !== preMarketRevision) return;
      displayPreMarketSettings(settings);
      preMarketBusy = false; preMarketControls();
      await loadPreMarketReport(preMarketMarket);
    } catch (error) {
      if (session === state.session && revision === preMarketRevision && error.name !== 'AbortError') {
        featureStatus('pre-market-status', error.message, true);
        preMarketBusy = false; preMarketControls();
      }
    }
  }
  async function savePreMarketSettings() {
    if (!state.token || preMarketBusy || !preMarketSettings) return;
    const session = state.session, revision = ++preMarketRevision;
    preMarketBusy = true; preMarketControls();
    featureStatus('pre-market-status', '正在保存分析策略方向…');
    const patch = { strategyPrompt: preMarketPromptOverride() };
    try {
      const enabledMarkets = [];
      if ($('pre-market-enable-hk').checked) enabledMarkets.push('hk');
      if ($('pre-market-enable-us').checked) enabledMarkets.push('us');
      if (!samePreMarketMarkets(enabledMarkets, preMarketSettings.enabledMarkets)) {
        patch.enabledMarkets = enabledMarkets;
      }
      if (patch.strategyPrompt === undefined && !patch.enabledMarkets) {
        featureStatus('pre-market-status', '设置没有变化。');
        return;
      }
      const saved = await api('/api/trade/pre-market/settings', patch, sessionAbort.signal, 'PUT');
      if (session !== state.session || revision !== preMarketRevision) return;
      displayPreMarketSettings(saved);
      featureStatus('pre-market-status', saved.enabledMarkets.length ? '盘前设置已保存。' : '已关闭所有市场的自动推送。');
    } catch (error) {
      if (session !== state.session || revision !== preMarketRevision || error.name === 'AbortError') return;
      // The server may have committed a PUT whose response was lost. Never
      // overwrite the current draft unless all edited fields are confirmed.
      const saved = await api('/api/trade/pre-market/settings').catch(() => null);
      if (session !== state.session || revision !== preMarketRevision) return;
      if (Array.isArray(saved?.enabledMarkets) && typeof saved.strategyPrompt === 'string' &&
          (patch.strategyPrompt === undefined || saved.strategyPrompt === patch.strategyPrompt) &&
          (!patch.enabledMarkets || samePreMarketMarkets(patch.enabledMarkets, saved.enabledMarkets))) {
        displayPreMarketSettings(saved);
        featureStatus('pre-market-status', '已重新读取并确认盘前设置。');
      } else {
        featureStatus('pre-market-status', error.message + ' · 保存尚未确认，已保留草稿，请重试。', true);
      }
    } finally {
      if (session === state.session && revision === preMarketRevision) { preMarketBusy = false; preMarketControls(); }
    }
  }
  function preMarketRequestId() {
    if (window.crypto.randomUUID) return window.crypto.randomUUID();
    // randomUUID is restricted to secure contexts, including localhost.
    const bytes = window.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    return Array.from(bytes, (byte, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
  }
  async function pushPreMarket() {
    if (!state.token || preMarketBusy || !preMarketSettings) return;
    const session = state.session, revision = ++preMarketRevision;
    preMarketBusy = true; preMarketControls();
    featureStatus('pre-market-status', '正在生成并推送' + (preMarketMarket === 'hk' ? '港股' : '美股') + '盘前报告…');
    try {
      const strategyPrompt = preMarketPromptOverride();
      if (preMarketPendingPush?.session !== session || preMarketPendingPush.market !== preMarketMarket ||
          preMarketPendingPush.strategyPrompt !== strategyPrompt) {
        preMarketPendingPush = { session, market: preMarketMarket, strategyPrompt, requestId: preMarketRequestId() };
      }
      const { requestId } = preMarketPendingPush;
      const body = { market: preMarketMarket, strategyPrompt, requestId };
      const data = await api('/api/trade/pre-market/push', body);
      if (session !== state.session || revision !== preMarketRevision) return;
      renderPreMarketReport(data.report);
      const deliveries = Object.entries(data.results || {});
      const labels = { sent: '已发送', failed: '失败', skipped: '已跳过', unknown: '结果待核对，请先检查接收渠道', pending: '等待发送' };
      const unresolved = deliveries.some(([, result]) => ['unknown', 'pending'].includes(result.status));
      if (!unresolved) preMarketPendingPush = null;
      featureStatus('pre-market-status', deliveries.length
        ? deliveries.map(([channel, result]) => channel + '：' + (labels[result.status] || '未知')).join(' · ')
        : '未启用通知渠道，请在通知设置中配置。', unresolved || deliveries.some(([, result]) => result.status === 'failed'));
    } catch (error) {
      if (session === state.session && revision === preMarketRevision && error.name !== 'AbortError') {
        featureStatus('pre-market-status', error.message, true);
      }
    } finally {
      if (session === state.session && revision === preMarketRevision) { preMarketBusy = false; preMarketControls(); }
    }
  }
  function clearPreMarket() {
    preMarketRevision++; preMarketBusy = false; preMarketSettings = null;
    if (preMarketPendingPush?.session !== state.session) preMarketPendingPush = null;
    $('pre-market-strategy-prompt').value = '';
    $('pre-market-enable-hk').checked = $('pre-market-enable-us').checked = false;
    $('pre-market-sections').replaceChildren(); $('pre-market-generated').textContent = '';
    $('pre-market-title').textContent = '🌅 盘前市场分析报告'; featureStatus('pre-market-status', ''); preMarketControls();
  }
  function clearSettings() {
    notificationRevision++; notificationSettings = null; notificationBusy = false;
    notificationFields.forEach(field => { const input = $('notification-' + field); input.value = ''; input.placeholder = '未设置'; });
    notificationChannels.forEach(channel => {
      $('notification-channel-' + channel).checked = false;
      $('notification-status-' + channel).textContent = '';
      $('notification-status-' + channel).className = 'channel-badge';
    });
    notificationEvents.forEach(event => { $('notification-event-' + event).checked = true; });
    $('notification-events').hidden = true;
    $('notification-test-results').replaceChildren(); settingsStatus(''); settingsControls();
  }
  function displaySettings(settings) {
    notificationSettings = settings;
    notificationChannels.forEach(channel => {
      $('notification-channel-' + channel).checked = (settings.notificationChannels || []).includes(channel);
      const configured = settings.configured?.[channel] === true;
      $('notification-status-' + channel).textContent = configured ? '已配置' : '未配置';
      $('notification-status-' + channel).className = 'channel-badge ' + (configured ? 'positive' : 'muted');
    });
    notificationFields.forEach(field => {
      const input = $('notification-' + field);
      // API masks are display-only. Never copy one into an editable value.
      input.value = ''; input.placeholder = settings[field] ? '******** · 已设置，留空保留' : '未设置';
    });
    $('notification-events').hidden = !settings.notificationPreferences;
    notificationEvents.forEach(event => { $('notification-event-' + event).checked = settings.notificationPreferences?.events?.[event] !== false; });
  }
  function closeSettings() {
    $('notification-settings').close();
    clearSettings();
  }
  async function openSettings() {
    if (!state.token || $('notification-settings').open) return;
    clearSettings(); $('notification-settings').showModal();
    const session = state.session, revision = notificationRevision;
    settingsStatus('正在加载通知设置…');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const onSessionAbort = () => controller?.abort();
    sessionAbort.signal?.addEventListener?.('abort', onSessionAbort, { once: true });
    let timedOut = false;
    const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, 8000) : null;
    try {
      const settings = await api('/api/trade/notifications/settings', undefined, controller ? controller.signal : sessionAbort.signal);
      if (session !== state.session || revision !== notificationRevision) return;
      displaySettings(settings); settingsStatus('已加载设置。');
    } catch (error) {
      if (session === state.session && revision === notificationRevision) {
        if (timedOut) settingsStatus('加载设置超时，可直接填写并保存新设置。', true);
        else if (error.name !== 'AbortError') settingsStatus(error.message + ' · 可直接填写并保存新设置。', true);
      }
    } finally {
      if (timer) clearTimeout(timer);
      sessionAbort.signal?.removeEventListener?.('abort', onSessionAbort);
      if (session === state.session && revision === notificationRevision) settingsControls();
    }
  }
  async function saveSettings() {
    if (!state.token || !notificationSettings || notificationBusy) return;
    const body = { notificationChannels: notificationChannels.filter(channel => $('notification-channel-' + channel).checked) };
    notificationFields.forEach(field => {
      const value = $('notification-' + field).value.trim();
      // Every input starts empty, so a non-empty value is a user replacement.
      if (value && !/^\*+$/.test(value)) body[field] = value;
    });
    const preferences = notificationSettings.notificationPreferences;
    if (preferences && notificationEvents.some(event => $('notification-event-' + event).checked !== (preferences.events?.[event] !== false))) {
      body.notificationPreferences = { ...preferences, events: { ...preferences.events } };
      notificationEvents.forEach(event => { body.notificationPreferences.events[event] = $('notification-event-' + event).checked; });
    }
    const session = state.session, revision = notificationRevision;
    notificationBusy = true; settingsControls(); settingsStatus('正在保存…'); $('notification-test-results').replaceChildren();
    try {
      const settings = await api('/api/trade/notifications/settings', body, sessionAbort.signal, 'PUT');
      if (session !== state.session || revision !== notificationRevision) return;
      displaySettings(settings); settingsStatus('通知设置已保存。');
    } catch (error) {
      if (session === state.session && revision === notificationRevision && error.name !== 'AbortError') settingsStatus(error.message, true);
    } finally {
      if (session === state.session && revision === notificationRevision) { notificationBusy = false; settingsControls(); }
    }
  }
  async function testNotifications() {
    if (!state.token || !notificationSettings || notificationBusy) return;
    const session = state.session, revision = notificationRevision;
    notificationBusy = true; settingsControls(); settingsStatus('正在发送测试通知…');
    const host = $('notification-test-results'); host.replaceChildren();
    try {
      const data = await api('/api/trade/notifications/test', {});
      if (session !== state.session || revision !== notificationRevision) return;
      const results = Object.entries(data.results || {});
      results.forEach(([channel, result]) => {
        const row = node('div', null, 'notification-result');
        row.append(node('strong', channel), node('span', result.status + (result.error ? ' · ' + result.error : ''), { sent: 'positive', failed: 'negative', skipped: 'muted' }[result.status] || 'muted'));
        host.append(row);
      });
      settingsStatus(results.length ? '测试完成，请查看各渠道结果。' : '没有可测试的已启用渠道。');
    } catch (error) {
      if (session === state.session && revision === notificationRevision && error.name !== 'AbortError') settingsStatus(error.message, true);
    } finally {
      if (session === state.session && revision === notificationRevision) { notificationBusy = false; settingsControls(); }
    }
  }
  function syncDesktopToggle() {
    const supported = typeof window.Notification === 'function' && window.isSecureContext !== false;
    const permission = supported ? window.Notification.permission : 'default';
    $('desktop-notifications').disabled = !supported;
    $('desktop-notifications').checked = supported && desktopEnabled && permission === 'granted';
    $('desktop-notifications-status').textContent = !supported ? '需支持通知的浏览器与安全连接' : permission === 'denied' ? '已阻止，请在浏览器网站设置中允许' : desktopEnabled && permission === 'granted' ? '已开启' : '已关闭';
  }
  async function toggleDesktop() {
    const enabled = $('desktop-notifications').checked;
    $('desktop-notifications').disabled = true;
    try {
      let permission = window.Notification?.permission;
      if (enabled && permission === 'default') permission = await window.Notification.requestPermission();
      desktopEnabled = enabled && permission === 'granted';
      try { localStorage.setItem('mp_desktop_notifications', String(desktopEnabled)); } catch { /* Optional persistence. */ }
    } catch { desktopEnabled = false; }
    syncDesktopToggle();
  }
  function desktopNotification(type, data) {
    if (!desktopEnabled || window.Notification?.permission !== 'granted') return;
    const labels = { signal: 'AI 信号', order: '订单回报', protection: '持仓保护' };
    const item = type === 'signal' ? data?.signal : data;
    if (!labels[type] || !item?.id) return;
    try {
      const session = state.session;
      const alert = new window.Notification('MarketPlayer · ' + labels[type], {
        body: [item.symbol, item.direction, item.status, type === 'signal' ? item.reasoning : ''].filter(Boolean).join(' · ').slice(0, 240),
        tag: 'market-player:' + type + ':' + item.id,
      });
      desktopAlerts.add(alert);
      alert.onclose = () => desktopAlerts.delete(alert);
      alert.onclick = () => { if (session === state.session) window.focus(); alert.close(); desktopAlerts.delete(alert); };
    } catch { /* A browser may expose Notification but reject the desktop constructor. */ }
  }
  async function refreshOverview() {
    if (!state.token || overviewPending) return;
    overviewPending = true;
    // A snapshot that began before a close completed must not unlock the button.
    const closesToRefresh = state.busy ? [] : [...state.requested].filter(key => key.startsWith('protection:'));
    void refreshBenchmarks();
    const session = state.session;
    try {
      const [overview, summary] = await Promise.allSettled([api('/api/trade/overview'), api('/api/account/summary')]);
      if (session !== state.session) return;
      showAccountSummary({ ...(overview.status === 'fulfilled' ? overview.value : {}), ...(summary.status === 'fulfilled' ? summary.value : {}) });
      if (overview.status === 'rejected') throw overview.reason;
      const data = overview.value;
      if (Array.isArray(data.protections)) closesToRefresh.forEach(key => state.requested.delete(key));
      // Merge an overview with WS updates received while the forced snapshot was in flight.
      ['signals', 'deliveries', 'orders', 'protections'].forEach(key => {
        const incoming = data[key] || [];
        const updates = state.overviewEvents?.[key] || [];
        updates.forEach(item => upsert(incoming, item));
        state[key] = incoming;
      });
      const news = (data.recentNews || []).map(newsItem => ({ ...state.news.find(row => row.newsItem.id === newsItem.id), newsItem }));
      // Retain live articles not persisted yet, plus events arriving during the request.
      [...(state.overviewEvents.news || []), ...state.news].slice().reverse().forEach(item => {
        const i = news.findIndex(row => row.newsItem.id === item.newsItem.id);
        if (i >= 0) news[i] = { ...news[i], analysis: item.analysis || news[i].analysis };
        else news.unshift(item);
      });
      state.news = sortNews(news);
      renderNews();
      if (pendingSignalId) {
        const signalId = pendingSignalId;
        pendingSignalId = null;
        let signal = state.signals.find(item => item.id === signalId);
        if (!signal) {
          // Dashboard administrators can inspect signals outside their personal deliveries.
          // Reuse the admin inventory; its authorization remains enforced by the API.
          try {
            const signals = await api('/api/admin/dashboard/signals?limit=100');
            if (session !== state.session) return;
            signal = signals.find(item => item.id === signalId);
            if (signal) upsert(state.signals, signal);
          } catch (error) {
            if (session !== state.session || error.name === 'AbortError') return;
          }
        }
        if (signal) fillTicket(signal, state.deliveries.find(item => item.signalId === signal.id));
        else notice('未找到可访问的信号，已按链接选择市场和标的。', true);
      }
      $('auth-status').textContent = '账户已认证';
      if ($('notice').textContent === '正在加载交易数据…') notice('交易数据已更新。');
      render();
    } catch (error) {
      if (session === state.session && error.name !== 'AbortError') { $('account-source').textContent = '快照刷新失败 · 数据可能已过时'; notice(error.message, true); }
    } finally {
      if (session === state.session) { overviewPending = false; state.overviewEvents = {}; }
    }
  }
  function quoteReceived(quote, display = state.benchmarks.find(current)?.display) {
    if (!quote || !current(quote) || !Number.isFinite(quote.price) || (state.market !== 'macro' && quote.price <= 0)) return;
    if (state.quote?.timestamp > quote.timestamp) return;
    state.quote = quote;
    $('quote-price').textContent = benchmarkPrice(quote.price, display || quote.display);
    const change = Number(quote.prevClose) > 0 ? (quote.price / quote.prevClose - 1) * 100 : quote.changePct;
    $('quote-change').textContent = change == null ? '—' : (change >= 0 ? '+' : '') + number(change) + '%';
    $('quote-change').className = change == null ? 'muted' : change >= 0 ? 'positive' : 'negative';
    chart?.setQuote(quote);
    resolveSignalLevels();
    autoFillLimitPrice();
    if (currentOrderType() === 'MO') {
      $('market-price-hint').textContent = '按市价成交（预估价 = 最新价 ' + (state.quote?.price > 0 ? price(state.quote.price) : '—') + '）';
    }
    updatePreview();
  }
  let chartNotice;
  async function loadChart(preserveRange = false) {
    if (!state.token || !chart) return;
    chartAbort?.abort(); chartAbort = new AbortController();
    const abort = chartAbort;
    const session = state.session;
    const revision = ++chartRevision;
    const sessionSignal = sessionAbort.signal;
    const cancel = () => abort.abort();
    sessionSignal.addEventListener('abort', cancel, { once: true });
    $('chart-status').textContent = '加载 ' + state.symbol + ' / ' + state.timeframe + '…';
    try {
      const data = await api('/api/market/candlesticks?' + new URLSearchParams({ symbol: state.symbol, market: state.market, timeframe: state.timeframe }), undefined, abort.signal);
      if (session !== state.session || revision !== chartRevision) return;
      const range = preserveRange ? chart?.priceChart.timeScale().getVisibleLogicalRange() : null;
      chart?.setData(data);
      if (range) chart.priceChart.timeScale().setVisibleLogicalRange(range);
      quoteReceived(data.quote, data.display);
      state.symbolName = data.nameCn || null;
      renderSymbolName(state.symbolName);
      if (chartNotice && $('notice').textContent === chartNotice) notice('');
      chartNotice = null;
      const symbolHeading = state.symbolName ? state.symbol + ' (' + state.symbolName + ')' : state.symbol;
      $('chart-status').textContent = data.candlesticks.length ? symbolHeading + ' · ' + state.timeframe + ' · 更新 ' + new Date().toLocaleTimeString('zh-CN') + ' · 可绘制委托线' : '暂无 K 线数据';
      const metrics = $('chip-metrics'); metrics.replaceChildren();
      const chips = data.chipDistribution;
      [['平均成本', price(chips?.avgCost)], ['获利比例', chips ? number(chips.profitRatio * 100) + '%' : '—'], ['70% 集中度', chips ? number(chips.concentration70 * 100) + '%' : '—'], ['90% 集中度', chips ? number(chips.concentration90 * 100) + '%' : '—'], ['支撑位', price(chips?.supportLevel)], ['压力位', price(chips?.resistanceLevel)]].forEach(([label, value]) => { const cell = node('div', label, 'muted'); cell.append(node('strong', value)); metrics.append(cell); });
      renderMonitor();
    } catch (error) {
      if (session === state.session && revision === chartRevision && error.name !== 'AbortError') {
        const message = state.market === 'index' && error.message === 'Invalid symbol for market'
          ? '未识别该指数。可输入 DJI、SPX、HSI 等，查询个股请切换到对应市场。' : error.message;
        $('chart-status').textContent = '行情加载失败 · ' + message;
        chartNotice = message;
        notice(message, true);
      }
    } finally { sessionSignal.removeEventListener('abort', cancel); }
  }
  function subscribe(type, symbol = state.symbol, market = state.market) {
    // Benchmark charts refresh over HTTP; the socket only accepts trading markets.
    if (!tradingMarkets.includes(market)) return;
    if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ type, market, symbols: [symbol] }));
  }
  function connectSocket() {
    if (!state.token) return;
    const session = state.session;
    const url = new URL('/ws', location.href); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Pass credentials via Sec-WebSocket-Protocol, keeping them out of URLs and access logs.
    const socket = new WebSocket(url, ['bearer', state.token]); state.socket = socket;
    setWsStatus('连接中', 'connecting');
    socket.onmessage = event => {
      if (session !== state.session || socket !== state.socket) return;
      let message; try { message = JSON.parse(event.data); } catch { return; }
      const data = message.data;
      if (message.type === 'ready') { reconnectAttempt = 0; setWsStatus('已连接', 'connected'); subscribe('subscribe'); void refreshOverview(); void loadChart(true); }
      else if (message.type === 'quote') quoteReceived(data);
      else if (message.type === 'error') notice(data?.message || '行情订阅失败', true);
      else if (message.type === 'news' && data?.newsItem) {
        if (overviewPending) { state.overviewEvents.news ||= []; state.overviewEvents.news = [data, ...state.overviewEvents.news.filter(item => item.newsItem.id !== data.newsItem.id)]; }
        state.news = sortNews([data, ...state.news.filter(item => item.newsItem.id !== data.newsItem.id)]);
        renderNews();
      }
      else if (['signal', 'delivery', 'order', 'protection'].includes(message.type)) {
        const save = (key, item) => { upsert(state[key], item); if (overviewPending) { state.overviewEvents[key] ||= []; upsert(state.overviewEvents[key], item); } };
        if (message.type === 'signal') { save('signals', data?.signal); save('deliveries', data?.delivery); }
        else save({ delivery: 'deliveries', order: 'orders', protection: 'protections' }[message.type], data);
        desktopNotification(message.type, data);
        render();
        if (['order', 'protection'].includes(message.type)) void refreshOverview();
      }
    };
    socket.onclose = event => {
      if (session !== state.session || socket !== state.socket) return;
      if (event.code === 1008) { window.MarketAuth.clear(); notice('会话已过期，请重新登录。', true); return; }
      setWsStatus('已断开 · 重连中', 'disconnected');
      reconnectTimer = setTimeout(connectSocket, Math.min(30000, 1000 * 2 ** reconnectAttempt++));
    };
    socket.onerror = () => { if (session === state.session) setWsStatus('连接异常', 'error'); };
  }
  function changeSymbol(symbol, market) {
    if (!symbol || !chartMarkets.includes(market)) return;
    invalidateTicket();
    clearBacktest();
    subscribe('unsubscribe');
    cancelSymbolNameLookup();
    state.symbol = chartSymbol(symbol, market); state.market = market; state.quote = null; state.symbolName = null;
    $('symbol').value = state.symbol; $('market').value = market;
    renderSymbolName('');
    $('quote-price').textContent = '—'; $('quote-change').textContent = '—'; $('chip-metrics').replaceChildren();
    clearAnalysis(); renderWatchlist();
    chart?.clear(); subscribe('subscribe'); syncTicket(); renderBenchmarks(); void loadChart();
  }
  function newTicket() {
    invalidateTicket();
    state.selected = null; state.pendingLevels = null;
    ['entry-price', 'stop-loss', 'take-profit', 'trailing-stop'].forEach(id => { $(id).value = ''; });
    $('override-warning').checked = false;
    syncTicket(); renderSignals();
  }
  function fillTicket(signal, delivery) {
    state.selected = signal.id ? { id: delivery?.id, signalId: signal.id } : null;
    $('direction').value = ['long', 'buy'].includes(signal.direction) ? 'buy' : 'sell';
    $('size-mode').value = 'positionPct'; updateSizeMode(); $('order-size').value = delivery?.adjustedPositionPct || signal.suggestedPositionPct || 5;
    $('entry-price').value = signal.entryPrice || '';
    $('stop-loss').value = signal.stopLossPrice || '';
    $('take-profit').value = signal.takeProfitPrice || '';
    $('trailing-stop').value = signal.trailingStopPct || '';
    $('override-warning').checked = false;
    changeSymbol(signal.symbol, signal.market);
    // Some persisted signals only carry percentages. Resolve against the quote once,
    // keeping later live ticks from moving a user's chosen ticket levels.
    state.pendingLevels = { signal, session: state.session };
    resolveSignalLevels();
    render();
  }
  function resolveSignalLevels() {
    const pending = state.pendingLevels;
    if (!pending || pending.session !== state.session || !current(pending.signal)) return;
    const reference = Number($('entry-price').value || state.quote?.price);
    if (!(reference > 0)) return;
    const signal = pending.signal;
    const sign = $('direction').value === 'buy' ? 1 : -1;
    if (!$('entry-price').value) $('entry-price').value = reference;
    if (!$('stop-loss').value && Number(signal.stopLossPct) > 0) $('stop-loss').value = Number((reference * (1 - sign * signal.stopLossPct / 100)).toFixed(6));
    if (!$('take-profit').value && Number(signal.takeProfitPct) > 0) $('take-profit').value = Number((reference * (1 + sign * signal.takeProfitPct / 100)).toFixed(6));
    state.pendingLevels = null; updatePreview();
  }
  function updateSizeMode() {
    const quantity = $('size-mode').value === 'quantity';
    const crypto = state.activeBroker === 'binance';
    $('order-size').min = quantity ? (crypto ? '0.00000001' : '1') : '0.01'; $('order-size').step = quantity ? (crypto ? 'any' : '1') : '0.01';
    if (quantity) $('order-size').removeAttribute('max'); else $('order-size').max = '100';
  }
  function orderOptions() {
    const orderType = currentOrderType();
    const body = { broker: state.activeBroker, orderType, [$('size-mode').value]: Number($('order-size').value) };
    if (orderType === 'LO' && $('entry-price').value !== '') {
      const limitPrice = Number($('entry-price').value);
      const tick = priceTick();
      if (!Number.isFinite(limitPrice) || limitPrice < tick) throw new Error('限价必须大于等于最小变动价位（' + tick + '）。');
      body.entryPrice = limitPrice;
    }
    [['stop-loss', 'stopLossPrice'], ['take-profit', 'takeProfitPrice'], ['trailing-stop', 'trailingStopPct']].forEach(([id, key]) => { if ($(id).value !== '') body[key] = Number($(id).value); });
    if ($('override-warning').checked) body.overrideWarning = true;
    const reference = orderType === 'MO' ? Number(state.quote?.price) : Number(body.entryPrice || state.quote?.price);
    const sign = currentDirection() === 'buy' ? 1 : -1;
    if (reference > 0 && ((body.stopLossPrice && (reference - body.stopLossPrice) * sign <= 0) || (body.takeProfitPrice && (body.takeProfitPrice - reference) * sign <= 0))) throw new Error('请检查止损和止盈相对入场价的方向。');
    return body;
  }
  function dismissOrderConfirmation() {
    pendingOrder = null;
    $('order-confirm-submit').disabled = true;
    if ($('order-confirm-modal').open) $('order-confirm-modal').close();
    updatePreview();
  }
  async function previewOrder(payload) {
    if (!state.token || state.busy || pendingOrder) return;
    drawTarget = null;
    const session = state.session, revision = ++orderPreviewRevision;
    // Capture estimates with the ticket, before asynchronous quotes or account updates.
    const reference = payload.entryPrice || state.quote?.price;
    const accounts = state.accountData.aggregatedAccount?.accounts;
    const account = (Array.isArray(accounts) ? accounts.find(item => item.broker === payload.broker) : accounts?.[payload.broker])
      || state.accountData[payload.broker + 'Snapshot'] || (state.accountData.accountSnapshot?.broker === payload.broker ? state.accountData.accountSnapshot : null);
    const assets = account?.accountSnapshot?.totalAssets ?? account?.totalAssets;
    const estimatedQuantity = payload.quantity ?? (assets > 0 && reference > 0 ? Math.floor(assets * payload.positionPct / 100 / reference) : null);
    state.busy = true; render();
    try {
      const preview = await api('/api/trade/orders/preview', payload) || {};
      if (session !== state.session || revision !== orderPreviewRevision) return;
      if (typeof preview.previewToken !== 'string' || !preview.previewToken.trim()) throw new Error('缺少预览凭证，请重新预览。');
      const details = preview.order || preview;
      const orderType = details.orderType || payload.orderType || 'LO';
      const isMarket = orderType === 'MO';
      const quantity = details.normalizedQuantity ?? details.adjustedQuantity ?? details.quantity ?? estimatedQuantity;
      const referencePrice = details.referencePrice ?? details.entryPrice ?? details.price ?? reference;
      const notional = details.estimatedNotional ?? details.notional ?? preview.estimatedNotional ?? (quantity != null && referencePrice > 0 ? quantity * referencePrice : null);
      const host = $('order-confirm-details'); host.replaceChildren();
      [['交易账户', brokerLabels[payload.broker] + ' · ' + payload.broker], ['标的', details.symbol || payload.symbol],
        ['方向', (details.direction || payload.direction) === 'buy' ? '买入 / 做多' : '卖出 / 做空'],
        ['委托类型', isMarket ? '市价单 (MO)' : '限价单 (LO)'],
        ['数量', quantity == null ? '待券商确定 · 资产比例 ' + number(payload.positionPct) + '%' : number(quantity, 8)],
        [isMarket ? '预估价格（最新价）' : '限价', isMarket ? '市价 · 预估 ' + price(referencePrice) : price(referencePrice)], ['预计金额', price(notional)]].forEach(([label, value]) => host.append(node('dt', label), node('dd', value)));
      const sign = payload.direction === 'buy' ? 1 : -1;
      const protection = [['止损', payload.stopLossPrice], ['止盈', payload.takeProfitPrice]];
      for (const [label, level] of protection) {
        const diff = (level - referencePrice) * sign;
        const estimate = level && referencePrice > 0
          ? '（' + number(diff / referencePrice * 100) + '%' + (quantity > 0 ? ' · 预估盈亏 ' + price(diff * quantity) : '') + '）' : '';
        host.append(node('dt', label), node('dd', level ? price(level) + estimate : '未设置'));
      }
      if (payload.trailingStopPct) host.append(node('dt', '移动止损'), node('dd', number(payload.trailingStopPct, 6) + '%'));
      $('order-confirm-protection').textContent = payload.stopLossPrice || payload.takeProfitPrice || payload.trailingStopPct
        ? protectionNote(payload.broker) + ' 预估盈亏未计费用与滑点。' : '';
      $('order-confirm-submit').textContent = payload.direction === 'buy' ? '确认买入' : '确认卖出';
      $('order-confirm-submit').className = 'primary ' + (payload.direction === 'buy' ? 'btn-buy' : 'btn-sell');
      const warnings = details.adjustmentWarnings || preview.adjustmentWarnings || [];
      $('order-confirm-lot-note').textContent = preview.lotSizeAdjustmentNote || details.lotSizeAdjustmentNote ||
        (details.lotRuleNote && ['数量按券商每手单位调整', details.lotRuleNote, ...warnings].join(' · ')) ||
        ['数量按券商每手单位调整' + (details.lotSize ?? preview.lotSize ? '（每手 ' + number(details.lotSize ?? preview.lotSize, 8) + '）' : '') + '；缺少预览数量时显示客户端估算，以最终校验为准。', ...warnings].join(' · ');
      const risk = preview.riskCheck || preview.riskCheckResult || preview.preOrderRiskCheck || {};
      const gates = preview.riskGates || risk.gates || [];
      const gateList = Array.isArray(gates) ? gates : Object.entries(gates).map(([name, value]) => typeof value === 'object' && value ? { name, ...value } : { name, status: value });
      const gateLabels = { singlePosition: '单标的仓位', totalPosition: '总仓位', dailyLoss: '当日亏损', duplicateOrder: '重复委托', brokerConnection: '券商连接' };
      const labels = Object.values(gateLabels);
      const riskHost = $('order-confirm-risk-gates'); riskHost.replaceChildren();
      const statusLabel = { pass: '通过', passed: '通过', warning: '警告', blocked: '拦截', failed: '拦截', true: '通过', false: '拦截' };
      let blocked = risk.status === 'blocked' || preview.allowed === false;
      labels.forEach((label, index) => {
        const gate = gateList[index] || {};
        const status = gate.status ?? gate.passed;
        if (['blocked', 'failed', false].includes(status)) blocked = true;
        const row = node('li', null, 'risk-gate');
        row.dataset.status = statusLabel[status] === '通过' ? 'pass' : statusLabel[status] === '拦截' ? 'blocked' : 'warning';
        row.append(node('span', gate.label || gateLabels[gate.name] || gate.name || label), node('strong', statusLabel[status] || '未提供'));
        if (gate.message || gate.reason) row.append(node('small', gate.message || gate.reason));
        riskHost.append(row);
      });
      pendingOrder = { payload: { ...payload }, previewToken: preview.previewToken, session, blocked };
      featureStatus('order-confirm-status', [blocked ? '风控拦截，无法提交。' : '请核对详情后确认下单。',
        risk.status ? '风控总状态：' + (statusLabel[risk.status] || risk.status) : '未提供完整风控结果，提交时由服务端重新校验。',
        ...(risk.warningMessages || []), ...(risk.blockReasons || [])].join(' '), blocked);
      $('order-confirm-submit').disabled = blocked;
      $('order-confirm-modal').showModal();
      $('order-confirm-cancel').focus();
    } catch (error) {
      if (session === state.session && error.name !== 'AbortError') notice('委托预览失败 · ' + error.message, true);
    } finally {
      if (session === state.session) { state.busy = false; render(); }
    }
  }
  async function submitConfirmedOrder() {
    const pending = pendingOrder;
    if (!pending || pending.blocked || !state.token || state.busy || pending.session !== state.session || !$('order-confirm-modal').open) return;
    const session = state.session;
    pendingOrder = null; // A submitted preview is single-use, including ambiguous failures.
    state.busy = true; $('order-confirm-submit').disabled = true; render();
    featureStatus('order-confirm-status', '正在提交委托…');
    try {
      const result = await api('/api/trade/orders', { ...pending.payload, confirmed: true, previewToken: pending.previewToken });
      if (session !== state.session) return;
      upsert(state.orders, result); dismissOrderConfirmation();
      notice(orderMessage(result) + ' · 请以订单及保护回报为准。');
    } catch (error) {
      if (session === state.session && error.name !== 'AbortError') featureStatus('order-confirm-status', error.message + ' · 请检查最新状态；请求不会自动重试。', true);
    } finally {
      if (session === state.session) {
        state.busy = false; $('order-confirm-submit').disabled = !pendingOrder || pendingOrder.blocked;
        render(); await refreshOverview();
      }
    }
  }
  function clearBacktest() {
    backtestRevision++; backtestBusy = false; backtest = null;
    $('quant-backtest-results').replaceChildren();
    featureStatus('quant-backtest-status', '');
    $('quant-backtest-plot').disabled = true;
    chart?.setBacktestTrades([]);
  }
  async function runBacktest() {
    if (!state.token || backtestBusy || scanBusy) return;
    const strategy = selectedQuantStrategy();
    const body = { symbol: state.symbol, market: state.market, timeframe: state.timeframe, strategy,
      commissionBps: Number($('quant-commission-bps').value), slippageBps: Number($('quant-slippage-bps').value),
      initialCapital: Number($('quant-initial-capital').value), stopLossPct: Number($('quant-stop-loss').value), takeProfitPct: Number($('quant-take-profit').value) };
    if (!strategy.conditions.length || !['AND', 'OR'].includes(strategy.operator) || !Number.isFinite(body.initialCapital) || body.initialCapital <= 0 ||
      ![body.commissionBps, body.slippageBps].every(value => Number.isFinite(value) && value >= 0 && value < 10000) ||
      ['quant-commission-bps', 'quant-slippage-bps'].some(id => $(id).value === '') || body.stopLossPct >= 100 ||
      ![body.stopLossPct, body.takeProfitPct].every(value => Number.isFinite(value) && value >= 0 && value <= 100) ||
      ['quant-stop-loss', 'quant-take-profit'].some(id => $(id).value === '')) {
      featureStatus('quant-backtest-status', '请选择策略条件并填写有效的资金、止损和止盈比例。', true); return;
    }
    if (body.stopLossPct === 0) delete body.stopLossPct;
    if (body.takeProfitPct === 0) delete body.takeProfitPct;
    clearBacktest();
    const session = state.session, revision = backtestRevision;
    backtestBusy = true; featureControls(); featureStatus('quant-backtest-status', '正在运行 ' + body.symbol + ' 历史回测…');
    try {
      const data = await api('/api/trade/quant/backtest', body);
      if (session !== state.session || revision !== backtestRevision) return;
      if (!data || typeof data !== 'object') throw new Error('回测响应无效');
      backtest = { symbol: body.symbol, market: body.market, trades: data.markers ?? data.trades ?? [] };
      const metrics = data.metrics || data;
      const host = $('quant-backtest-results');
      [['总收益率', 'totalReturnPct', '%'], ['胜率', 'winRatePct', '%'], ['最大回撤', 'maxDrawdownPct', '%'],
        ['夏普比率', 'sharpeRatio', ''], ['基准收益率', 'benchmarkReturnPct', '%'], ['超额收益 Alpha', 'alphaPct', '%'],
        ['年化收益率', 'annualizedReturnPct', '%'], ['交易次数', 'tradeCount', '']].forEach(([label, key, unit]) => {
        const card = node('div', null, 'quant-metric'); card.append(node('span', label, 'muted'), node('strong', number(metrics[key]) + (metrics[key] == null ? '' : unit))); host.append(card);
      });
      featureStatus('quant-backtest-status', body.symbol + ' · ' + body.market.toUpperCase() + ' · 回测完成');
    } catch (error) {
      if (session === state.session && revision === backtestRevision && error.name !== 'AbortError') featureStatus('quant-backtest-status', '回测失败 · ' + error.message, true);
    } finally {
      if (session === state.session && revision === backtestRevision) { backtestBusy = false; featureControls(); }
    }
  }
  async function scanWatchlist() {
    if (!state.token || scanBusy || backtestBusy) return;
    const strategy = selectedQuantStrategy();
    if (!strategy.conditions.length || !['AND', 'OR'].includes(strategy.operator)) {
      featureStatus('quant-scan-status', '请选择策略条件。', true); return;
    }
    const session = state.session, revision = ++scanRevision;
    scanBusy = true; featureControls(); $('quant-scan-results').replaceChildren();
    featureStatus('quant-scan-status', '正在扫描自选股…');
    try {
      const data = await api('/api/trade/quant/scan', { strategy, timeframe: state.timeframe });
      if (session !== state.session || revision !== scanRevision) return;
      if (!Array.isArray(data?.results)) throw new Error('扫描响应无效');
      const labels = { no_signal: '无新信号', insufficient_data: '行情不足', duplicate: '已提醒', error: '行情或策略不可用' };
      data.results.forEach(item => {
        const signals = (item.signals || []).map(signal => signal.side === 'exit' ? '退出信号 · 需手动确认' : '入场信号 · 需手动确认');
        const deliveries = Object.entries(item.notifications || {}).map(([channel, result]) => channel + ': ' + result.status);
        $('quant-scan-results').append(node('li', [item.symbol, item.market, ...signals,
          labels[item.status], ...deliveries, item.error].filter(Boolean).join(' · ')));
      });
      featureStatus('quant-scan-status', data.results.length ? '扫描完成 · ' + data.scannedCount + ' 个标的，' + data.signalCount + ' 个新信号；不会自动下单。' : '自选股为空，请先添加标的。');
    } catch (error) {
      if (session === state.session && revision === scanRevision && error.name !== 'AbortError') featureStatus('quant-scan-status', '扫描失败 · ' + error.message, true);
    } finally {
      if (session === state.session && revision === scanRevision) { scanBusy = false; featureControls(); }
    }
  }
  function plotBacktest() {
    if (!state.token || backtestBusy || !backtest || !current(backtest) || !chart) return;
    try {
      chart.setBacktestTrades(backtest.trades);
      $('show-markers').checked = true; chart.setMarkerVisibility(true);
      const message = backtest.symbol + ' · 已在图表显示回测买卖点（仅显示当前 K 线范围内的交易）';
      featureStatus('quant-backtest-status', message); notice(message);
      $('risk-modal').close();
    } catch (error) { featureStatus('quant-backtest-status', '绘制失败 · ' + error.message, true); }
  }
  async function mutate(path, body, message, pendingKey) {
    if (!state.token || state.busy) return;
    const session = state.session;
    state.busy = true; render();
    try {
      if (path === '/api/trade/orders') {
        const preview = await api('/api/trade/orders/preview', body);
        if (session !== state.session) return;
        if (!preview.previewToken || !(preview.normalizedQuantity > 0) || !(preview.price > 0) || !preview.riskCheck) throw new Error('委托预览无效，请重试');
        if (preview.riskCheck?.status === 'blocked') throw new Error((preview.riskCheck.blockReasons || []).join('；') || '风控未通过');
        const details = [preview.broker + ' · ' + preview.symbol + ' · ' + preview.direction,
          '委托数量：' + preview.normalizedQuantity + '（请求：' + preview.requestedQuantity + '）',
          '限价：' + preview.price + ' · 预计金额：' + preview.estimatedNotional,
          preview.lotRuleNote, preview.riskCheck.coverageNote, preview.confirmationCode ? '券商预览确认码：' + preview.confirmationCode : '', ...(preview.adjustmentWarnings || []), ...(preview.riskCheck?.warningMessages || []),
          '有效期至：' + preview.expiresAt, '确认提交此委托？'].filter(Boolean).join('\n');
        if (!window.confirm(details)) { notice('已取消委托'); return; }
        body = { ...body, previewToken: preview.previewToken, confirmed: true };
      }
      const result = await api(path, body);
      if (session !== state.session) return;
      if (pendingKey) state.requested.add(pendingKey);
      if (path.endsWith('/confirm') || path.endsWith('/adjust') || path === '/api/trade/orders') {
        upsert(state.orders, result);
        const deliveryId = path === '/api/trade/orders' ? null : path.split('/')[4];
        const delivery = state.deliveries.find(item => item.id === deliveryId);
        if (delivery) delivery.status = result.status === 'filled' ? 'completed'
          : ['submitted','partial_filled'].includes(result.status) ? 'order_placed' : result.status;
        message = orderMessage(result);
      }
      if (path.endsWith('/ignore')) upsert(state.deliveries, result);
      if (path.endsWith('/resolve-reconciliation')) {
        reconciliationInputs.delete(result.id);
        upsert(state.orders, result);
      }
      if (path.endsWith('/close')) {
        if (result.status === 'reconciliation') message = orderMessage(result);
        if (result.orderId) message += ' · 平仓单号 ' + result.orderId;
        if (!result.closeRequested) message = '未新增平仓委托，请核实保护状态';
      }
      notice(message + ' · 请以订单及保护回报为准。');
    } catch (error) {
      if (session === state.session && error.name !== 'AbortError') notice(error.message + ' · 请检查最新状态；请求不会自动重试。', true);
    } finally {
      if (session === state.session) { state.busy = false; render(); await refreshOverview(); }
    }
  }
  async function confirmDelivery(id) {
    if (readOnly()) { notice($('ticket-readonly').textContent, true); return; }
    const delivery = state.deliveries.find(item => item.id === id);
    if (!actionable(delivery)) return;
    const signal = state.signals.find(item => item.id === delivery.signalId);
    if (!signal || !window.confirm([brokerLabels[state.activeBroker] + ' · ' + signal.symbol + ' · ' + (signal.direction === 'long' ? '买入' : '卖出'),
      '将按原推送下单，忽略图上画线和表单调整。确认继续？'].join('\n'))) return;
    // Confirm applies original signal defaults. Adjust submits the edited ticket.
    const overrideWarning = state.selected?.id === id && $('override-warning').checked;
    await mutate('/api/trade/deliveries/' + encodeURIComponent(id) + '/confirm', { broker: state.activeBroker, ...(overrideWarning ? { overrideWarning: true } : {}) }, '已提交信号确认');
  }
  function endSession() {
    state.session++; state.token = ''; state.busy = false;
    orderPreviewRevision++; dismissOrderConfirmation();
    resetFeatures();
    if ($('notification-settings').open) $('notification-settings').close();
    if ($('daily-review-modal').open) $('daily-review-modal').close();
    if ($('pre-market-modal').open) $('pre-market-modal').close();
    clearDailyReview();
    clearPreMarket();
    clearSettings();
    desktopAlerts.forEach(alert => alert.close()); desktopAlerts.clear();
    sessionAbort.abort(); sessionAbort = new AbortController(); chartAbort?.abort();
    clearTimeout(reconnectTimer); clearInterval(overviewTimer); clearInterval(chartTimer);
    state.socket?.close(); state.socket = null; overviewPending = false;
    ['signals', 'deliveries', 'orders', 'protections', 'news', 'benchmarks'].forEach(key => { state[key] = []; });
    benchmarkFilter = 'all'; renderBenchmarks(); $('benchmarks-status').textContent = '登录后加载基准行情';
    state.overviewEvents = {}; state.requested.clear(); reconciliationInputs.clear(); state.selected = null; state.quote = null; state.pendingLevels = null;
    state.accountData = {}; state.brokerStatuses = {};
    $('auth-status').textContent = '尚未连接'; setWsStatus('未连接', 'disconnected');
    ['net-assets', 'available-cash', 'pill-net-assets'].forEach(id => { setMonetary($(id), '—'); });
    ['position-pct', 'pill-position-pct', 'quote-price', 'quote-change'].forEach(id => { $(id).textContent = '—'; });
    $('account-source').textContent = '等待账户快照'; $('chip-metrics').replaceChildren();
    $('chart-status').textContent = chartError ? '图表初始化失败 · ' + chartError : '等待行情';
    $('order-type').value = 'LO';
    setDrawerOpen(false);
    syncAuthUI();
    chart?.clear(); newTicket(); render(); renderMainPositions(); renderNews();
  }
  function startSession(token) {
    endSession(); state.token = token;
    syncAuthUI();
    settingsControls(); featureControls(); void loadWatchlist();
    $('auth-status').textContent = '验证中'; notice('正在加载交易数据…');
    render(); void refreshOverview(); void loadChart(); connectSocket(); void reconnectBroker();
    void featureTask('futu-status', 'broker-futu-status', loadFutu);
    const binanceSession = state.session; void loadBinanceStatus(() => state.session === binanceSession);
    if (query.get('longbridge_oauth') === 'error') notice('长桥授权未完成，请点击一键 OAuth 登录重试。', true);
    if (query.get('futu_oauth') === 'error') notice('富途授权未完成，请点击一键富途 OAuth 登录重试。', true);
    else if (query.get('futu_oauth') === 'success') notice('富途 OAuth 授权成功。');
    if (query.get('binance_oauth') === 'error') notice('币安授权未完成，请点击一键币安 OAuth 登录重试。', true);
    else if (query.get('binance_oauth') === 'success') notice('币安 OAuth 授权成功，已连接账户。');
    overviewTimer = setInterval(() => { if (document.hidden) return; void refreshOverview(); }, 30000);
    chartTimer = setInterval(() => { if (document.hidden) return; void loadChart(true); }, 60000);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.token) return;
    void refreshOverview();
    void loadChart(true);
  });

  try {
    chart = new window.TradeChart(setChartPrice);
  } catch (error) { chartError = error.message; $('chart-status').textContent = '图表初始化失败 · ' + chartError; }
  window.MarketAuth.mount($('auth-form'), { admin: false });
  window.MarketAuth.subscribe(token => { if (token) startSession(token); else { endSession(); notice('请使用谷歌邮箱重新登录。'); } });
  $('watchlist-add').addEventListener('click', () => { if (!$('watchlist-add').disabled) void updateWatchlist(); });
  $('stock-search-form').addEventListener('submit', event => { event.preventDefault(); void searchStocks(); });
  $('stock-search').addEventListener('input', scheduleStockSearch);
  $('news-refresh').addEventListener('click', () => { void refreshNews(); });
  $('analyze').addEventListener('click', () => { void analyzeSymbol(); });
  $('analysis-fill').addEventListener('click', fillAnalysis);
  const overlays = () => chart?.setOverlays({ ma20: $('overlay-ma20').checked, boll: $('overlay-boll').checked });
  $('overlay-ma20').addEventListener('change', overlays); $('overlay-boll').addEventListener('change', overlays);
  const emaOverlays = () => chart?.setOverlays({ ema20: $('overlay-ema20').checked, ema120: $('overlay-ema120').checked });
  $('overlay-ema20').addEventListener('change', emaOverlays); $('overlay-ema120').addEventListener('change', emaOverlays);
  $('indicator-kdj').addEventListener('change', () => chart?.setKDJVisible($('indicator-kdj').checked));
  $('show-markers').addEventListener('change', () => chart?.setMarkerVisibility($('show-markers').checked));
  emaOverlays();
  chart?.setKDJVisible($('indicator-kdj').checked);
  chart?.setMarkerVisibility($('show-markers').checked);
  $('chart-reset-zoom').addEventListener('click', () => chart?.resetZoom());
  $('broker-binance-oauth-start').addEventListener('click', () => { void beginBinanceOAuth(); });
  $('broker-binance-disconnect').addEventListener('click', () => { void disconnectBinance(); });
  $('broker-oauth-start').addEventListener('click', () => { void beginBrokerOAuth(); });
  $('broker-futu-oauth-start').addEventListener('click', () => { void beginFutuOAuth(); });
  $('broker-futu-disconnect').addEventListener('click', () => { if (!$('broker-futu-disconnect').disabled) void disconnectFutu(); });
  $('broker-auto-redirect').addEventListener('change', () => {
    try { localStorage.setItem('broker-auto-redirect', String($('broker-auto-redirect').checked)); } catch { /* Optional preference. */ }
  });
  $('broker-oauth-region').addEventListener('change', () => {
    try { localStorage.setItem('broker-oauth-region', $('broker-oauth-region').value); } catch { /* Optional preference. */ }
  });
  $('broker-open').addEventListener('click', () => {
    if (!state.token) return;
    clearBrokerSecrets(); $('broker-modal').showModal();
    void featureTask('broker', 'broker-status', loadBroker);
    void featureTask('futu-status', 'broker-futu-status', loadFutu);
  });
  $('broker-close').addEventListener('click', () => { clearBrokerSecrets(); $('broker-modal').close(); });
  $('broker-modal').addEventListener('close', clearBrokerSecrets);
  $('broker-modal').addEventListener('cancel', clearBrokerSecrets);
  $('broker-form').addEventListener('submit', event => {
    event.preventDefault();
    const body = { orderMode: $('broker-orderMode').value };
    ['appKey', 'appSecret', 'accessToken'].forEach(key => { body[key] = $('broker-' + key).value.trim(); });
    void brokerAction('/api/account/broker/longbridge', body);
  });
  $('broker-disconnect').addEventListener('click', () => { void brokerAction('/api/account/broker/longbridge', undefined, 'DELETE'); });
  $('manual-position-form').addEventListener('submit', event => {
    event.preventDefault();
    const body = { symbol: $('manual-symbol').value.trim(), market: $('manual-market').value, quantity: Number($('manual-quantity').value) };
    if ($('manual-avgCost').value !== '') body.avgCost = Number($('manual-avgCost').value);
    void brokerAction('/api/account/manual-positions', body);
  });
  function openRules(focusBuilder = false) {
    if (!state.token) return;
    $('risk-modal').showModal();
    void featureTask('risk', 'risk-status', async active => {
      const data = await api('/api/account/risk'); if (!active()) return;
      showRisk(data); featureStatus('risk-status', '风控设置已加载');
    });
    void featureTask('rules', 'rules-status', loadRules).then(() => {
      if (focusBuilder && state.token && $('risk-modal').open) {
        $('rule-nl-text').scrollIntoView?.({ block: 'center' });
        $('rule-nl-text').focus();
      }
    });
  }
  $('risk-open').addEventListener('click', () => openRules());
  $('rule-nl-open').addEventListener('click', () => openRules(true));
  $('rule-nl-parse').addEventListener('click', () => { void parseNaturalRule(); });
  $('risk-close').addEventListener('click', () => $('risk-modal').close());
  $('quant-backtest-run').addEventListener('click', () => { void runBacktest(); });
  $('quant-scan-run').addEventListener('click', () => { void scanWatchlist(); });
  $('quant-backtest-plot').addEventListener('click', plotBacktest);
  $('risk-form').addEventListener('submit', event => {
    event.preventDefault();
    const body = { riskPreference: $('risk-riskPreference').value };
    riskKeys.forEach(key => { body[key] = $('risk-' + key).value === '' ? null : Number($('risk-' + key).value); });
    void featureTask('risk', 'risk-status', async active => {
      const data = await api('/api/account/risk', body, sessionAbort.signal, 'PUT');
      if (!active()) return;
      showRisk(data); featureStatus('risk-status', '风控设置已保存');
    });
  });
  $('rule-conditionType').addEventListener('change', syncRuleThreshold);
  $('rule-form').addEventListener('submit', event => {
    event.preventDefault();
    const type = $('rule-conditionType').value, conditionParams = {};
    if (!$('rule-threshold').disabled && $('rule-threshold').value !== '') conditionParams[['price_above', 'price_below'].includes(type) ? 'price' : type === 'tech_score_above' ? 'score' : 'threshold'] = Number($('rule-threshold').value);
    const body = { name: $('rule-name').value.trim(), symbol: $('rule-symbol').value.trim(), market: $('rule-market').value, conditionType: type, conditionParams, actionType: $('rule-actionType').value, direction: $('rule-direction').value, positionPct: Number($('rule-positionPct').value), dryRun: $('rule-dryRun').checked };
    ['stopLossPct', 'takeProfitPct', 'trailingStopPct'].forEach(key => { if ($('rule-' + key).value !== '') body[key] = Number($('rule-' + key).value); });
    void ruleAction('create', null, body);
  });
  $('rules-evaluate-all').addEventListener('click', () => { void ruleAction('all'); });
  syncRuleThreshold(); featureControls();

  $('notification-settings-open').addEventListener('click', () => { void openSettings(); });
  $('notification-settings-close').addEventListener('click', closeSettings);
  $('notification-settings').addEventListener('cancel', clearSettings);
  // Native dialog close events are queued and may arrive after a new open.
  $('notification-settings').addEventListener('close', () => { if (!$('notification-settings').open) clearSettings(); });
  $('notification-settings-form').addEventListener('submit', event => { event.preventDefault(); void saveSettings(); });
  $('notification-test').addEventListener('click', () => { void testNotifications(); });
  $('desktop-notifications').addEventListener('change', () => { void toggleDesktop(); });
  window.addEventListener('focus', syncDesktopToggle);
  syncDesktopToggle(); settingsControls();
  $('order-tabs').addEventListener('click', event => {
    const view = event.target.closest('[data-order-view]')?.dataset.orderView;
    if (!view) return;
    orderView = view;
    document.querySelectorAll('[data-order-view]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.orderView === view)));
    renderMonitor();
  });
  $('refresh').addEventListener('click', () => { void refreshOverview(); void loadChart(true); void loadWatchlist(); });
  $('news-filter-commentary').addEventListener('change', () => {
    priorityOnly = $('news-filter-commentary').checked;
    renderNews();
  });
  $('symbol-form').addEventListener('submit', event => { event.preventDefault(); newTicket(); changeSymbol($('symbol').value, $('market').value); });
  $('symbol').addEventListener('input', scheduleSymbolNameLookup);
  $('market').addEventListener('change', scheduleSymbolNameLookup);
  $('timeframes').addEventListener('click', event => {
    const timeframe = event.target.closest('[data-timeframe]')?.dataset.timeframe;
    if (!timeframe || timeframe === state.timeframe) return;
    state.timeframe = timeframe; clearAnalysis();
    document.querySelectorAll('[data-timeframe]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.timeframe === timeframe)));
    chart?.clear(); updatePreview(); void loadChart();
  });
  $('new-order').addEventListener('click', newTicket);
  $('active-trading-broker').addEventListener('change', () => { if (!$('active-trading-broker').disabled) setActiveBroker($('active-trading-broker').value); });
  window.addEventListener('storage', event => {
    if (event.key !== activeBrokerKey) return;
    const broker = event.newValue || 'longbridge';
    if (Object.hasOwn(brokerLabels, broker) && broker !== state.activeBroker) { invalidateTicket(); state.activeBroker = broker; renderBrokerAccounts(); updatePreview(); }
  });
  $('size-mode').addEventListener('change', updateSizeMode);
  const setDirection = dir => {
    if ($('direction').disabled || $('ticket-fields').disabled) return;
    $('direction').value = dir === 'sell' ? 'sell' : 'buy';
    invalidateTicket(); syncTicket();
  };
  $('direction-buy').addEventListener('click', () => setDirection('buy'));
  $('direction-sell').addEventListener('click', () => setDirection('sell'));
  $('direction').addEventListener('change', () => { invalidateTicket(); syncTicket(); });
  const setOrderType = type => {
    if ($('ticket-fields').disabled) return;
    $('order-type').value = type === 'MO' ? 'MO' : 'LO';
    invalidateTicket();
    if ($('order-type').value === 'LO') autoFillLimitPrice();
    syncTicket();
  };
  $('order-type-lo').addEventListener('click', () => setOrderType('LO'));
  $('order-type-mo').addEventListener('click', () => setOrderType('MO'));
  $('order-type').addEventListener('change', () => {
    invalidateTicket();
    if (currentOrderType() === 'LO') autoFillLimitPrice();
    syncTicket();
  });
  for (const id of Object.keys(lineNames)) $('draw-' + id).addEventListener('click', () => {
    if ($('draw-' + id).disabled) return;
    drawTarget = drawTarget === id ? null : id;
    lineControls();
  });
  $('clear-lines').addEventListener('click', () => {
    if ($('clear-lines').disabled) return;
    invalidateTicket();
    for (const id of Object.keys(lineNames)) $(id).value = '';
    updatePreview();
  });
  $('order-form').addEventListener('input', () => { invalidateTicket(); updatePreview(); });
  $('order-form').addEventListener('submit', event => {
    event.preventDefault();
    if (readOnly()) { notice($('ticket-readonly').textContent, true); return; }
    try {
      const body = orderOptions();
      if (state.selected?.id) {
        const summary = [brokerLabels[body.broker] + ' · ' + state.symbol + ' · ' + ($('direction').value === 'buy' ? '买入' : '卖出'),
          body.quantity ? '请求数量 ' + body.quantity : '请求资产比例 ' + body.positionPct + '%',
          '入场 ' + (body.entryPrice ?? '实时参考价') + ' · 止损 ' + (body.stopLossPrice ?? '按原推送') + ' · 止盈 ' + (body.takeProfitPrice ?? '按原推送'),
          '移动止损 ' + (body.trailingStopPct ? body.trailingStopPct + '%' : '按原推送'), protectionNote(body.broker),
          '实际数量以提交时风控和整手调整为准。确认提交调整后的推送？'];
        if (window.confirm(summary.join('\n'))) void mutate('/api/trade/deliveries/' + encodeURIComponent(state.selected.id) + '/adjust', body, '已提交委托');
      }
      else void previewOrder({ ...body, symbol: state.symbol, market: state.market, direction: $('direction').value });
    } catch (error) { notice(error.message, true); }
  });
  $('order-confirm-submit').addEventListener('click', () => { void submitConfirmedOrder(); });
  $('order-confirm-cancel').addEventListener('click', dismissOrderConfirmation);
  $('order-confirm-modal').addEventListener('cancel', dismissOrderConfirmation);
  $('order-confirm-modal').addEventListener('close', () => { if (!$('order-confirm-modal').open) { pendingOrder = null; $('order-confirm-submit').disabled = true; updatePreview(); } });
  $('confirm-delivery').addEventListener('click', () => { if (state.selected) void confirmDelivery(state.selected.id); });
  document.addEventListener('click', event => {
    const target = event.target.closest('button[data-action]');
    if (!target || target.disabled) return;
    const { action, id } = target.dataset;
    const delivery = state.deliveries.find(item => item.id === id);
    if (action === 'load-signal' || action === 'adjust') {
      const signal = state.signals.find(item => item.id === (delivery?.signalId || id));
      if (signal) { fillTicket(signal, delivery); if (action === 'adjust') $('entry-price').focus(); }
    } else if (action === 'confirm') void confirmDelivery(id);
    else if (action === 'ignore') void mutate('/api/trade/deliveries/' + encodeURIComponent(id) + '/ignore', {}, '已忽略推送');
    else if (action === 'cancel') void mutate('/api/trade/orders/' + encodeURIComponent(id) + '/cancel', {}, '已请求撤单', 'order:' + id);
    else if (action === 'resolve-reconciliation-cancelled' || action === 'resolve-reconciliation-filled') {
      const resolution = action === 'resolve-reconciliation-filled' ? 'filled' : 'cancelled';
      const label = resolution === 'filled' ? '已成交' : '已撤单';
      const fields = reconciliationInputs.get(id);
      const order = state.orders.find(item => item.id === id);
      const evidenceRef = fields?.ref.value?.trim();
      const filledQuantity = Number(fields?.qty.value);
      if (!order || !fields || !evidenceRef || !fields.qty.value?.trim() || !Number.isFinite(filledQuantity) ||
          filledQuantity < Number(order.filledQuantity || 0) || filledQuantity > Number(order.quantity) ||
          (resolution === 'filled') !== (filledQuantity === Number(order.quantity))) {
        notice('请按券商回执填写累计成交量和核对依据。已成交须填写全部数量。', true); return;
      }
      if (!window.confirm(`确认券商回执为「${label}」，累计成交 ${filledQuantity}？`)) return;
      void mutate('/api/trade/orders/' + encodeURIComponent(id) + '/resolve-reconciliation',
        { resolution, version: fields.version, filledQuantity, evidenceRef }, `已核对为${label}`, 'reconcile:' + id);
    }
    else if (action === 'close') {
      const p = state.protections.find(item => item.id === id);
      if (!p || !state.token || state.busy || !protectionCloseState(p).canClose) return;
      state.requested.add('protection:' + id);
      void mutate('/api/trade/protections/' + encodeURIComponent(id) + '/close', {}, '已请求平仓', 'protection:' + id);
    }
    else if (action === 'load-protection') {
      const p = state.protections.find(item => item.id === id); if (!p) return;
      fillTicket({ ...p, direction: p.direction === 'long' ? 'long' : 'short' });
    } else if (action === 'load-news') {
      const item = state.news.find(item => item.newsItem.id === id); if (!item) return;
      const analysis = item.analysis || {};
      fillTicket({ ...analysis, symbol: analysis.symbol || item.newsItem.symbols[0], market: analysis.market || item.newsItem.market, direction: analysis.direction || 'long' });
    } else if (action === 'load-impact-symbol') {
      const sym = String(id || '').trim().toUpperCase();
      if (!sym) return;
      const inferredMarket = /\.HK$/i.test(sym) ? 'hk'
        : /\.(SH|SZ|SS)$/i.test(sym) ? 'a'
        : /BTC|ETH/i.test(sym) ? 'btc'
        : /=F$/i.test(sym) ? 'commodity'
        : 'us';
      fillTicket({ symbol: sym, market: inferredMarket, direction: 'long' });
    }
  });
  window.addEventListener('pagehide', () => { cancelStockSearch(); sessionAbort.abort(); chartAbort?.abort(); clearTimeout(reconnectTimer); clearInterval(overviewTimer); clearInterval(chartTimer); clearTimeout(newsTimer); state.session++; state.socket?.close(); chart?.destroy(); });
  $('market').value = state.market; $('symbol').value = state.symbol;
  $('daily-review-open').addEventListener('click', () => { void openDailyReview(); });
  $('daily-review-push').addEventListener('click', () => { void pushDailyReview(); });
  $('daily-review-close').addEventListener('click', () => { $('daily-review-modal').close(); clearDailyReview(); });
  $('daily-review-modal').addEventListener('cancel', () => { clearDailyReview(); });
  $('pre-market-open').addEventListener('click', () => { void openPreMarket(); });
  $('pre-market-close').addEventListener('click', () => { $('pre-market-modal').close(); clearPreMarket(); });
  $('pre-market-modal').addEventListener('cancel', () => { clearPreMarket(); });
  $('pre-market-tab-hk').addEventListener('click', () => { void loadPreMarketReport('hk'); });
  $('pre-market-tab-us').addEventListener('click', () => { void loadPreMarketReport('us'); });
  $('pre-market-save-settings').addEventListener('click', () => { void savePreMarketSettings(); });
  $('pre-market-refresh').addEventListener('click', () => { void loadPreMarketReport(preMarketMarket); });
  $('pre-market-push').addEventListener('click', () => { void pushPreMarket(); });
  $('benchmarks-toggle').addEventListener('click', () => {
    benchmarksCollapsed = !benchmarksCollapsed;
    $('benchmarks-content').hidden = benchmarksCollapsed;
    $('benchmarks-toggle').setAttribute('aria-expanded', String(!benchmarksCollapsed));
    $('benchmarks-toggle').textContent = benchmarksCollapsed ? '展开行情' : '收起行情';
  });
  $('account-drawer-open').addEventListener('click', () => setDrawerOpen());
  $('account-drawer-close').addEventListener('click', () => setDrawerOpen(false));
  $('account-drawer-backdrop').addEventListener('click', () => setDrawerOpen(false));
  $('ticket-switch-account').addEventListener('click', () => setDrawerOpen(true));
  $('privacy-mask-toggle').addEventListener('click', () => { privacyMasked = !privacyMasked; applyPrivacyMask(); });
  $('topbar-logout').addEventListener('click', () => window.MarketAuth.clear());
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drawerOpen) { setDrawerOpen(false); return; }
    if ((event.key === 'a' || event.key === 'A') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const tag = (event.target?.tagName || document.activeElement?.tagName || '').toUpperCase();
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
      if (['pre-market-modal', 'daily-review-modal', 'order-confirm-modal', 'notification-settings', 'broker-modal', 'risk-modal'].some(id => $(id)?.open)) return;
      setDrawerOpen();
    }
  });
  const topbarEl = typeof document.querySelector === 'function' ? document.querySelector('.topbar') : null;
  if (topbarEl && typeof topbarEl.getBoundingClientRect === 'function' && document.documentElement?.style?.setProperty) {
    const syncTopbarHeight = () => {
      const h = Math.ceil(topbarEl.getBoundingClientRect().height);
      if (h > 0) document.documentElement.style.setProperty('--topbar-height', `${h}px`);
    };
    syncTopbarHeight();
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(syncTopbarHeight).observe(topbarEl);
    } else if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', syncTopbarHeight);
    }
  }
  renderBenchmarks();
  syncAuthUI();
  setDrawerOpen(false);
  const savedToken = window.MarketAuth.getToken();
  state.overviewEvents = {};
  if (savedToken) startSession(savedToken); else { render(); featureControls(); }
})();
