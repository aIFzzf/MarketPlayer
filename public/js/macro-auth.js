(function () {
  'use strict';
  function getToken() {
    try { return sessionStorage.getItem('mp_admin_token') || localStorage.getItem('mp_admin_token') || ''; }
    catch { return ''; }
  }
  window.MarketAuth = {
    getToken,
    subscribe(listener) {
      window.addEventListener('storage', event => {
        if (event.key === 'mp_admin_token' || event.key === null) listener();
      });
    },
    async fetch(path, { signal }) {
      if (!path.startsWith('/api/market/')) throw new Error('Unexpected path');
      const response = await fetch(path, {
        signal, mode: 'same-origin', cache: 'no-store', headers: { Authorization: 'Bearer ' + getToken() }
      });
      if (!signal.aborted && [401, 403].includes(response.status)) {
        location.replace('/dashboard/dashboard.html');
        throw new Error('请以管理员身份登录');
      }
      return response;
    }
  };
})();
