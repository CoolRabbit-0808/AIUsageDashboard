import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../backend/app/collector.js';
import { restoreTimezone, ROOT, runJson } from '../backend/app/ccusage_client.js';
import { agentInfo, hasOwnHistoryRules } from '../backend/app/agents.js';
import { Store } from '../backend/app/db.js';
import { DatabaseSync } from 'node:sqlite';
import { assertEqual, dateIn, localTimezone, ORIGINAL_TIMEZONE, sum, TOKEN_FIELDS } from '../backend/app/metrics.js';

// Reports remain local, ignored, and contain aggregates only (no session identifiers/paths).
const checks = [];
const sourceQueryWarnings = [];
const previousSnapshot = [];
const check = (name, fn) => { fn(); checks.push(name); console.log(`PASS ${name}`); };
// A day with several models can have extra usage that the report names for no single model.
const assertModels = (models, expected, label) => {
  const known = row => models.some(model => model.totalTokens === null) ? { ...row, totalTokens: row.componentTokens } : row;
  assertEqual(sum(models.map(known)), known(expected), label);
};
// The plain ccusage command knows nothing of agents that the second pinned release reads.
const newer = agent => agentInfo(agent)?.newer === true;
const combined = rows => rows.filter(row => !newer(row.agent));
const previousIndex = process.argv.indexOf('--previous-db');
const previousPath = previousIndex === -1 ? null : process.argv[previousIndex + 1];
assert.ok(previousPath === null || previousPath && !previousPath.startsWith('--'), '--previous-db requires an existing SQLite path');
// The existing application database stays read-only; exercise its guards in an isolated memory store.
const previous = previousPath && new DatabaseSync(previousPath, { readOnly: true });
const named = previous?.prepare("SELECT payload FROM metadata WHERE key='timezone'").get();
restoreTimezone();
// Saved days can only be compared in the calendar that they were saved in.
const timezone = named ? JSON.parse(named.payload) : previous ? ORIGINAL_TIMEZONE : localTimezone() ?? 'UTC';
const report = (args, range, options) => runJson(args, range, { ...options, timezone });
const live = await capture({ timezone });
assert.deepEqual(live.errors, []);
for (const { agent, damaged } of live.sources) if (damaged) console.log(`WARN ${agent}: ${damaged.logs} logs hold content that cannot be read${damaged.unfinished ? ', all cut off at the end' : '; totals can be too low'}`);
if (previous) {
  const upgrade = new Store(':memory:', { timezone });
  try {
    previous.exec('BEGIN');
    const agents = previous.prepare('SELECT agent FROM daily_agents UNION SELECT agent FROM sessions').all();
    for (const { agent } of agents) {
      const read = table => previous.prepare(`SELECT payload FROM ${table} WHERE agent=?`).all(agent).map(r => JSON.parse(r.payload));
      const old = { agent, daily: read('daily_agents'), models: read('daily_models'), sessions: read('sessions') };
      upgrade.importSource(old);
      const state = previous.prepare('SELECT payload FROM source_state WHERE agent=?').get(agent);
      if (state) upgrade.db.prepare('INSERT OR REPLACE INTO source_state VALUES (?, ?)').run(agent, state.payload);
      const review = previous.prepare("SELECT payload FROM metadata WHERE key='claudeSessionReview'").get();
      if (agent === 'claude' && review) upgrade.setMeta('claudeSessionReview', JSON.parse(review.payload));
      const current = live.sources.find(s => s.agent === agent);
      assert.ok(current, 'Previously detected source absent');
      const options = { recoverHistory: true };
      const gaps = upgrade.importSource(current, options);
      const dataTables = { daily_agents: ['date'], daily_models: ['date', 'model'], sessions: ['id'] };
      const stored = table => upgrade.db.prepare(`SELECT payload FROM ${table} WHERE agent=? ORDER BY ${dataTables[table].join(', ')}`).all(agent).map(row => JSON.parse(row.payload));
      check(`${agent}: existing snapshot updates without accepting decreases`, () => {
        const ownRules = hasOwnHistoryRules(agent);
        // Other agents can move usage to another day or session, so only their total must hold.
        if (!ownRules) {
          const saved = sum(read('daily_agents')), next = sum(stored('daily_agents'));
          assert.ok([...TOKEN_FIELDS, 'totalTokens'].every(field => next[field] >= saved[field]), 'Saved usage missing or decreased');
        }
        for (const [table, keys] of Object.entries(ownRules ? dataTables : {})) {
          const identity = row => JSON.stringify(keys.map(key => row[key]));
          const currentRows = new Map(stored(table).map(row => [identity(row), row]));
          for (const saved of read(table)) {
            const next = currentRows.get(identity(saved));
            assert.ok(next && [...TOKEN_FIELDS, 'totalTokens'].every(field => saved[field] === null
              || (Number.isSafeInteger(next[field]) && next[field] >= saved[field])), `${table}: saved usage missing or decreased`);
          }
        }
        const first = Object.keys(dataTables).map(stored);
        const view = () => upgrade.dashboard({ agent });
        const verified = view();
        if (ownRules) assertEqual(sum(verified.sessions), verified.summary, 'Visible lifetime sessions');
        else assert.ok(sum(verified.sessions).totalTokens <= verified.summary.totalTokens, 'Visible lifetime sessions');
        assertModels(verified.models, verified.summary, 'Visible models');
        if (agent === 'codex' && gaps) {
          // Independently verify the union, including the days skipped below.
          const name = row => row.id.split('/').at(-1);
          const reported = new Map(current.sessions.map(row => [name(row), row]));
          const missing = old.sessions.filter(row => !reported.has(name(row)));
          assert.equal(missing.length, gaps.sessions);
          assert.equal(verified.sessions.length, current.sessions.length + missing.length);
          assertEqual(verified.summary, sum([...current.daily, ...missing]), 'Codex retained total');
          const saved = new Map(stored('sessions').map(row => [name(row), row]));
          assert.equal(saved.size, verified.sessions.length);
          for (const row of [...current.sessions, ...missing]) assertEqual(saved.get(name(row)), row, 'Codex session union');
          const byDate = Map.groupBy(stored('daily_models'), row => row.date);
          for (const day of verified.daily) assertEqual(sum(byDate.get(day.date)), day, 'Codex daily models');
        }
        for (const day of current.daily) {
          const adopted = verified.daily.find(row => row.date === day.date);
          if (gaps?.days.includes(day.date)) continue;
          if (!ownRules) {
            assert.ok([...TOKEN_FIELDS, 'totalTokens'].every(field => adopted[field] >= day[field]), 'Reported usage missing');
            continue;
          }
          let expectedCost = day.totalCost;
          if (agent === 'hermes') {
            for (const kept of verified.sessions.filter(row => row.startDate === day.date && row.reportedPricing)) {
              const before = old.sessions.find(row => row.id === kept.id);
              const reported = current.sessions.find(row => row.id === kept.id);
              assert.ok(before && reported && before.startDate === day.date && reported.startDate === day.date);
              assert.ok(before.models[0] !== reported.models[0] && kept.models[0] === before.models[0]);
              assertEqual(kept, before, 'Retained Hermes usage');
              assertEqual(kept, { ...reported, totalCost: before.totalCost }, 'Unchanged Hermes tokens');
              assert.equal(kept.reportedPricing.totalCost, reported.totalCost);
              expectedCost += before.totalCost - reported.totalCost;
            }
          }
          assertEqual(adopted, { ...day, totalCost: expectedCost }, 'Uncontested day');
        }
        upgrade.importSource(current, options);
        // Adding the kept part again may change the last binary digits of a cost.
        const rounded = rows => JSON.stringify(rows, (key, value) => typeof value === 'number' ? Number(value.toFixed(9)) : value);
        assert.ok(rounded(Object.keys(dataTables).map(stored)) === rounded(first), 'Repeated import changed saved data');
        assert.ok(rounded(view().sessions) === rounded(verified.sessions), 'Repeated import changed session view');
      });
      previousSnapshot.push({ agent, previousDays: old.daily.length, previousSessions: old.sessions.length,
        reportedDays: current.daily.length, reportedSessions: current.sessions.length,
        storedDays: stored('daily_agents').length, storedSessions: stored('sessions').length, historyGaps: gaps ?? null });
    }
  } finally { upgrade.close(); previous.close(); }
}
const store = new Store(':memory:', { timezone });
try {
  for (const source of live.sources) store.importSource(source);
  const first = store.dashboard({});
  check('all-time imported totals match direct unified ccusage source snapshot', () => assertEqual(sum(combined(first.agents)), live.sourceTotals, 'All time'));
  check('every agent model raw total reconciles after enrichment', () => {
    for (const source of live.sources) assertModels(source.models, sum(source.daily), source.agent);
  });
  for (const source of live.sources) store.importSource(source);
  check('repeated identical imports have no growth', () => assert.deepEqual(store.dashboard({}).summary, first.summary));
  check('missing-price models retain tokens and remain visibly uncertain', () => {
    const missing = first.models.filter(m => m.unpricedModels.length);
    assert.deepEqual([...new Set(combined(missing).flatMap(m => m.unpricedModels))].sort(), [...(live.sourceTotals.unpricedModels ?? [])].sort());
    for (const row of missing) { assert.ok(row.pricingUncertain); assert.ok((row.totalTokens ?? row.componentTokens) > 0); }
  });
  const today = dateIn(timezone);
  const until = new Date(Date.parse(today) - 86400_000).toISOString().slice(0,10);
  const closed = await capture({ range: { until }, timezone });
  assert.deepEqual(closed.errors, []);
  const plain = (await report(['daily'], { until })).json;
  check(`closed range through ${until}: plain daily matches multi-section daily`, () => assertEqual(sum(combined(closed.sources).flatMap(s => s.daily)), plain.totals, 'Closed daily'));
  for (const source of closed.sources) {
    const focused = (await report([source.agent, 'daily'], { until }, { newer: newer(source.agent) })).json;
    check(`${source.agent}: focused daily totals reconcile`, () => assertEqual(sum(source.daily), { ...focused.totals, totalCost: focused.totals.totalCost ?? focused.totals.costUSD }, 'Focused agent'));
  }
  for (const source of live.sources) {
    const focused = (await report([source.agent, 'session'], {}, { newer: newer(source.agent) })).json;
    const stable = source.sessions.filter(s => !s.lastActivity || dateIn(timezone, new Date(s.lastActivity)) < today).sort((a,b) => b.totalTokens - a.totalTokens).slice(0,3);
    check(`${source.agent}: ${stable.length} high-usage completed/stable sessions reconcile`, () => {
      assert.ok(stable.length > 0);
      for (const session of stable) {
        const match = focused.sessions.find(s => s.sessionId === session.id);
        assert.ok(match);
        assertEqual(session, { ...match, totalCost: match.totalCost ?? match.costUSD }, 'Focused session');
      }
    });
  }
  const selectedDate = combined(closed.sources).flatMap(s => s.daily).map(r => r.date).sort().at(-1);
  const independentDay = plain.daily.find(row => row.period === selectedDate);
  const storedDay = sum(combined(store.dashboard({ since: selectedDate, until: selectedDate }).agents));
  check('one-day SQLite filter matches an independently scanned ccusage daily bucket', () => assertEqual(storedDay, independentDay, 'One day'));
  const bounded = (await report(['daily', '--by-agent'], { since: selectedDate, until: selectedDate })).json;
  const differences = Object.fromEntries(['inputTokens','outputTokens','cacheReadTokens','cacheCreationTokens','totalTokens','totalCost']
    .map(key => [key, storedDay[key] - bounded.totals[key]])
    .filter(([key, difference]) => Math.abs(difference) > (key === 'totalCost' ? 0.000001 : 0)));
  if (Object.keys(differences).length) {
    sourceQueryWarnings.push({ date: selectedDate, fullScanMinusBounded: differences,
      message: `Native since/until query differs from the full-scan daily bucket. ccusage ${live.version} Codex may skip old-directory files with stale mtime. The dashboard intentionally uses full scans, then SQLite date filters.` });
    console.log(`WARN ${selectedDate}: native bounded query differs; see data/validation.json and docs/DATA_MODEL.md. Dashboard full-scan bucket reconciliation passed.`);
  } else console.log('PASS native bounded CLI agrees for the sampled day');
  const ranged = (await report(['daily', '--by-agent'], { until })).json;
  check('stored date filter and source range use the same calendar', () => assertEqual(sum(combined(store.dashboard({ until }).agents)), ranged.totals, 'Stored closed range'));
  const summary = { checkedAt: new Date().toISOString(), ccusageVersion: live.version, timezone, checks, sourceQueryWarnings, previousSnapshot,
    agents: live.sources.map(s => s.agent), allTimeTotals: first.summary,
    note: 'All-time reconciles against captured ccusage snapshot; independently repeated commands use closed dates because active usage advances. Session reports are lifetime, not date-range totals.' };
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  writeFileSync(join(ROOT, 'data/validation.json'), JSON.stringify(summary, null, 2));
  console.log(`${checks.length} real-data checks passed. Local report: data/validation.json`);
} finally { store.close(); }
