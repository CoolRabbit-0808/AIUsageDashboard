import { restoreTimezone } from '../backend/app/ccusage_client.js';
import { collect } from '../backend/app/collector.js';
import { Store } from '../backend/app/db.js';

restoreTimezone();
const store = new Store();
try {
  await collect(store, { acceptDecreases: process.argv.includes('--accept-decreases') });
  console.log(JSON.stringify({ health: store.health(), totals: store.dashboard({}).summary }, null, 2));
  if (store.health().status !== 'ok') process.exitCode = 1;
} finally { store.close(); }
