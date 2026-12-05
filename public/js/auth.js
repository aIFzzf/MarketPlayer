(function () {
  'use strict';
  const key = 'mp_auth_token';
  const legacyKeys = ['mp_admin_token', 'mp_trade_jwt'];
  const listeners = new Set();
  let token = '';
  try {
    token = localStorage.getItem(key) || localStorage.getItem('mp_trade_jwt') || localStorage.getItem('mp_admin_token') || sessionStorage.getItem('mp_admin_token') || '';
    if (token) localStorage.setItem(key, token);
  } catch { /* An in-memory session also works without browser storage. */ }
  function removeLegacy() {
    legacyKeys.forEach(legacy => {
      try { localStorage.removeItem(legacy); sessionStorage.removeItem(legacy); } catch { /* Optional storage. */ }
    });
  }
  removeLegacy();
  function setToken(value) {
    const next = String(value || '').replace(/^Bearer\s+/i, '').trim();
    const changed = next !== token;
    token = next;
    try { if (token) localStorage.setItem(key, token); else localStorage.removeItem(key); } catch { /* Optional persistence. */ }
    removeLegacy();
    if (changed) listeners.forEach(listener => listener(token));
  }
  async function authFetch(url, options = {}) {
    const usedToken = token;
    const headers = new Headers(options.headers);
    if (usedToken) headers.set('Authorization', 'Bearer ' + usedToken);
    const response = await fetch(url, { ...options, headers, cache: 'no-store' });
    // A late response from a previous account must not invalidate the new session.
    if (response.status === 401 && usedToken === token && !options.signal?.aborted) setToken('');
    if (usedToken !== token && response.status !== 401) throw new Error('账户已切换，请重新加载。');
    return response;
  }
  async function login(discordUserId, discordUsername) {
    const response = await fetch('/api/auth/token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discordUserId: discordUserId.trim(), ...(discordUsername?.trim() ? { discordUsername: discordUsername.trim() } : {}) }),
    });
    if (response.status === 401) setToken('');
    const data = await response.json();
    if (!response.ok || !data.token) throw new Error(data.error || '登录失败');
    setToken(data.token);
    return data;
  }
  function mount(form) {
    const status = form.querySelector('[data-auth-status]');
    const submit = form.querySelector('[type="submit"]');
    const update = () => { status.textContent = token ? '已登录' : '请使用 Discord ID 登录'; };
    listeners.add(update); update();
    form.addEventListener('submit', async event => {
      event.preventDefault(); submit.disabled = true; status.textContent = '正在登录…';
      try {
        await login(form.querySelector('[name="discordUserId"]').value, form.querySelector('[name="discordUsername"]')?.value);
        status.textContent = '已登录';
      } catch (error) { status.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    form.querySelector('[data-auth-logout]').addEventListener('click', () => setToken(''));
  }
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) {
      token = event.newValue || ''; removeLegacy(); listeners.forEach(listener => listener(token));
    }
  });
  window.MarketAuth = { getToken: () => token, setToken, clear: () => setToken(''), fetch: authFetch, login, mount,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
})();
