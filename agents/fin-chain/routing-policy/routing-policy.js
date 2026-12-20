// Retain the legacy daily deduplication window, never a separate approval path.
const router = require('../../harness/routing-policy/routing-policy');
const route = (trigger, runtime) => router.route(trigger, { ...runtime, daily: true });
const handle = (trigger, runtime) => router.handle(trigger, { ...runtime, daily: true });

if (require.main === module) router.main(true).catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});

module.exports = { route, handle };
