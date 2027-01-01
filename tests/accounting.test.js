import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUnified, enrichHermesDay, enrichCodex } from '../backend/app/normalize.js';
import { Store } from '../backend/app/db.js';
import { capture, collect } from '../backend/app/collector.js';
import { dateIn, sum } from '../backend/app/metrics.js';
import { execute, runJson, CCUSAGE_VERSION } from '../backend/app/ccusage_client.js';

const model = (name, input = 100) => ({ modelName: name, inputTokens: input, outputTokens: 20, cacheReadTokens: 800, cacheCreationTokens: 30, cost: 0, missingPricing: true });
const row = (models, extra = 0) => ({ ...Object.fromEntries(['inputTokens','outputTokens','cacheReadTokens','cacheCreationTokens'].map(k => [k, models.reduce((s,m) => s + m[k], 0)])),
  totalTokens: models.reduce((s,m) => s + m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheCreationTokens, extra), totalCost: 0,
  modelBreakdowns: models, modelsUsed: models.map(m => m.modelName) });
function fixture() {
  const m = [model('unknown-a'), model('unknown-b', 200)];
  const r = row(m, 50);
  return { daily: [{ ...r, agent: 'all', period: '2026-09-20', agents: [{ ...r, agent: 'hermes' }] }],
    session: m.map((model, i) => ({ ...row([model], i ? 30 : 20), agent: 'hermes', period: `synthetic-${i}` })),
    totals: { ...r, unpricedModels: ['unknown-a','unknown-b'] } };
}
function enriched() {
  const report = fixture();
  const source = normalizeUnified(report)[0];
  enrichHermesDay(source, '2026-09-20', { sessions: report.session.map(s => ({ ...s, sessionId: s.period })) });
  return source;
}

test('raw, components, fresh, cache and unknown cost stay separate; bounded sessions recover exact model raw totals', () => {
  const source = normalizeUnified(fixture())[0];
  assert.equal(source.daily[0].totalTokens, 2050);
  assert.equal(source.daily[0].freshTokens, 340);
  assert.equal(source.daily[0].extraTokens, 50);
  assert.equal(source.models[0].totalTokens, null);
  assert.equal(source.models[0].pricingUncertain, true);
  assert.equal(enriched().models[0].totalTokens, 970);
  assert.equal(enriched().models[1].totalTokens, 1080);
  assert.equal(sum(enriched().models).totalTokens, 2050);
});
test('equal Hermes totals cannot conceal a swapped model or a duplicate session ID', () => {
  const entry = row([model('a')]);
  const day = { date: '2026-09-20', ...sum([entry, entry]) };
  const session = (id, name) => ({ id, models: [name], ...entry });
  const source = () => ({ daily: [day], sessions: [session('x','a'), session('y','b')], models: [] });
  const focused = (sessionId, name) => ({ ...entry, sessionId, modelsUsed: [name] });
  assert.throws(() => enrichHermesDay(source(), day.date, { sessions: [focused('x','b'), focused('y','a')] }), /model changed/);
  assert.throws(() => enrichHermesDay(source(), day.date, { sessions: [focused('x','a'), focused('x','a')] }), /duplicate/);
});
test('missing, malformed, unsafe token fields, duplicates and unexplained pricing fail closed', () => {
  for (const change of [r => delete r.daily[0].agents, r => r.daily.push(r.daily[0]), r => r.session.push(r.session[0]),
    r => r.daily[0].agents[0].inputTokens = '100', r => r.totals.totalTokens = Number.MAX_SAFE_INTEGER + 1,
    r => r.totals.unpricedModels.push('not-in-breakdowns')]) {
    const report = fixture(); change(report); assert.throws(() => normalizeUnified(report));
  }
});
test('focused Codex preserves non-component raw totals and fallback metadata', () => {
  const report = fixture();
  report.daily[0].agents[0].agent = 'codex';
  for (const session of report.session) session.agent = 'codex';
  const source = normalizeUnified(report)[0];
  const day = source.daily[0];
  enrichCodex(source, { daily: [{ ...day, costUSD: day.totalCost, models: {
    'unknown-a': { ...report.session[0], isFallback: true, reasoningOutputTokens: 5 },
    'unknown-b': { ...report.session[1], isFallback: false, reasoningOutputTokens: 0 },
  } }] });
  assert.equal(source.models[0].totalTokens, 970);
  assert.equal(source.models[0].isFallback, true);
  assert.equal(sum(source.models).totalTokens, day.totalTokens);
});
test('repeat imports replace a complete source, retain previous good source on decrease, and preserve exact model filters', () => {
  const store = new Store(':memory:');
  try {
    const source = enriched();
    store.importSource(source); store.importSource(source);
    assert.equal(store.dashboard({}).summary.totalTokens, 2050);
    assert.equal(store.dashboard({ model: 'unknown-b' }).summary.totalTokens, 1080);
    assert.equal(store.dashboard({ since: '2026-09-21' }).summary.totalTokens, 0);
    assert.equal(store.dashboard({ since: '2026-09-21' }).sessions.length, 2); // Explicit lifetime scope.
    assert.throws(() => store.importSource({ agent: 'hermes', daily: [], models: [], sessions: [] }), /decreased/);
    assert.throws(() => store.importSource({ ...source, sessions: [] }), /sessions decreased/);
    assert.equal(store.dashboard({}).summary.totalTokens, 2050);
    assert.equal(store.db.prepare('SELECT count(*) n FROM daily_models').get().n, 2);
  } finally { store.close(); }
});
test('SQLite transaction rolls back duplicate-key failure', () => {
  const store = new Store(':memory:');
  try {
    const source = enriched(); store.importSource(source);
    assert.throws(() => store.importSource({ ...source, sessions: [...source.sessions, source.sessions[0]] }));
    assert.equal(store.dashboard({}).sessions.length, 2);
  } finally { store.close(); }
});
test('Codex archive identity never bypasses decrease or unambiguous matching checks', () => {
  const rollout = 'rollout-2026-09-20T12-00-00-019ab000-0000-7000-8000-000000000001';
  const datedId = `2026/09/20/${rollout}`;
  const [row] = enriched().sessions;
  const archived = { ...row, id: rollout, agent: 'codex' };
  const dated = { ...archived, id: datedId };
  const codex = { agent: 'codex', daily: [], models: [], sessions: [dated] };
  const store = new Store(':memory:');
  try {
    store.importSource(codex);
    for (const sessions of [
      [],
      [{ ...archived, cacheReadTokens: archived.cacheReadTokens - 1, inputTokens: archived.inputTokens + 1 }],
      [{ ...archived, id: rollout.replace('12-00-00', '12-01-00') }],
      [archived, { ...archived, id: `2026/09/21/${rollout}` }],
      [{ ...dated, outputTokens: dated.outputTokens - 1 }, archived],
    ]) {
      assert.throws(() => store.importSource({ ...codex, sessions }), /Source sessions decreased or disappeared/);
      assert.deepEqual(store.dashboard({}).sessions, [dated]);
    }

    const duplicateName = { ...dated, id: `2026/09/21/${rollout}` };
    assert.throws(() => store.importSource({ ...codex, sessions: [dated, duplicateName] }), /Ambiguous rollout/);
    // Seed the ambiguous state an older database might already have saved.
    store.importSource({ ...codex, sessions: [dated, duplicateName] }, { acceptDecreases: true });
    assert.throws(() => store.importSource({ ...codex, sessions: [archived] }), /Source sessions decreased or disappeared/);
    assert.equal(store.dashboard({}).sessions.length, 2);

    // An already archived session can move back to a dated path while keeping its saved identity.
    store.importSource({ ...codex, sessions: [archived] }, { acceptDecreases: true });
    store.importSource(codex);
    assert.deepEqual(store.dashboard({}).sessions, [archived]);

    const otherSource = { ...codex, agent: 'claude', sessions: [{ ...dated, agent: 'claude' }] };
    store.importSource(otherSource);
    assert.throws(() => store.importSource({ ...otherSource, sessions: [{ ...archived, agent: 'claude' }] }), /Source sessions decreased or disappeared/);
  } finally { store.close(); }
});
test('failed process and version/schema changes retain cached dashboard; refresh calls share one task', async () => {
  const store = new Store(':memory:');
  try {
    const report = fixture();
    const success = await collect(store, { present: () => false, getVersion: async () => CCUSAGE_VERSION, query: async args => ({
      json: args[0] === 'hermes' ? { sessions: report.session.map(session => ({ ...session, sessionId: session.period })) } : report,
    }) });
    assert.equal(success.status, 'ok');
    const captureStartedAt = success.sources[0].captureStartedAt;
    assert.equal(captureStartedAt, success.lastAttempt);
    assert.ok(Date.parse(captureStartedAt) <= Date.parse(success.sources[0].lastSuccess));
    let calls = 0;
    const options = { present: () => false, getVersion: async () => CCUSAGE_VERSION, query: async () => { calls++; throw new Error('ccusage command timed out'); } };
    const a = collect(store, options), b = collect(store, options);
    assert.equal(a, b); await a;
    assert.equal(calls, 1);
    assert.equal(store.health().status, 'error');
    assert.equal(store.health().sources[0].captureStartedAt, captureStartedAt);
    assert.equal(store.dashboard({}).summary.totalTokens, 2050);
    await assert.rejects(() => capture({ getVersion: async () => '99.0.0' }), /Untested/);
  } finally { store.close(); }
});
test('subprocess reports missing executable, malformed JSON and timeout without leaking output', async () => {
  await assert.rejects(() => execute([], { binary: 'nonexistent-ccusage-binary' }), /failed/);
  await assert.rejects(() => runJson(['-e', 'console.log("not-json")', '--'], {}, { binary: process.execPath, timezone: 'Australia/Sydney' }), /malformed/);
  await assert.rejects(() => execute(['-e', 'setTimeout(()=>{},10000)'], { binary: process.execPath, timeout: 50 }), /timed out/);
});
test('Sydney calendar boundaries include summer daylight saving and winter offset', () => {
  assert.equal(dateIn('Australia/Sydney', new Date('2026-09-21T13:59:59Z')), '2026-09-21');
  assert.equal(dateIn('Australia/Sydney', new Date('2026-09-21T14:00:00Z')), '2026-09-22');
  assert.equal(dateIn('Australia/Sydney', new Date('2026-12-21T12:59:59Z')), '2026-12-21');
  assert.equal(dateIn('Australia/Sydney', new Date('2026-12-21T13:00:00Z')), '2026-12-22');
});
test('desktop shutdown cancels only its own in-flight ccusage subprocess', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = execute(['-e', 'setTimeout(()=>{},30000)'], { binary: process.execPath, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /ccusage/);
  assert.ok(Date.now() - started < 3000);
});
