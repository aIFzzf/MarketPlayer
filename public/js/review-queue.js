(function () {
  'use strict';
  const calendars = new Map();
  // The feed omits today's bar. This is only a prefilter; the server verifies actual bars.
  function eligible(item, now = Date.now()) {
    if (item.to || item.change != null) return false;
    const zone = item.code.endsWith('.HK') ? 'Asia/Hong_Kong' :
      /\.(SS|SZ)$/.test(item.code) ? 'Asia/Shanghai' : 'America/New_York';
    if (!calendars.has(zone)) calendars.set(zone, new Intl.DateTimeFormat('sv-SE', { timeZone: zone }));
    const today = calendars.get(zone).format(now);
    const day = new Date(item.day + 'T00:00:00Z');
    if (!Number.isFinite(+day)) return false;
    let weekdays = 0;
    while (weekdays < 5) {
      day.setUTCDate(day.getUTCDate() + 1);
      if (day.getUTCDay() % 6 !== 0) weekdays++;
    }
    return day.toISOString().slice(0, 10) < today;
  }

  function hit(item) {
    if (!item.to || !item.direction || !item.change) return null;
    return item.direction === Math.sign(item.change);
  }

  function monthly(ledger) {
    const months = new Map();
    for (const item of ledger) {
      const result = hit(item);
      if (result === null) continue;
      const month = item.to.slice(0, 7);
      const group = months.get(month) || { month, count: 0, hits: 0 };
      group.count++;
      if (result) group.hits++;
      months.set(month, group);
    }
    return [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
  }

  async function run(items, review, progress, stopped) {
    const results = [];
    for (const item of items) {
      if (stopped()) break;
      let status, reason;
      try {
        const response = await review(item);
        if (response.ok) status = 'done';
        else {
          status = response.status === 422 ? 'waiting' : 'failed';
          reason = response.error || '请求失败';
        }
        results.push({ item, status, reason });
        progress(results);
        if ([401, 403, 429].includes(response.status)) break;
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        results.push({ item, status: 'failed', reason: '网络异常，请检查连接后重试' });
        progress(results);
        break;
      }
    }
    return results;
  }
  const queue = { eligible, hit, monthly, run };
  if (typeof module !== 'undefined' && module.exports) module.exports = queue;
  else window.ReviewQueue = queue;
})();
