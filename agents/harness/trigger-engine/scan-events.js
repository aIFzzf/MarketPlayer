/**
 * trigger-engine - scan-events.js
 * 每5分钟执行，开盘时段高频扫描
 */

const { route } = require('../routing-policy/routing-policy');

function isMarketOpen() {
    const now = new Date();
    const hour = now.getHours();
    const day = now.getDay();
    
    // 周一到周五
    if (day === 0 || day === 6) return false;
    
    // A股: 9:30-15:00
    if (hour >= 9 && hour < 15) return true;
    
    // 港股: 9:30-16:00
    if (hour >= 9 && hour < 16) return true;
    
    // 美股: 16:00-23:30 (EST 9:30-16:00)
    // 北京时间 16:00 次日 01:00
    if (hour >= 16 || hour < 1) return true;
    
    return false;
}

function main() {
    if (!isMarketOpen()) return { decision: 'skip', reason: 'market_closed' };
    return route({ workflow: 'scan_events', priority: 'high' });
}

if (require.main === module) console.log('[scan-events]', main());
module.exports = { main };
