const { route } = require('../routing-policy/routing-policy');

function main() {
  return route({ workflow: 'weekly_value', priority: 'normal' });
}

if (require.main === module) console.log('[weekly-review]', main());
module.exports = { main };
