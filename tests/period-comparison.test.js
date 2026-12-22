import './sydney.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../backend/app/db.js';
import { createApp, listenLocally } from '../backend/app/main.js';
import { completedWeekRanges, metrics } from '../backend/app/metrics.js';

const now = new Date('2026-10-04T13:04:00Z'); // 00:04 in Sydney after the DST transition.
const fresh = '2026-10-04T13:02:00Z';

function usage(agent, date, input, output, cache, { extra = 0, cost = 0.25, unpriced = [], uncertain = false, fallback = false } = {}) {
  return { agent, date, ...metrics({
    inputTokens: input, outputTokens: output, cacheReadTokens: cache, cacheCreationTokens: 0,
    totalTokens: input + output + cache + extra, totalCost: cost, unpricedModels: unpriced,
    pricingUncertain: uncertain, isFallback: fallback,
  }) };
}

function save(store, agent, daily, updated = fresh) {
  store.importSource({ agent, daily, models: [], sessions: [] }, { now: updated, captureStartedAt: updated });
}

test('the two closed weeks exclude today and cover adjacent Sydney dates across DST, leap day, and New Year', () => {
  assert.deepEqual(completedWeekRanges('Australia/Sydney', new Date('2026-10-04T12:59:59.999Z')), {
    today: '2026-10-04', current: { since: '2026-09-27', until: '2026-10-03' },
    previous: { since: '2026-09-20', until: '2026-09-26' },
  });
  assert.deepEqual(completedWeekRanges('Australia/Sydney', now), {
    today: '2026-10-05', current: { since: '2026-09-28', until: '2026-10-04' },
    previous: { since: '2026-09-21', until: '2026-09-27' },
  });
  assert.deepEqual(completedWeekRanges('Australia/Sydney', new Date('2024-02-29T13:00:00Z')), {
    today: '2024-03-01', current: { since: '2024-02-23', until: '2024-02-29' },
    previous: { since: '2024-02-16', until: '2024-02-22' },
  });
  assert.deepEqual(completedWeekRanges('Australia/Sydney', new Date('2026-01-02T16:00:00Z')), {
    today: '2026-01-03', current: { since: '2025-12-27', until: '2026-01-02' },
    previous: { since: '2025-12-20', until: '2025-12-26' },
  });
});

test('period sums are by Agent, keep cache/extra out of fresh tokens, and retain pricing flags', () => {
  const store = new Store(':memory:');
  try {
    save(store, 'claude', [
      usage('claude', '2026-09-20', 9999, 0, 0),
      usage('claude', '2026-09-21', 35, 5, 60),
      usage('claude', '2026-09-27', 50, 10, 40),
      usage('claude', '2026-09-28', 80, 10, 250, { cost: 0.5, fallback: true }),
      usage('claude', '2026-10-04', 15, 5, 30, { cost: 0.5 }),
      usage('claude', '2026-10-05', 9999, 0, 0),
    ]);
    save(store, 'hermes', [
      usage('hermes', '2026-09-27', 20, 5, 5, { extra: 5, cost: 0.5, uncertain: true }),
      usage('hermes', '2026-10-04', 5, 10, 2, { extra: 3, cost: 0.125 }),
    ]);
    save(store, 'codex', [
      usage('codex', '2026-09-27', 9, 1, 15, { cost: 0.25 }),
      usage('codex', '2026-10-04', 19, 1, 20, { cost: 0, unpriced: ['synthetic-model'] }),
    ]);
    const rows = new Map(store.periodComparison(now).agents.map(row => [row.agent, row]));
    const claude = rows.get('claude');
    assert.equal(claude.current.metrics.totalTokens, 390);
    assert.equal(claude.previous.metrics.totalTokens, 200);
    assert.equal(claude.current.metrics.isFallback, true);
    assert.deepEqual(claude.delta, { totalTokens: 190, freshTokens: 10, totalCost: 0.5 });
    const hermes = rows.get('hermes');
    assert.equal(hermes.previous.metrics.totalCost, 0.5);
    assert.equal(hermes.previous.metrics.pricingUncertain, true);
    assert.deepEqual(hermes.delta, { totalTokens: -15, freshTokens: -10, totalCost: null });
    const codex = rows.get('codex');
    assert.deepEqual(codex.current.metrics.unpricedModels, ['synthetic-model']);
    assert.deepEqual(codex.delta, { totalTokens: 15, freshTokens: 10, totalCost: null });
  } finally { store.close(); }
});

test('known empty windows are zero, failed or stale sources keep saved values without a delta', () => {
  const store = new Store(':memory:');
  try {
    save(store, 'claude', [usage('claude', '2026-09-28', 12, 3, 17)]);
    save(store, 'codex', [usage('codex', '2026-10-04', 9, 1, 20)]);
    store.sourceStatus('codex', 'error', 'Synthetic collection failed');
    save(store, 'hermes', [usage('hermes', '2026-09-27', 2, 3, 4)], '2026-10-04T12:59:59Z');
    store.sourceStatus('openclaw', 'empty', 'Synthetic empty source');
    const rows = new Map(store.periodComparison(now).agents.map(row => [row.agent, row]));
    const claude = rows.get('claude');
    assert.equal(claude.previous.hasRecords, false);
    assert.equal(claude.previous.metrics.totalCost, 0);
    assert.deepEqual(claude.delta, { totalTokens: 32, freshTokens: 15, totalCost: 0.25 });
    const codex = rows.get('codex');
    assert.equal(codex.status, 'abnormal');
    assert.equal(codex.current.metrics.totalTokens, 30);
    assert.equal(codex.previous.metrics, null);
    assert.deepEqual(codex.delta, { totalTokens: null, freshTokens: null, totalCost: null });
    const hermes = rows.get('hermes');
    assert.equal(hermes.status, 'stale');
    assert.equal(hermes.previous.metrics.totalTokens, 9);
    assert.equal(hermes.delta.totalTokens, null);
    const missing = rows.get('openclaw');
    assert.equal(missing.status, 'missing');
    assert.equal(missing.current.metrics, null);
    assert.equal(missing.delta.totalCost, null);
    store.sourceStatus('openclaw', 'absent', 'No records returned; previous data retained');
    const silent = store.periodComparison(now).agents.find(row => row.agent === 'openclaw');
    assert.deepEqual([silent.status, silent.current.metrics, silent.delta.totalTokens], ['absent', null, null]);
    assert.equal(store.periodComparison(new Date('2026-10-04T13:18:00Z')).agents.find(row => row.agent === 'claude').status, 'stale');
  } finally { store.close(); }
});

test('a scan crossing midnight waits for a scan that started in the new Sydney day', () => {
  const store = new Store(':memory:');
  const source = { agent: 'codex', daily: [usage('codex', '2026-10-04', 9, 1, 20)], models: [], sessions: [] };
  const beforeMidnight = '2026-10-04T12:59:59Z';
  try {
    store.importSource(source, { now: fresh });
    store.setMeta('health', { lastAttempt: beforeMidnight });
    assert.equal(store.periodComparison(now).agents[0].status, 'stale', 'Legacy snapshot used the earlier attempt time');
    store.importSource(source, { now: fresh, captureStartedAt: beforeMidnight });
    store.setMeta('health', { lastAttempt: '2026-10-04T13:03:00Z' });
    const retained = store.periodComparison(now).agents[0];
    assert.equal(retained.status, 'stale', 'A newer global attempt cannot override the saved source timestamp');
    assert.equal(retained.current.metrics.totalTokens, 30);
    assert.equal(retained.delta.totalTokens, null);
    store.importSource(source, { now: '2026-10-04T13:03:30Z', captureStartedAt: '2026-10-04T13:03:00Z' });
    assert.equal(store.periodComparison(now).agents[0].delta.totalTokens, 30);
  } finally { store.close(); }
});

test('the local endpoint ignores dashboard filters and returns only the two weeks and Agent aggregates', async () => {
  const store = new Store(':memory:');
  const clock = new Date();
  const ranges = completedWeekRanges('Australia/Sydney', clock);
  for (const agent of ['claude', 'codex']) {
    save(store, agent, [usage(agent, ranges.current.until, 10, 10, 20)], clock.toISOString());
  }
  const server = createApp(store);
  await listenLocally(server);
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/api/period-comparison';
    const result = await fetch(url + '?agent=claude&since=2024-01-01&model=filter');
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.equal(body.timezone, 'Australia/Sydney');
    assert.ok(body.current.until < body.today);
    assert.deepEqual(body.agents.map(row => [row.agent, row.current.metrics?.totalTokens]), [['claude', 40], ['codex', 40]]);
    assert.equal('sessions' in body, false);
    assert.equal((await fetch(url, { headers: { Origin: 'https://example.test' } })).status, 403);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  } finally { await new Promise(resolve => server.close(resolve)); store.close(); }
});
