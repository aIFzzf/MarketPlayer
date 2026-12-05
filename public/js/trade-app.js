(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const tradingMarkets = ['us', 'hk', 'a', 'btc'];
  const chartMarkets = [...tradingMarkets, 'index', 'commodity'];
  const readOnly = () => ['index', 'commodity'].includes(state.market);
  const state = { token: '', session: 0, symbol: 'AAPL', market: 'us', timeframe: '1d', benchmarks: [], signals: [], deliveries: [], orders: [], protections: [], news: [], selected: null, quote: null, socket: null, busy: false, requested: new Set() };
  const query = new URLSearchParams(location.search);
  let pendingSignalId = query.get('signalId');
  if (chartMarkets.includes(query.get('market'))) state.market = query.get('market');
  if (query.get('symbol')?.trim() && query.get('symbol').trim().length <= 32) state.symbol = query.get('symbol').trim().toUpperCase();
  let orderView = 'active';
  let chart;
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
  const notificationEvents = ['news', 'signal', 'order', 'protection'];
  let notificationSettings = null;
  let notificationRevision = 0;
  let notificationBusy = false;
  let desktopEnabled = false;
  const desktopAlerts = new Set();
  try { desktopEnabled = localStorage.getItem('mp_desktop_notifications') === 'true'; } catch { /* Optional persistence. */ }
  const number = (value, digits = 2) => value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN', { maximumFractionDigits: digits }) : '—';
  const price = value => number(value, 6);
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
  const upsert = (list, item) => { if (!item?.id) return; const i = list.findIndex(row => row.id === item.id); if (i < 0) list.unshift(item); else list[i] = { ...list[i], ...item }; if (list.length > 100) list.length = 100; };
  const node = (tag, text, className) => { const el = document.createElement(tag); if (text != null) el.textContent = text; if (className) el.className = className; return el; };
  const notice = (message, error = false) => { $('notice').textContent = message; $('notice').className = 'notice' + (error ? ' error' : ''); };
  function button(text, action, id, disabled = false) {
    const el = node('button', text, 'secondary');
    el.type = 'button'; el.dataset.action = action; el.dataset.id = id; el.disabled = disabled || state.busy;
    return el;
  }
  function expiry(signal) {
    return !signal || ['cancelled', 'expired'].includes(signal.status) || (signal.expiresAt && new Date(signal.expiresAt).getTime() <= Date.now());
  }
  function actionable(delivery, ignore = false) {
    return delivery && ['pending', 'order_failed'].includes(delivery.status) && (ignore || !expiry(state.signals.find(signal => signal.id === delivery.signalId)));
  }
  function syncTicket() {
    const signal = selectedSignal();
    const delivery = state.deliveries.find(item => item.id === state.selected?.id);
    $('direction').disabled = !!delivery;
    $('ticket-context').textContent = readOnly() ? '只读基准 · ' + state.symbol + ' / ' + state.market.toUpperCase() : delivery ? '推送 ' + delivery.id.slice(0, 8) + ' · ' + (signal?.symbol || state.symbol) + ' · ' + delivery.status : '直接下单 · ' + state.symbol + ' / ' + state.market.toUpperCase();
    $('ticket-readonly').hidden = !readOnly();
    $('place-order').textContent = delivery ? 'Adjust · 调整并下单' : '提交委托';
    $('place-order').disabled = !state.token || state.busy || readOnly() || (!!delivery && !actionable(delivery));
    $('confirm-delivery').hidden = !delivery || readOnly();
    $('confirm-delivery').disabled = state.busy || readOnly() || !actionable(delivery);
    $('ticket-fields').disabled = !state.token || state.busy || readOnly();
    updatePreview();
  }
  function levels() {
    return { entryPrice: $('entry-price').value || state.quote?.price, stopLossPrice: $('stop-loss').value, takeProfitPrice: $('take-profit').value };
  }
  function updatePreview() {
    const values = levels();
    const entry = Number(values.entryPrice), sl = Number(values.stopLossPrice), tp = Number(values.takeProfitPrice);
    const sign = $('direction').value === 'buy' ? 1 : -1;
    const risk = (entry - sl) * sign, reward = (tp - entry) * sign;
    $('rr-preview').textContent = entry > 0 && sl > 0 && tp > 0 ? risk > 0 && reward > 0 ? 'R:R 1 : ' + number(reward / risk) + ' · 风险 ' + number(risk / entry * 100) + '% / 收益 ' + number(reward / entry * 100) + '%' : 'SL / TP 必须位于入场价的正确方向' : 'R:R — · 填写入场、止损与止盈价';
    chart?.setLevels(values, state.protections.filter(item => current(item) && item.status === 'active'));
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
  function renderNews() {
    const host = $('news-feed'); host.replaceChildren();
    if (!state.news.length) host.append(node('p', '等待实时资讯推送', 'empty'));
    state.news.forEach(({ newsItem, analysis }) => {
      const card = node('article', null, 'feed-card');
      const symbol = analysis?.symbol || newsItem.symbols?.[0];
      if (symbol && ['us', 'hk', 'a', 'btc'].includes(analysis?.market || newsItem.market)) {
        const title = button(newsItem.title, 'load-news', newsItem.id); title.className = 'feed-title'; title.disabled = false; card.append(title);
      } else card.append(node('strong', newsItem.title));
      card.append(node('p', analysis?.summary || newsItem.aiSummary || '', 'muted'), node('p', (newsItem.source || '') + ' · ' + stamp(newsItem.publishedAt), 'muted'));
      if (newsItem.url) {
        try { const url = new URL(newsItem.url); if (['https:', 'http:'].includes(url.protocol)) { const link = node('a', '阅读原文 ↗'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; card.append(link); } } catch { /* Invalid source URL: omit the link. */ }
      }
      host.append(card);
    });
  }
  function renderMonitor() {
    const orders = $('active-orders'); orders.replaceChildren();
    const active = orderView === 'history' ? state.orders : state.orders.filter(order => ['pending', 'submitted', 'partial_filled'].includes(order.status));
    if (!active.length) orders.append(node('p', orderView === 'history' ? '暂无订单历史' : '暂无活动委托', 'empty'));
    active.forEach(order => {
      const card = node('article', null, 'monitor-card');
      card.append(node('strong', order.symbol + ' · ' + (order.direction === 'buy' ? '买入' : '卖出')), node('p', order.status + ' · ' + number(order.filledQuantity || 0) + ' / ' + number(order.quantity) + ' · ' + (order.orderRole || 'entry'), 'muted'));
      const deepLink = window.DashUtils.safeUrl(order.deepLink, true);
      if (deepLink) { const link = node('a', 'Mode B · 打开券商 ↗', 'secondary'); link.href = deepLink; link.target = '_blank'; link.rel = 'noopener noreferrer'; card.append(link); }
      card.append(node('p', stamp(order.createdAt) + (order.failureMessage ? ' · ' + order.failureMessage : ''), 'muted'));
      const cancellable = (!order.orderRole || order.orderRole === 'entry') && ['submitted', 'partial_filled'].includes(order.status) && order.brokerOrderId && !order.deepLink;
      if (cancellable) card.append(button(state.requested.has('order:' + order.id) ? '已请求撤单 · 等待回报' : 'Cancel Order · 撤单', 'cancel', order.id, state.requested.has('order:' + order.id)));
      orders.append(card);
    });
    const protections = $('active-protections'); protections.replaceChildren();
    const live = state.protections.filter(item => ['active', 'pending_entry', 'triggered'].includes(item.status));
    if (!live.length) protections.append(node('p', '暂无活动保护', 'empty'));
    live.forEach(p => {
      const card = node('article', null, 'monitor-card');
      const title = button(p.symbol + ' · ' + p.status, 'load-protection', p.id); title.className = 'feed-title'; title.disabled = false;
      card.append(title, node('p', '数量 ' + number(p.quantity) + ' · Entry ' + price(p.entryPrice)), node('p', 'SL ' + price(p.stopLossPrice) + ' / TP ' + price(p.takeProfitPrice) + ' / 移动 ' + number(p.trailingStopPct) + '%', 'muted'));
      if (p.status === 'active') card.append(button(state.requested.has('protection:' + p.id) ? '已请求平仓 · 等待回报' : 'Close Protection · OCO 平仓', 'close', p.id, state.requested.has('protection:' + p.id)));
      protections.append(card);
    });
    chart?.setActivity(state.orders.filter(current), state.signals.filter(current));
    updatePreview();
  }
  function render() { renderSignals(); renderMonitor(); syncTicket(); }

  function renderBenchmarks() {
    const host = $('benchmark-strip'); host.replaceChildren();
    state.benchmarks.forEach(item => {
      const card = node('button', null, 'benchmark-card'); card.type = 'button';
      card.setAttribute('aria-pressed', String(current(item)));
      const change = item.changePct;
      const hasChange = change != null && change !== '' && Number.isFinite(Number(change));
      card.append(node('strong', item.name || item.symbol, 'benchmark-label'), node('span', item.symbol, 'benchmark-symbol muted'), node('strong', price(item.quote?.price)), node('span', hasChange ? (change >= 0 ? '+' : '') + number(change) + '%' : '—', 'benchmark-change ' + (hasChange ? change >= 0 ? 'positive' : 'negative' : 'muted')));
      card.addEventListener('click', () => {
        newTicket(); changeSymbol(item.symbol, item.market); quoteReceived(item.quote);
      });
      host.append(card);
    });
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
  function settingsStatus(message, error = false) {
    $('notification-settings-status').textContent = message;
    $('notification-settings-status').className = 'hint ' + (error ? 'negative' : 'muted');
  }
  function settingsControls() {
    const disabled = !state.token || !notificationSettings || notificationBusy;
    $('notification-settings-fields').disabled = disabled;
    $('notification-settings-save').disabled = disabled;
    $('notification-test').disabled = disabled;
    $('notification-settings-open').disabled = !state.token;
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
    try {
      const settings = await api('/api/trade/notifications/settings');
      if (session !== state.session || revision !== notificationRevision) return;
      displaySettings(settings); settingsStatus('已加载设置。');
    } catch (error) {
      if (session === state.session && revision === notificationRevision && error.name !== 'AbortError') settingsStatus(error.message + ' · 关闭后重新打开可重试。', true);
    } finally { if (session === state.session && revision === notificationRevision) settingsControls(); }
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
    void refreshBenchmarks();
    const session = state.session;
    try {
      const data = await api('/api/trade/overview');
      if (session !== state.session) return;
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
      state.news = news.slice(0, 50);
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
      const account = data.accountSnapshot;
      $('net-assets').textContent = number(account.totalAssets) + ' ' + (account.currency || '');
      $('available-cash').textContent = number(account.availableCash) + ' ' + (account.currency || '');
      $('position-pct').textContent = number(account.totalPositionPct) + '%';
      $('account-source').textContent = account.broker + ' · ' + account.source + ' · ' + stamp(account.fetchedAt);
      $('auth-status').textContent = '账户已认证';
      if ($('notice').textContent === '正在加载交易数据…') notice('交易数据已更新。');
      render();
    } catch (error) {
      if (session === state.session && error.name !== 'AbortError') { $('account-source').textContent = '快照刷新失败 · 数据可能已过时'; notice(error.message, true); }
    } finally {
      if (session === state.session) { overviewPending = false; state.overviewEvents = {}; }
    }
  }
  function quoteReceived(quote) {
    if (!quote || !current(quote) || !(Number(quote.price) > 0)) return;
    if (state.quote?.timestamp > quote.timestamp) return;
    state.quote = quote;
    $('quote-price').textContent = price(quote.price);
    const change = Number(quote.prevClose) > 0 ? (quote.price / quote.prevClose - 1) * 100 : quote.changePct;
    $('quote-change').textContent = change == null ? '—' : (change >= 0 ? '+' : '') + number(change) + '%';
    $('quote-change').className = change == null ? 'muted' : change >= 0 ? 'positive' : 'negative';
    chart?.setQuote(quote);
    resolveSignalLevels();
    updatePreview();
  }
  async function loadChart(preserveRange = false) {
    if (!state.token) return;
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
      quoteReceived(data.quote);
      $('chart-status').textContent = data.candlesticks.length ? state.symbol + ' · ' + state.timeframe + ' · 更新 ' + new Date().toLocaleTimeString('zh-CN') + ' · 点击图表填价' : '暂无 K 线数据';
      const metrics = $('chip-metrics'); metrics.replaceChildren();
      const chips = data.chipDistribution;
      [['平均成本', price(chips?.avgCost)], ['获利比例', chips ? number(chips.profitRatio * 100) + '%' : '—'], ['70% 集中度', chips ? number(chips.concentration70 * 100) + '%' : '—'], ['90% 集中度', chips ? number(chips.concentration90 * 100) + '%' : '—'], ['支撑位', price(chips?.supportLevel)], ['压力位', price(chips?.resistanceLevel)]].forEach(([label, value]) => { const cell = node('div', label, 'muted'); cell.append(node('strong', value)); metrics.append(cell); });
      renderMonitor();
    } catch (error) {
      if (session === state.session && revision === chartRevision && error.name !== 'AbortError') { $('chart-status').textContent = '行情加载失败 · ' + error.message; notice(error.message, true); }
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
    $('ws-status').textContent = '连接中';
    socket.onmessage = event => {
      if (session !== state.session || socket !== state.socket) return;
      let message; try { message = JSON.parse(event.data); } catch { return; }
      const data = message.data;
      if (message.type === 'ready') { reconnectAttempt = 0; $('ws-status').textContent = '已连接'; subscribe('subscribe'); void refreshOverview(); void loadChart(true); }
      else if (message.type === 'quote') quoteReceived(data);
      else if (message.type === 'error') notice(data?.message || '行情订阅失败', true);
      else if (message.type === 'news' && data?.newsItem) {
        if (overviewPending) { state.overviewEvents.news ||= []; state.overviewEvents.news = [data, ...state.overviewEvents.news.filter(item => item.newsItem.id !== data.newsItem.id)]; }
        state.news = [data, ...state.news.filter(item => item.newsItem.id !== data.newsItem.id)].slice(0, 50);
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
      $('ws-status').textContent = '已断开 · 重连中';
      reconnectTimer = setTimeout(connectSocket, Math.min(30000, 1000 * 2 ** reconnectAttempt++));
    };
    socket.onerror = () => { if (session === state.session) $('ws-status').textContent = '连接异常'; };
  }
  function changeSymbol(symbol, market) {
    if (!symbol || !chartMarkets.includes(market)) return;
    subscribe('unsubscribe');
    state.symbol = symbol.trim().toUpperCase(); state.market = market; state.quote = null;
    $('symbol').value = state.symbol; $('market').value = market;
    $('quote-price').textContent = '—'; $('quote-change').textContent = '—'; $('chip-metrics').replaceChildren();
    chart?.clear(); subscribe('subscribe'); syncTicket(); renderBenchmarks(); void loadChart();
  }
  function newTicket() {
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
    $('order-size').min = quantity ? '1' : '0.01'; $('order-size').step = quantity ? '1' : '0.01';
    if (quantity) $('order-size').removeAttribute('max'); else $('order-size').max = '100';
  }
  function orderOptions() {
    const body = { [$('size-mode').value]: Number($('order-size').value) };
    [['entry-price', 'entryPrice'], ['stop-loss', 'stopLossPrice'], ['take-profit', 'takeProfitPrice'], ['trailing-stop', 'trailingStopPct']].forEach(([id, key]) => { if ($(id).value !== '') body[key] = Number($(id).value); });
    if ($('override-warning').checked) body.overrideWarning = true;
    const reference = Number(body.entryPrice || state.quote?.price);
    const sign = $('direction').value === 'buy' ? 1 : -1;
    if (reference > 0 && ((body.stopLossPrice && (reference - body.stopLossPrice) * sign <= 0) || (body.takeProfitPrice && (body.takeProfitPrice - reference) * sign <= 0))) throw new Error('请检查止损和止盈相对入场价的方向。');
    return body;
  }
  async function mutate(path, body, message, pendingKey) {
    if (!state.token || state.busy) return;
    const session = state.session;
    state.busy = true; render();
    try {
      const result = await api(path, body);
      if (session !== state.session) return;
      if (pendingKey) state.requested.add(pendingKey);
      if (path.endsWith('/confirm') || path.endsWith('/adjust') || path === '/api/trade/orders') {
        upsert(state.orders, result);
        const deliveryId = path === '/api/trade/orders' ? null : path.split('/')[4];
        const delivery = state.deliveries.find(item => item.id === deliveryId);
        if (delivery) delivery.status = 'order_placed';
      }
      if (path.endsWith('/ignore')) upsert(state.deliveries, result);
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
    // Confirm applies original signal defaults. Adjust submits the edited ticket.
    const overrideWarning = state.selected?.id === id && $('override-warning').checked;
    await mutate('/api/trade/deliveries/' + encodeURIComponent(id) + '/confirm', overrideWarning ? { overrideWarning: true } : {}, '已提交信号确认');
  }
  function endSession() {
    state.session++; state.token = ''; state.busy = false;
    if ($('notification-settings').open) $('notification-settings').close();
    clearSettings();
    desktopAlerts.forEach(alert => alert.close()); desktopAlerts.clear();
    sessionAbort.abort(); sessionAbort = new AbortController(); chartAbort?.abort();
    clearTimeout(reconnectTimer); clearInterval(overviewTimer); clearInterval(chartTimer);
    state.socket?.close(); state.socket = null; overviewPending = false;
    ['signals', 'deliveries', 'orders', 'protections', 'news', 'benchmarks'].forEach(key => { state[key] = []; });
    renderBenchmarks(); $('benchmarks-status').textContent = '登录后加载基准行情';
    state.overviewEvents = {}; state.requested.clear(); state.selected = null; state.quote = null; state.pendingLevels = null;
    $('auth-status').textContent = '尚未连接'; $('ws-status').textContent = '未连接';
    ['net-assets', 'available-cash', 'position-pct', 'quote-price', 'quote-change'].forEach(id => { $(id).textContent = '—'; });
    $('account-source').textContent = '等待账户快照'; $('chip-metrics').replaceChildren(); $('chart-status').textContent = '等待行情';
    chart?.clear(); newTicket(); render(); renderNews();
  }
  function startSession(token) {
    endSession(); state.token = token;
    settingsControls();
    $('auth-status').textContent = '验证中'; notice('正在加载交易数据…');
    render(); void refreshOverview(); void loadChart(); connectSocket();
    overviewTimer = setInterval(() => { void refreshOverview(); }, 30000);
    chartTimer = setInterval(() => { if (!document.hidden) void loadChart(true); }, 60000);
  }

  try {
    chart = new window.TradeChart(value => { const target = $('chart-price-target').value; $(target).value = value; state.pendingLevels = null; updatePreview(); });
  } catch (error) { $('chart-status').textContent = error.message; }
  window.MarketAuth.mount($('auth-form'));
  window.MarketAuth.subscribe(token => { if (token) startSession(token); else { endSession(); notice('请重新登录账户。'); } });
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
  $('refresh').addEventListener('click', () => { void refreshOverview(); void loadChart(true); });
  $('symbol-form').addEventListener('submit', event => { event.preventDefault(); newTicket(); changeSymbol($('symbol').value, $('market').value); });
  $('timeframes').addEventListener('click', event => {
    const timeframe = event.target.closest('[data-timeframe]')?.dataset.timeframe;
    if (!timeframe || timeframe === state.timeframe) return;
    state.timeframe = timeframe;
    document.querySelectorAll('[data-timeframe]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.timeframe === timeframe)));
    chart?.clear(); void loadChart();
  });
  $('new-order').addEventListener('click', newTicket);
  $('size-mode').addEventListener('change', updateSizeMode);
  $('order-form').addEventListener('input', () => { state.pendingLevels = null; updatePreview(); });
  $('order-form').addEventListener('submit', event => {
    event.preventDefault();
    if (readOnly()) { notice($('ticket-readonly').textContent, true); return; }
    try {
      const body = orderOptions();
      const path = state.selected?.id ? '/api/trade/deliveries/' + encodeURIComponent(state.selected.id) + '/adjust' : '/api/trade/orders';
      if (!state.selected?.id) Object.assign(body, { symbol: state.symbol, market: state.market, direction: $('direction').value });
      void mutate(path, body, '已提交委托');
    } catch (error) { notice(error.message, true); }
  });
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
    else if (action === 'close') void mutate('/api/trade/protections/' + encodeURIComponent(id) + '/close', {}, '已请求 OCO 平仓', 'protection:' + id);
    else if (action === 'load-protection') {
      const p = state.protections.find(item => item.id === id); if (!p) return;
      fillTicket({ ...p, direction: p.direction === 'long' ? 'long' : 'short' });
    } else if (action === 'load-news') {
      const item = state.news.find(item => item.newsItem.id === id); if (!item) return;
      const analysis = item.analysis || {};
      fillTicket({ ...analysis, symbol: analysis.symbol || item.newsItem.symbols[0], market: analysis.market || item.newsItem.market, direction: analysis.direction || 'long' });
    }
  });
  window.addEventListener('pagehide', () => { sessionAbort.abort(); chartAbort?.abort(); clearTimeout(reconnectTimer); clearInterval(overviewTimer); clearInterval(chartTimer); state.session++; state.socket?.close(); chart?.destroy(); });
  $('market').value = state.market; $('symbol').value = state.symbol;
  const savedToken = window.MarketAuth.getToken();
  state.overviewEvents = {};
  if (savedToken) startSession(savedToken); else render();
})();
