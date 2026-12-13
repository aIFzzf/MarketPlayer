// Load the committed test defaults without replacing explicit runner overrides.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.test') });
