import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../backend/app/db.js';
import { normalizeUnified } from '../backend/app/normalize.js';
import { metrics, sum } from '../backend/app/metrics.js';
import { priceModel, priceSession, reportSum } from '../backend/app/official-pricing.js';
import { referenceDashboard, referencePrice } from '../frontend/src/pricing.ts';
import { monitorSummary } from '../frontend/src/floating-data.ts';

const date = '2026-12-13';
const sol = 'gpt-6.2-sol', alias = sol + '-900k';
function model(name, agent = 'hermes', cost = 0) {
  return { agent, model: name, date, ...metrics({
    inputTokens: 1e6, outputTokens: 2e6, cacheReadTokens: 3e6, cacheCreationTokens: 4e6,
    totalTokens: agent === 'hermes' ? 11e6 : 10e6, totalCost: cost,
    pricingUncertain: !cost, unpricedModels: cost ? [] : [name],
  }) };
}

test('every published Standard short-context rate is applied to the matching component', () => {
  // USD per 1M tokens, checked against OpenAI pricing.md 2026-12-15.
  const rates = {
    'gpt-6.3-astra': [8, 40, 0.4, 10], 'gpt-6.2-astra': [8, 40, 0.4, 10],
    'gpt-6.2-sol': [2, 10, 0.1, 2.5], 'gpt-6.1-sol': [2, 10, 0.1, 2.5],
    'gpt-6.1-terra': [1, 5, 0.05, 1.25], 'gpt-6-luna': [0.1, 0.5, 0.01, 0.125],
    'gpt-6-astra': [10, 50, 1, 12.5], 'gpt-6-sol': [2, 10, 0.2, 2.5],
    'gpt-5.6-sol': [5, 30, 0.5, 6.25], 'gpt-5.6-terra': [2, 12, 0.2, 2.5],
    'gpt-5.6-luna': [0.2, 1.2, 0.02, 0.25],
  };
  const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'];
  for (const [name, expected] of Object.entries(rates)) {
    for (const [i, field] of fields.entries()) {
      const row = { ...model(name), ...Object.fromEntries(fields.map(key => [key, key === field ? 1e6 : 0])),
        totalTokens: 1e6, extraTokens: 0 };
      assert.equal(priceModel(row).reference.officialUsd, expected[i], name + ' ' + field);
    }
  }
});

test('only verified Hermes window aliases inherit the corresponding base rate', () => {
  for (const base of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
    'gpt-6-sol', 'gpt-6-astra', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
    const name = base + '-900k';
    assert.deepEqual(priceModel(model(name)).reference, priceModel(model(base)).reference);
    assert.equal(priceModel(model(name, 'codex')).reference, undefined);
  }
  assert.equal(priceModel(model('gpt-6.3-astra-900k')).reference, undefined);
});

test('official rates use separate cache categories, count extra Hermes reasoning once and preserve aliases', () => {
  const h = model(alias);
  assert.equal(priceModel(h).reference.officialUsd, 42.3); // 2 + 30 + 0.30 + 10
  assert.equal(priceModel(h).model, alias);
  assert.equal(priceModel(model(sol, 'codex')).reference.officialUsd, 32.3);
  for (const name of ['gpt-6.2-astra', 'gpt-6.3-astra']) {
    assert.equal(priceModel(model(name)).reference.officialUsd, 169.2);
  }
  assert.deepEqual(h, model(alias));
  assert.deepEqual(priceModel(priceModel(h)), priceModel(h));
});

test('positive or ambiguous prices, unknown names, unmapped aliases and model-change deltas are not repriced', () => {
  const h = model(sol);
  for (const row of [model('other'), model(alias, 'codex'), model(sol + '-custom'), model(sol, 'hermes', 4),
    { ...h, totalCost: 1 }, { ...h, unpricedModels: [] }, { ...h, totalTokens: null },
    { ...h, modelBaseline: {} }, { ...h, agent: 'codex' }]) {
    assert.equal(priceModel(row).reference, undefined);
  }
  assert.equal(priceSession({ ...h, models: [sol, 'other'] }).reference, undefined);
});

test('an uncovered price remains visible alongside estimated and known amounts, including repeated model names', () => {
  const priced = priceModel(model(sol));
  const other = { ...model('other'), isFallback: true };
  const raw = reportSum([priced, other, model(sol, 'hermes', 3)]);
  assert.equal(raw.totalCost, 3);
  assert.equal(raw.isFallback, true);
  assert.deepEqual(raw.unpricedModels, [sol, 'other']);
  const displayed = referencePrice(raw);
  assert.equal(displayed.totalCost, 45.3);
  assert.equal(displayed.pricingUncertain, true);
  assert.deepEqual(displayed.unpricedModels, ['other']);
  assert.deepEqual(referencePrice(displayed), displayed);
  assert.equal(referencePrice(reportSum([priced, { ...model(sol), totalCost: 5 }])).pricingUncertain, true);
});

test('same-day Hermes model with a paid and a missing session only supplements the missing part', () => {
  const store = new Store(':memory:');
  const stamp = '2026-12-14T14:00:00Z';
  try {
    const parts = [model(sol), model(sol, 'hermes', 3)];
    const day = { agent: 'hermes', date, ...sum(parts) };
    const source = { agent: 'hermes', daily: [day], models: [{ ...day, model: sol }],
      sessions: parts.map((row, i) => ({ ...row, models: [sol], startDate: date, id: String(i) })) };
    store.importSource(source, { now: stamp, captureStartedAt: stamp });
    const view = referenceDashboard(store.dashboard({ model: sol }));
    assert.equal(view.summary.totalCost, 45.3);
    assert.equal(view.summary.pricingUncertain, false);
    assert.equal(sum(view.sessions).totalCost, 45.3);
    assert.equal(store.periodComparison(new Date(stamp)).agents[0].delta.referenceCost, 45.3);
    source.sessions.pop();
    store.importSource(source, { acceptDecreases: true });
    assert.equal(store.dashboard({}).summary.reference, undefined);
  } finally { store.close(); }
});

test('Hermes model switch only estimates the initial missing price if the entire session is still unpriced', () => {
  const make = (name, count, cost) => {
    const part = { agent: 'hermes', ...metrics({ ...model(name, 'hermes', cost), inputTokens: count * 1e6, totalTokens: (count + 10) * 1e6 }) };
    return { agent: 'hermes', daily: [{ ...part, date }], models: [{ ...part, date, model: name }],
      sessions: [{ ...part, id: 'x', startDate: date, models: [name] }] };
  };
  for (const cost of [0, 10]) {
    const store = new Store(':memory:');
    try {
      store.importSource(make(sol, 1, 0));
      store.importSource(make('gpt-6.3-astra', 2, cost), { recoverHistory: true });
      const view = referenceDashboard(store.dashboard({}));
      assert.equal(view.summary.totalCost, cost || 42.3);
      assert.equal(view.summary.pricingUncertain, true);
      assert.equal(view.sessions[0].totalCost, view.summary.totalCost);
      assert.equal(sum(view.models).totalCost, view.summary.totalCost);
      assert.equal(view.models.find(m => m.model === sol).totalCost, cost ? 0 : 42.3);
    } finally { store.close(); }
  }
});

test('mixed Codex session only supplements the missing breakdown, leaving source amounts unchanged', () => {
  const parts = [model(sol, 'codex'), model('priced', 'codex', 4)];
  const row = { agent: 'codex', ...sum(parts), modelBreakdowns: parts.map(m => ({
    ...m, modelName: m.model, cost: m.totalCost, missingPricing: !m.totalCost,
  })) };
  const [source] = normalizeUnified({ daily: [{ ...row, agents: [row], period: date }],
    session: [{ ...row, period: 'synthetic' }], totals: row });
  const session = priceSession(source.sessions[0]);
  assert.equal(session.totalCost, 4);
  assert.equal(session.reference.totalCost, 36.3);
  assert.equal(session.reference.pricingUncertain, false);
  assert.equal(session.pricingParts, undefined);
  assert.equal(priceSession({ ...source.sessions[0], totalCost: 5 }).reference, undefined);
});

test('estimates reconcile across dates, model filters, sessions, monitor and comparison without modifying SQLite', () => {
  const store = new Store(':memory:');
  const stamp = '2026-12-14T14:00:00Z';
  const first = model(alias), second = { ...model('paid', 'hermes', 2), date: '2026-12-06' };
  const models = [first, second];
  try {
    store.importSource({ agent: 'hermes', models, daily: models.map(({ model, ...row }) => row),
      sessions: models.map(({ model, date, ...row }) => ({ ...row, startDate: date, models: [model], id: model })) },
      { now: stamp, captureStartedAt: stamp });
    const saved = () => store.select('daily_models', {});
    const before = saved();
    const raw = store.dashboard({});
    assert.equal(raw.summary.totalCost, 2);
    assert.equal(raw.summary.pricingUncertain, true);
    const view = referenceDashboard(raw);
    assert.equal(view.summary.totalCost, 44.3);
    for (const rows of [view.models, view.agents, view.daily, view.sessions, view.daily.flatMap(d => d.agents)]) {
      assert.equal(sum(rows).totalCost, 44.3);
    }
    assert.equal(monitorSummary(view).officialUsd, 42.3);
    assert.equal(monitorSummary(view).cost, 44.3);
    assert.equal(view.sessions[0].models[0], alias);
    assert.equal(referenceDashboard(store.dashboard({ model: alias })).summary.totalCost, 42.3);
    assert.equal(referenceDashboard(store.dashboard({ until: '2026-12-06' })).summary.totalCost, 2);
    const comparison = store.periodComparison(new Date(stamp)).agents[0];
    assert.equal(comparison.delta.totalCost, null);
    assert.equal(comparison.delta.referenceCost, 40.3);
    assert.deepEqual(saved(), before);
  } finally { store.close(); }
});
