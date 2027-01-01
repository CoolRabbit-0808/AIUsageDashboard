import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../backend/app/db.js';
import { collect } from '../backend/app/collector.js';
import { keepVanished } from '../backend/app/history-recovery.js';
import { metrics, sum } from '../backend/app/metrics.js';
import { checkSources, sourceDetail } from '../backend/app/source-details.js';

const oldDay = '2026-11-14', gapDay = '2026-11-15', freshDay = '2026-11-16';
const options = { recoverHistory: true };
const counts = value => metrics({ inputTokens: value, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: value, totalCost: value / 100 });

function snapshot(agent, records) {
  const rows = records.map(([id, date, value, model = 'synthetic', unpriced = false]) => ({
    id, date, model, ...counts(value),
    ...(unpriced && { totalCost: 0, pricingUncertain: true, unpricedModels: [model] }),
  }));
  const days = [...new Set(rows.map(r => r.date))];
  const ids = [...new Set(rows.map(r => r.id))];
  return {
    agent,
    daily: days.map(date => ({ agent, date, ...sum(rows.filter(r => r.date === date)) })),
    models: days.flatMap(date => {
      const bucket = rows.filter(row => row.date === date);
      return [...new Set(bucket.map(row => row.model))].map(model => ({ agent, date, model, ...sum(bucket.filter(row => row.model === model)) }));
    }),
    sessions: ids.map(id => {
      const events = rows.filter(r => r.id === id).sort((a, b) => a.date.localeCompare(b.date));
      return { agent, id, ...sum(events), models: [...new Set(events.map(r => r.model))],
        startDate: agent === 'hermes' ? events[0].date : null,
        lastActivity: agent === 'claude' ? events.at(-1).date + 'T01:00:00Z' : null };
    }),
  };
}

// Synthetic UUIDv7 rollouts, generated near the beginning of the Sydney day (the previous UTC day).
function rollout(day, n) {
  const ms = Date.parse(day + 'T00:05:00+11:00') + n * 1000;
  const hex = ms.toString(16).padStart(12, '0');
  return day.replaceAll('-', '/') + '/rollout-' + day + 'T00-05-0' + n + '-' + hex.slice(0, 8) + '-' + hex.slice(8) + '-7000-8000-000000000000';
}
const lost = rollout(gapDay, 1), active = rollout(gapDay, 2), later = rollout(freshDay, 3);
function codex(records) {
  const result = snapshot('codex', records);
  for (const session of result.sessions) {
    const day = records.filter(r => r[0] === session.id).map(r => r[1]).sort().at(-1);
    session.lastActivity = day + 'T01:00:00Z';
  }
  return result;
}

test('Codex keeps the missing single-day rollout alongside same-day growth and an archive move, then releases it once', () => {
  const store = new Store(':memory:');
  try {
    const archived = active.split('/').at(-1);
    const before = codex([[lost, gapDay, 12, 'synthetic', true], [active, gapDay, 27]]);
    const report = codex([[archived, gapDay, 31], [later, freshDay, 40]]);
    const original = structuredClone(report);
    store.importSource(before);
    assert.throws(() => store.importSource(report), /decreased/);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(store.importSource(report, options), { days: [gapDay], sessions: 1, retainedTokens: 12 });
      const view = store.dashboard({ agent: 'codex' });
      assert.equal(view.summary.totalTokens, 83);
      assert.deepEqual(view.daily.map(r => r.totalTokens), [43, 40]);
      assert.equal(view.daily[0].pricingUncertain, true);
      assert.equal(view.daily[0].totalCost, 0.31);
      assert.deepEqual(view.sessions.map(s => s.id).sort(), [active, lost, later].sort());
      assert.equal(store.hasOwnHistory(), true);
      assert.equal(sourceDetail(store.health(), 'codex').status, 'partial');
      assert.deepEqual(report, original);
    }
    const returned = codex([[lost.split('/').at(-1), gapDay, 12, 'synthetic', true], [archived, gapDay, 31], [later, freshDay, 42]]);
    const doubled = codex([[lost, gapDay, 12], [lost.split('/').at(-1), gapDay, 12], [active, gapDay, 31], [later, freshDay, 42]]);
    const relabeled = codex([[lost, gapDay, 12, 'other'], [active, gapDay, 31], [later, freshDay, 42]]);
    assert.throws(() => store.importSource(doubled, options), /Ambiguous rollout/);
    assert.throws(() => store.importSource(relabeled, options), /Model details changed/);
    assert.equal(store.dashboard({}).summary.totalTokens, 83);
    assert.equal(store.sources()[0].status, 'partial');
    assert.equal(store.importSource(returned, options), undefined);
    assert.equal(store.dashboard({}).summary.totalTokens, 85);
    assert.equal(store.sources()[0].status, 'ok');
    assert.equal(store.hasOwnHistory(), false);
  } finally { store.close(); }
});

test('Codex retains an exact closed history across days and models, even when a whole day disappears', () => {
  const store = new Store(':memory:');
  try {
    const multi = rollout(oldDay, 1);
    store.importSource(codex([[multi, oldDay, 7, 'a'], [multi, gapDay, 4, 'b'], [active, gapDay, 8]]));
    const next = codex([[active, gapDay, 8], [later, freshDay, 19]]);
    assert.deepEqual(store.importSource(next, options), { days: [oldDay, gapDay], sessions: 1, retainedTokens: 11 });
    store.importSource(next, options);
    assert.equal(store.dashboard({}).summary.totalTokens, 38);
  } finally { store.close(); }
});

test('self-check rechecks a transient Codex decrease once and never accepts an unsafe replacement', async () => {
  const store = new Store(':memory:');
  try {
    const base = codex([[lost, gapDay, 12], [active, gapDay, 27]]);
    const unsafe = codex([[active, gapDay, 25], [later, freshDay, 42]]);
    const good = codex([[active, gapDay, 30], [later, freshDay, 42]]);
    store.importSource(base);
    const scan = report => {
      try { store.importSource(report, options); }
      catch (error) { store.sourceStatus('codex', 'error', error.message); }
      return store.health();
    };
    const phases = [];
    let scans = 0;
    const repaired = await checkSources(store, () => scan(++scans === 1 ? unsafe : good), phase => phases.push(phase));
    assert.equal(scans, 2);
    assert.equal(phases.at(-1), 'retrying-history');
    assert.equal(repaired.retried, true);
    assert.deepEqual(repaired.sources[0].history, { outcome: 'retained', retainedTokens: 12, addedTokens: 45 });
    const previous = store.dashboard({}).summary;
    const blocked = await checkSources(store, () => { scans++; return scan(unsafe); });
    assert.equal(scans, 4);
    assert.equal(blocked.sources[0].status, 'error');
    assert.equal(blocked.sources[0].recovered, false);
    assert.deepEqual(blocked.sources[0].history, { outcome: 'protected' });
    assert.deepEqual(store.dashboard({}).summary, previous);
    assert.equal(store.sources()[0].historyGaps.retainedTokens, 12);
    assert.doesNotMatch(JSON.stringify(blocked), /rollout-|retainedTokens|addedTokens/);
  } finally { store.close(); }
});

test('a retry for a different source counts Codex growth over the job and retention on the final scan', async () => {
  const store = new Store(':memory:');
  try {
    store.importSource(codex([[active, gapDay, 27]]));
    let scans = 0;
    const check = await checkSources(store, () => {
      if (++scans === 1) {
        store.importSource(codex([[active, gapDay, 27], [lost, gapDay, 12]]), options);
        store.sourceStatus('claude', 'error', 'ccusage command timed out');
      } else {
        store.importSource(codex([[active, gapDay, 27]]), options);
        store.sourceStatus('claude', 'ok', 'Validated ccusage snapshot', new Date().toISOString());
      }
      return store.health();
    });
    assert.equal(scans, 2);
    assert.equal(check.retried, true);
    assert.deepEqual(check.sources.find(row => row.agent === 'codex').history,
      { outcome: 'retained', retainedTokens: 12, addedTokens: 12 });
    assert.equal(check.sources.find(row => row.agent === 'claude').history, undefined);
    assert.equal(store.dashboard({ agent: 'codex' }).summary.totalTokens, 39);
  } finally { store.close(); }
});

test('self-check on an old Codex gap reports only changes since this check and sanitizes the clipboard summary', async () => {
  const store = new Store(':memory:');
  try {
    const first = codex([[lost, gapDay, 12], [active, gapDay, 27]]);
    store.importSource(first);
    store.sourceStatus('codex', 'partial', 'old', new Date().toISOString(), null, { days: [gapDay], sessions: 1 });
    const report = await checkSources(store, () => {
      store.importSource(codex([[active, gapDay, 28], [later, freshDay, 40]]), options);
      return store.health();
    });
    assert.equal(report.retried, false);
    assert.deepEqual(report.sources[0].history, { outcome: 'retained', retainedTokens: 12, addedTokens: 41 });
    const detail = sourceDetail(store.health(), 'codex');
    assert.match(detail.reason, /2026-11-15/);
    assert.doesNotMatch(detail.summary, /rollout-|2026-11-15|Token|retainedTokens|addedTokens/);
  } finally { store.close(); }
});

test('Codex rejects ambiguous replacements, unsupported splits, partial reports and smaller surviving sessions atomically', () => {
  const store = new Store(':memory:');
  try {
    const before = codex([[lost, gapDay, 12], [active, gapDay, 27]]);
    store.importSource(before);
    const candidate = [[active, gapDay, 31], [later, freshDay, 40]];
    const malformed = codex(candidate);
    malformed.models[0].totalCost += 1;
    for (const report of [
      codex([]), malformed, codex([[active, gapDay, 26], [later, freshDay, 40]]),
      codex([...candidate, [rollout(freshDay, 4), freshDay, 12, 'other']]),
      codex([...candidate, [rollout(gapDay, 5), gapDay, 18]]),
      codex([...candidate, [lost.replace('00-05-01', '00-05-06'), gapDay, 13]]),
      codex([...candidate, [active.split('/').at(-1), gapDay, 2]]),
      // A new rollout created the next day replays the old events, then grows.
      codex([[active, gapDay, 27], [later, gapDay, 12], [later, freshDay, 28]]),
      codex([[lost, gapDay, 5], ...candidate]),
    ]) {
      assert.throws(() => store.importSource(report, options), /decreased|ambiguous/i);
      assert.deepEqual(store.saved('sessions', 'codex'), before.sessions);
      assert.equal(store.dashboard({}).summary.totalTokens, 39);
    }
    for (const id of [rollout(oldDay, 1), lost.replace('-7000-', '-4000-'), 'unknown']) {
      store.importSource(codex([[id, gapDay, 12], [active, gapDay, 27]]), { acceptDecreases: true });
      assert.throws(() => store.importSource(codex(candidate), options), /decreased/);
    }
  } finally { store.close(); }
});

test('Claude preserves a missing multi-day session and accepts verified later growth without duplication', () => {
  const store = new Store(':memory:');
  try {
    const initial = snapshot('claude', [['old', oldDay, 50], ['old', gapDay, 30], ['live', freshDay, 9]]);
    initial.sessions.find(s => s.id === 'old').lastActivity = '2026-11-14T13:01:00Z';
    store.importSource(initial);
    const fresh = snapshot('claude', [['live', freshDay, 15], ['new', freshDay, 3]]);
    assert.throws(() => store.importSource(fresh), /decreased/);
    assert.deepEqual(store.importSource(fresh, options), { days: [oldDay, gapDay], sessions: 1 });
    assert.equal(store.sources()[0].status, 'partial');
    assert.deepEqual(store.dashboard({}).daily.map(day => day.totalTokens), [50, 30, 18]);
    store.importSource(fresh, options);
    const stable = store.dashboard({});
    assert.equal(stable.summary.totalTokens, 98);
    assert.equal(stable.sessions.length, 3);

    const restored = snapshot('claude', [['old', oldDay, 50], ['old', gapDay, 30], ['live', freshDay, 18], ['new', freshDay, 3]]);
    assert.equal(store.importSource(restored, options), undefined);
    assert.equal(store.sources()[0].status, 'ok');
    assert.equal(store.sources()[0].historyGaps, undefined);
    assert.equal(store.dashboard({}).summary.totalTokens, 101);
  } finally { store.close(); }
});

test('Claude rejects an old bucket with new usage, an unprovable date split, or a reduced known session', () => {
  const store = new Store(':memory:');
  try {
    const old = snapshot('claude', [['lost', oldDay, 7], ['known', gapDay, 13]]);
    store.importSource(old);
    const cases = [
      snapshot('claude', [['new-id', oldDay, 7], ['known', gapDay, 13], ['fresh', freshDay, 20]]),
      snapshot('claude', [['cross-day-copy', freshDay, 7], ['known', gapDay, 13], ['fresh', freshDay, 20]]),
      snapshot('claude', [['known', oldDay, 3], ['known', gapDay, 13], ['fresh', freshDay, 20]]),
      snapshot('claude', [['known', gapDay, 12], ['fresh', freshDay, 20]]),
    ];
    for (const current of cases) {
      assert.throws(() => store.importSource(current, options), /decreased/);
      assert.equal(store.dashboard({}).summary.totalTokens, 20);
    }
  } finally { store.close(); }
});

test('Hermes uses verified day/model membership and withholds an ambiguous same-day new ID', () => {
  const store = new Store(':memory:');
  try {
    const old = snapshot('hermes', [['missing', gapDay, 23, 'a'], ['known', gapDay, 30, 'b'], ['whole-day', oldDay, 13, 'b']]);
    const renamed = snapshot('hermes', [['new-id', gapDay, 23, 'a'], ['known', gapDay, 35, 'b'],
      ['copy', '2026-11-17', 13, 'b'], ['verified', freshDay, 60, 'a']]);
    const safe = snapshot('hermes', [['known', gapDay, 35, 'b'], ['verified', freshDay, 65, 'a']]);
    store.importSource(old);
    assert.deepEqual(store.importSource(renamed, options), { days: [oldDay, gapDay, '2026-11-17'], sessions: 2 });
    assert.deepEqual(store.dashboard({}).daily.map(day => day.totalTokens), [13, 53, 60]);
    assert.ok(!store.dashboard({}).sessions.some(session => ['new-id', 'copy'].includes(session.id)));
    store.importSource(safe, options);
    const reconciled = store.dashboard({});
    assert.deepEqual(reconciled.daily.map(day => day.totalTokens), [13, 58, 65]);
    assert.equal(reconciled.sessions.length, 4);
    store.importSource(safe, options);
    assert.deepEqual(store.dashboard({}).daily, reconciled.daily);
    assert.deepEqual(store.dashboard({}).models, reconciled.models);
    const wronglyMoved = snapshot('hermes', [['known', freshDay, 35, 'b'], ['verified', freshDay, 65, 'a']]);
    assert.throws(() => store.importSource(wronglyMoved, options), /decreased/);
  } finally { store.close(); }
});

test('Claude keeps the saved lifetime rows separate when an active ID shrinks and another covers it', () => {
  const store = new Store(':memory:');
  try {
    const old = snapshot('claude', [['past', oldDay, 7], ['live', gapDay, 90]]);
    const split = snapshot('claude', [['live', gapDay, 5], ['live', freshDay, 8], ['other', gapDay, 100]]);
    store.importSource(old);
    const saved = () => store.db.prepare('SELECT payload FROM sessions ORDER BY id').all();
    const before = saved();
    const ambiguous = snapshot('claude', [['live', freshDay, 8], ['b', gapDay, 100], ['c', gapDay, 100]]);
    assert.throws(() => store.importSource(ambiguous, options), /decreased/);
    assert.throws(() => store.importSource(split), /decreased/);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(store.importSource(split, options), { days: [oldDay], sessions: 1, sessionHold: true });
      assert.deepEqual(saved(), before);
      const verified = store.dashboard({ agent: 'claude' });
      assert.equal(verified.summary.totalTokens, 120);
      assert.equal(sum(verified.sessions).totalTokens, 120);
      assert.equal(verified.sessions.length, 3);
    }
    const lower = snapshot('claude', [['live', freshDay, 8], ['other', gapDay, 99]]);
    assert.throws(() => store.importSource(lower, options), /decreased/);
    assert.equal(store.dashboard({}).summary.totalTokens, 120);
    const growing = snapshot('claude', [['live', gapDay, 5], ['live', freshDay, 15], ['other', gapDay, 100]]);
    assert.ok(store.importSource(growing, options).sessionHold);
    assert.equal(store.dashboard({}).summary.totalTokens, 127);
    const restored = snapshot('claude', [['past', oldDay, 7], ['live', gapDay, 90], ['live', freshDay, 15], ['other', gapDay, 100]]);
    assert.equal(store.importSource(restored, options), undefined);
    assert.equal(store.getMeta('claudeSessionReview'), null);
    assert.equal(store.dashboard({}).summary.totalTokens, 212);
  } finally { store.close(); }
});

test('Hermes model switches keep prior attribution and count only the unallocated growth once', () => {
  const store = new Store(':memory:');
  try {
    store.importSource(snapshot('hermes', [['missing', gapDay, 7], ['active', gapDay, 30], ['peer', gapDay, 2]]));
    for (const amount of [41, 41, 53]) {
      const next = snapshot('hermes', [['active', gapDay, amount, 'different'], ['peer', gapDay, 2], ['new', freshDay, 10]]);
      assert.equal(store.importSource(next, options).modelChanges, 1);
      const result = store.dashboard({});
      assert.equal(result.summary.totalTokens, amount + 19);
      assert.equal(sum(result.sessions).totalTokens, amount + 19);
      assert.equal(sum(result.models).totalTokens, amount + 19);
      assert.equal(store.dashboard({ model: 'synthetic' }).summary.totalTokens, 49);
      const delta = store.dashboard({ model: '未分配（模型变更）' });
      assert.equal(delta.summary.totalTokens, amount - 30);
      assert.equal(delta.summary.pricingUncertain, true);
      assert.equal(delta.sessions.length, 1);
    }
    const wrong = snapshot('hermes', [['active', gapDay, 52, 'different'], ['peer', gapDay, 8], ['new', freshDay, 15]]);
    assert.throws(() => store.importSource(wrong, options), /decreased/);
    assert.equal(store.dashboard({}).summary.totalTokens, 72);
  } finally { store.close(); }
});

test('Hermes withholds a re-keyed equal copy even when its model name changed back', () => {
  const store = new Store(':memory:');
  try {
    store.importSource(snapshot('hermes', [['x', oldDay, 30, 'a']]));
    store.importSource(snapshot('hermes', [['x', oldDay, 40, 'b']]), options);
    store.importSource(snapshot('hermes', [['y', gapDay, 40, 'a'], ['z', freshDay, 2, 'b']]), options);
    assert.deepEqual(store.dashboard({}).daily.map(row => row.totalTokens), [40, 2]);
  } finally { store.close(); }
});

test('Hermes protects model identity even without missing sessions', () => {
  const store = new Store(':memory:');
  try {
    store.importSource(snapshot('hermes', [['active', gapDay, 30]]));
    const switched = snapshot('hermes', [['active', gapDay, 31, 'b']]);
    assert.equal(store.importSource(switched, options).modelChanges, 1);
    assert.equal(store.importSource(switched, options).modelChanges, 1);
    assert.equal(store.dashboard({}).summary.totalTokens, 31);
    assert.match(sourceDetail(store.health(), 'hermes').reason, /未分配/);
  } finally { store.close(); }
});

test('self-check applies guarded recovery through the normal collector and keeps a sanitized warning', async () => {
  const store = new Store(':memory:');
  const usage = value => ({ ...counts(value), agent: 'claude', modelBreakdowns: [{ ...counts(value), modelName: 'synthetic', cost: value / 100 }] });
  const day = (period, value) => ({ ...usage(value), period, agents: [usage(value)] });
  const session = (period, value, date) => ({ ...usage(value), period, metadata: { lastActivity: date + 'T01:00:00Z' } });
  store.importSource(snapshot('claude', [['old', oldDay, 11], ['keep', gapDay, 10]]));
  const query = async () => ({ json: { daily: [day(gapDay, 10), day(freshDay, 21)],
    session: [session('keep', 10, gapDay), session('new', 21, freshDay)], totals: usage(31) } });
  try {
    const report = await checkSources(store, () => collect(store, { query, present: () => false, getVersion: async () => '20.0.50' }));
    const claude = report.sources.find(row => row.agent === 'claude');
    assert.equal(claude.status, 'partial');
    assert.equal(claude.reasonCode, 'history-gap');
    assert.equal(report.retried, false);
    assert.match(claude.reason, /1 条已保存会话/);
    assert.equal(store.health().status, 'warning');
    assert.equal(store.dashboard({ since: freshDay }).summary.totalTokens, 21);
    const detail = sourceDetail(store.health(), 'claude');
    assert.doesNotMatch(detail.summary, /2026-11-14|1 条已保存会话/);

    await collect(store, { query: async () => { throw new Error('ccusage command timed out'); }, present: () => false, getVersion: async () => '20.0.50' });
    assert.equal(store.sources()[0].status, 'error');
    assert.deepEqual(store.sources()[0].historyGaps, { days: [oldDay], sessions: 1 });
    assert.equal(store.dashboard({}).summary.totalTokens, 42);
  } finally { store.close(); }
});

test('Hermes relabel without growth keeps the saved model and cost, updates peers and clears the error', () => {
  const store = new Store(':memory:');
  try {
    store.importSource(snapshot('hermes', [['a', oldDay, 30, 'paid'], ['b', oldDay, 4, 'other']]));
    const current = snapshot('hermes', [['a', oldDay, 30, 'unknown', true], ['b', oldDay, 6, 'other'], ['c', freshDay, 9, 'unknown', true]]);
    const original = structuredClone(current);
    assert.throws(() => store.importSource(current), /Model details/);
    store.sourceStatus('hermes', 'error', 'Model details changed');
    for (let i = 0; i < 2; i++) {
      assert.equal(store.importSource(current, options), undefined);
      assert.equal(sourceDetail(store.health(), 'hermes').status, 'ok');
      const view = store.dashboard({});
      assert.deepEqual(view.daily.map(r => r.totalTokens), [36, 9]);
      assert.equal(view.summary.totalCost, 0.36);
      assert.equal(view.models.length, 3);
      assert.equal(view.models.find(r => r.model === 'paid').totalCost, 0.3);
      assert.equal(view.models.find(r => r.model === 'paid').isFallback, true);
      assert.equal(view.models.find(r => r.model === 'unknown').totalTokens, 9);
      assert.equal(view.sessions.find(r => r.id === 'a').reportedPricing.totalCost, 0);
      assert.deepEqual(sum(view.models), sum(view.sessions));
      assert.deepEqual(sum(view.models), view.summary);
      assert.deepEqual(current, original);
    }
    const back = snapshot('hermes', [['a', oldDay, 30, 'paid'], ['b', oldDay, 6, 'other'], ['c', freshDay, 9, 'unknown', true]]);
    assert.equal(store.importSource(back, options), undefined);
    assert.equal(store.dashboard({}).summary.isFallback, false);
  } finally { store.close(); }
});

test('Hermes unpriced growth after a relabel preserves the baseline and never subtracts a missing price', () => {
  const store = new Store(':memory:');
  try {
    store.importSource(snapshot('hermes', [['x', oldDay, 30, 'paid']]));
    for (const amount of [30, 37, 37, 42]) {
      const next = snapshot('hermes', [['x', oldDay, amount, 'unknown', true]]);
      const gaps = store.importSource(next, options);
      const view = store.dashboard({});
      assert.equal(view.summary.totalTokens, amount);
      assert.equal(view.summary.totalCost, 0.3);
      assert.equal(view.models.find(r => r.model === 'paid').totalTokens, 30);
      assert.equal(sum(view.sessions).totalCost, view.summary.totalCost);
      if (amount > 30) {
        assert.equal(gaps.modelChanges, 1);
        const delta = view.models.find(r => r.model === '未分配（模型变更）');
        assert.equal(delta.totalTokens, amount - 30);
        assert.equal(delta.pricingUncertain, true);
        assert.equal(delta.totalCost, 0);
      }
    }
    const lower = snapshot('hermes', [['x', oldDay, 41, 'unknown', true]]);
    assert.throws(() => store.importSource(lower, options), /decreased/);
    assert.equal(store.dashboard({}).summary.totalTokens, 42);
  } finally { store.close(); }
});

test('usage that other agents delete, undo, re-date or cannot read is kept once and on its own day', () => {
  const day = n => '2026-11-' + String(n).padStart(2, '0');
  const report = (agent, rows) => {
    const made = snapshot(agent, rows.map(([id, n, tokens, model]) => [id, day(n), tokens, model]));
    if (['opencode', 'copilot'].includes(agent)) for (const row of made.sessions) {
      row.lastActivity = day(Math.max(...rows.filter(([id]) => id === row.id).map(([, n]) => n))) + 'T02:00:00.000Z';
    }
    return made;
  };
  // Each step is one collection: the day it ran, then what is on disk as [session, day, tokens, model].
  // The last figure is usage that the days keep but no session can be named for.
  const cases = {
    'undone, then used more on the same day': ['opencode', [[12, [['x', 12, 565]]], [12, [['x', 12, 165]]], [12, [['x', 12, 665]]]], { 12: 1065 }],
    'undone on an earlier day, with more use since': ['opencode', [[2, [['x', 1, 300], ['x', 2, 200]]], [3, [['x', 1, 300], ['x', 3, 350]]]], { 1: 300, 2: 200, 3: 350 }, 200],
    'deleted beside a session that stays undone': ['opencode', [[1, [['b', 1, 500]]], [1, [['b', 1, 400]]], [5, [['b', 1, 400], ['a', 5, 100], ['c', 5, 50]]],
      [5, [['b', 1, 400], ['c', 5, 60]]], [5, [['b', 1, 400], ['c', 5, 300]]]], { 1: 500, 5: 400 }],
    'a second deletion beside a larger new session': ['codebuff', [[12, [['a', 12, 100], ['b', 12, 10], ['c', 12, 30]]], [12, [['b', 12, 10], ['c', 12, 30]]],
      [12, [['c', 12, 30], ['e', 12, 200]]]], { 12: 340 }],
    'deleted while a larger session starts': ['opencode', [[12, [['a', 12, 100]]], [12, [['e', 12, 150]]]], { 12: 250 }],
    'moved to the next day with slightly less': ['copilot', [[10, [['x', 10, 155]]], [11, [['x', 11, 150]]]], { 10: 5, 11: 150 }],
    'dated by a file time that changes daily': ['gemini', [[1, [['x', 1, 100]]], [2, [['x', 2, 150]]], [3, [['x', 3, 200]]]], { 3: 200 }],
    'reported as one total on the first day after an undo': ['opencode', [[2, [['x', 1, 60], ['x', 2, 40]]], [2, [['x', 1, 100]]]], { 1: 100 }],
    'deleted while an older session of the same day goes on': ['goose', [[12, [['a', 10, 100], ['b', 10, 50], ['e', 12, 10]]], [12, [['b', 10, 300], ['e', 12, 10]]],
      [12, [['b', 10, 320], ['e', 12, 30]]]], { 10: 420, 12: 30 }],
    'deleted, with its copy now counted in full': ['opencode', [[2, [['p', 1, 500], ['f', 2, 40]]], [3, [['f', 1, 450], ['f', 2, 40], ['f', 3, 20]]]], { 1: 500, 2: 40, 3: 20 }],
    'unreadable once, then back and larger': ['kimi', [[1, [['a', 1, 100], ['b', 1, 50]]], [1, [['b', 1, 70]]], [1, [['a', 1, 130], ['b', 1, 80]]]], { 1: 210 }],
    'one session that changes its model': ['goose', [[12, [['a', 12, 125, 'm1']]], [12, [['a', 12, 167, 'm2']]]], { 12: 167 }],
    'one of two sessions that changes its model': ['goose', [[12, [['a', 12, 100, 'm1'], ['b', 12, 50, 'm1']]], [12, [['a', 12, 130, 'm2'], ['b', 12, 70, 'm1']]]], { 12: 200 }],
    'all history under a new model name, with one deletion': ['kimi', [[12, [['a', 11, 100, 'm1'], ['b', 12, 50, 'm1'], ['c', 12, 30, 'm1']]],
      [12, [['a', 11, 100, 'm2'], ['b', 12, 60, 'm2']]]], { 11: 100, 12: 90 }],
    'deleted while another one moves to a new day': ['droid', [[5, [['a', 5, 100], ['b', 3, 50]]], [6, [['b', 6, 70]]]], { 5: 100, 6: 70 }],
    'under new names with the same usage': ['goose', [[12, [['a', 10, 100], ['b', 10, 50], ['c', 12, 30]]], [12, [['d', 10, 100], ['e', 10, 50], ['f', 12, 30]]]], { 10: 150, 12: 30 }],
    'undone, unreadable, then back and larger': ['kimi', [[1, [['a', 1, 100]]], [1, [['a', 1, 60]]], [1, [['b', 1, 5]]], [1, [['a', 1, 75], ['b', 1, 5]]]], { 1: 120 }],
  };
  for (const [name, [agent, steps, expected, unnamed = 0]] of Object.entries(cases)) {
    const store = new Store(':memory:');
    try {
      for (const [on, rows] of steps) for (const repeat of [1, 2]) {
        assert.equal(store.importSource(report(agent, rows), { ...options, captureStartedAt: day(on) + 'T03:00:00.000Z' }), undefined, name + repeat);
      }
      const view = store.dashboard({});
      assert.deepEqual(Object.fromEntries(view.daily.map(row => [Number(row.date.slice(8)), row.totalTokens])), expected, name);
      assert.equal(sum(view.models).totalTokens, view.summary.totalTokens, name);
      assert.equal(sum(view.sessions).totalTokens, view.summary.totalTokens - unnamed, name);
      assert.ok(Math.abs(view.summary.totalCost - view.summary.totalTokens / 100) < 1e-9, name);
      assert.equal(store.sources()[0].status, 'ok', name);
    } finally { store.close(); }
  }
});

test('an unknown price stays visible on usage that only the dashboard still keeps', () => {
  const store = new Store(':memory:');
  try {
    const unpriced = ['a', gapDay, 100, 'mystery', true], other = ['b', gapDay, 50, 'known'];
    const unknown = () => { const view = store.dashboard({}); return [view.summary.totalTokens, view.summary.pricingUncertain, view.summary.unpricedModels, view.models.filter(row => row.pricingUncertain).map(row => [row.model, row.totalTokens])]; };
    store.importSource(snapshot('gemini', [unpriced, other]), options);
    for (const rows of [[other], [other], [['b', gapDay, 70, 'known']]]) {
      store.importSource(snapshot('gemini', rows), options);
      assert.deepEqual(unknown(), [100 + rows[0][2], true, ['mystery'], [['mystery', 100]]]);
    }
    // Hidden by a larger new session, so the model it had is the only lead.
    store.importSource(snapshot('gemini', [['c', gapDay, 300, 'known']]), options);
    assert.deepEqual(unknown().slice(0, 3), [470, true, ['mystery']]);
  } finally { store.close(); }
});

test('random cleanup, deletion, undo and unreadable files never repeat or block usage, nor lose what was reported', () => {
  const fields = ['inputTokens', 'cacheReadTokens', 'extraTokens'];
  const date = n => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
  const grouped = (rows, key, label) => [...Map.groupBy(rows, key).values()].map(group => ({ ...label(group[0]), ...sum(group) }));
  // Droid files a session under its last day and Goose under its first. The others date every record.
  const filed = { droid: Math.max, goose: Math.min };
  // Weights of a new session, more use, the next day, a cleanup, a deletion, an undo, an unreadable file and another model name.
  const scenes = { cleanup: [1, 6, 1, 1, 0, 0, 0, 0], deletion: [1, 6, 1, 0, 2, 0, 0, 0], undo: [1, 6, 1, 0, 0, 2, 0, 0], unreadable: [1, 6, 1, 0, 0, 0, 2, 0],
    renamed: [1, 6, 1, 0, 1, 0, 0, 2], everything: [2, 6, 1, 1, 2, 2, 1, 1] };
  for (const agent of ['opencode', 'gemini', 'droid', 'goose']) for (const [scene, weights] of Object.entries(scenes)) for (const closed of [0.1, 0.7]) for (let run = 1; run <= 4; run++) {
    if (agent === 'goose' && scene === 'undo') continue; // Its counters only grow.
    let seed = run * 104729 + scene.length * 31 + closed * 100, events = [], day = 0, next = 0, hidden = null, saved = { daily: [], models: [], sessions: [] }, through = '';
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648, below = n => Math.floor(random() * n);
    const use = id => {
      const inputTokens = 1 + below(900), cacheReadTokens = below(5000), extraTokens = below(3) ? 0 : below(50);
      events.push({ id, day, model: 'model-' + below(2), ...metrics({ inputTokens, outputTokens: 0, cacheReadTokens, cacheCreationTokens: 0,
        totalTokens: inputTokens + cacheReadTokens + extraTokens, totalCost: inputTokens / 1000 }) });
    };
    const report = rows => {
      const sessions = Map.groupBy(rows, row => row.id);
      const dated = rows.map(row => ({ ...row, date: date(filed[agent] ? filed[agent](...sessions.get(row.id).map(other => other.day)) : row.day) }));
      return { agent, daily: grouped(dated, row => row.date, ({ date }) => ({ agent, date })), models: grouped(dated, row => row.date + row.model, ({ date, model }) => ({ agent, date, model })),
        sessions: [...Map.groupBy(dated, row => row.id)].map(([id, group]) => ({ agent, id, startDate: null, models: [...new Set(group.map(row => row.model))].sort(), ...sum(group),
          lastActivity: agent === 'opencode' ? group.map(row => row.date).sort().at(-1) + 'T02:00:00.000Z' : null })) };
    };
    // No report shows what a session lost and regained between two collections.
    const seen = new Set(), lastSeen = new Map(), hiddenLoss = Object.fromEntries(fields.map(field => [field, 0]));
    for (let step = 0; step < 60; step++) {
      const ids = [...new Set(events.map(row => row.id))], id = ids[below(ids.length)];
      let pick = below(weights.reduce((a, b) => a + b)), action = 0;
      while (pick >= weights[action]) pick -= weights[action++];
      if (!ids.length || action === 0) use('session-' + next++);
      else if (action === 1) use(id);
      else if (action === 2) day++;
      else if (action === 3) { const recent = new Set(events.filter(row => row.day > day - 3).map(row => row.id)); events = events.filter(row => recent.has(row.id)); }
      else if (action === 4) events = events.filter(row => row.id !== id);
      else if (action === 5) { const undone = events.filter(row => row.id === id).slice(-1 - below(3)); if (agent !== 'goose') events = events.filter(row => !undone.includes(row)); }
      else if (action === 6) hidden = id;
      else for (const row of events) if (row.id === id) row.model = 'renamed-' + step;
      if (random() < closed) continue;
      const visible = events.filter(row => row.id !== hidden);
      hidden = null;
      for (const [name, rows] of Map.groupBy(visible, row => row.id)) {
        const before = lastSeen.get(name) ?? [], lost = sum(before.filter(row => !rows.includes(row))), gained = sum(rows.filter(row => !before.includes(row)));
        for (const field of fields) hiddenLoss[field] += Math.min(lost[field], gained[field]);
        lastSeen.set(name, rows);
        for (const row of rows) seen.add(row);
      }
      const stored = result => JSON.parse(JSON.stringify({ daily: result.daily, models: result.models, sessions: result.sessions }));
      const before = saved, label = `${agent} ${scene} ${closed} run ${run} step ${step}`;
      saved = stored(keepVanished(saved, report(visible), through));
      through = date(day);
      const actual = sum(saved.daily), expected = report([...seen]), truth = sum(expected.daily);
      for (const field of fields) {
        assert.ok(actual[field] <= truth[field], `${label}: ${field} counted twice`);
        assert.ok(actual[field] >= truth[field] - hiddenLoss[field], `${label}: ${field} lost`);
      }
      for (const row of saved.daily) for (const field of fields.slice(0, 2)) {
        assert.equal(saved.models.filter(model => model.date === row.date).reduce((total, model) => total + model[field], 0), row[field], `${label}: models and day disagree`);
      }
      const again = sum(keepVanished(saved, report(visible), through).daily);
      for (const field of fields) assert.equal(again[field], actual[field], `${label}: a repeated refresh changed ${field}`);
      if (filed[agent] || !['cleanup', 'deletion', 'undo', 'renamed'].includes(scene)) continue;
      for (const row of saved.daily) for (const field of fields) assert.ok(row[field] <= expected.daily.find(other => other.date === row.date)[field], `${label}: a day is too high`);
      for (const row of before.daily) for (const field of fields) assert.ok(saved.daily.find(other => other.date === row.date)[field] >= row[field], `${label}: a saved day shrank`);
    }
  }
});
