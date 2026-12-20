const { route } = require('../routing-policy/routing-policy');

function main() {
  return route({ workflow: 'scan_portfolio', priority: 'medium' });
}

if (require.main === module) console.log('[scan-portfolio]', main());
module.exports = { main };
