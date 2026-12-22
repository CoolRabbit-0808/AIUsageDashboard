import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { COLLECTOR, NEWER_CCUSAGE_VERSION } from '../backend/app/agents.js';
import { resolveBinary, runJson, version, CCUSAGE_VERSION } from '../backend/app/ccusage_client.js';
import { collect } from '../backend/app/collector.js';
import { normalizeUnified, enrichCodex } from '../backend/app/normalize.js';
import { Store } from '../backend/app/db.js';
import { sourceDetail } from '../backend/app/source-details.js';

test('a computer without the Visual C++ runtime is told what to install', { skip: process.platform !== 'win32' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ai-usage-runtime-')), store = new Store(':memory:');
  try {
    // The real collector, asking for a DLL that no computer has.
    const program = readFileSync(resolveBinary()), name = program.indexOf('VCRUNTIME140.dll');
    assert.ok(name > 0, 'The collector no longer needs this runtime, so the notice can go');
    program.write('VCRUNTIMEXXX.dll', name, 'latin1');
    const binary = join(folder, 'ccusage.exe');
    writeFileSync(binary, program);
    const health = await collect(store, { getVersion: () => version({ binary }) });
    const detail = sourceDetail({ ...health, collecting: false }, COLLECTOR);
    assert.deepEqual([detail.status, detail.reasonCode], ['error', 'runtime']);
    assert.match(detail.reason, /https:\/\/aka\.ms\/vc14\/vc_redist\.x64\.exe/);
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

// Synthetic token_count format remains verified against the installed native parser.
// No user logs/configuration are used; the focused command sees only this synthetic CODEX_HOME.
test('native ccusage version matches the validated application and dependency pins', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies.ccusage, CCUSAGE_VERSION);
  assert.equal(await version(), CCUSAGE_VERSION);
  assert.equal(pkg.dependencies['ccusage-newer'], 'npm:ccusage@' + NEWER_CCUSAGE_VERSION);
  assert.equal(await version({ newer: true }), NEWER_CCUSAGE_VERSION);
});

test('compressed Codex history survives refresh, archive moves and repeated imports', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ai-usage-synthetic-'));
  const store = new Store(':memory:');
  // zstdCompressSync of the synthetic event below (generated with Electron's bundled Node 24).
  // Static bytes keep fixture inputs independent of runtime compression. No private rollout content.
  const compressed = Buffer.from('KLUv/WAgAJUFAJLLIx5gZ9sGqHpeRrTI1+ixWW+r3xDk3MZH24vTIAAcCRiDpmkaNFY298+QlFXLLfXwQ6MZ/uFZVp16QNKREh1AEvkhHvTGsFWqZGNSt1y/L27FQTAUzZSjL014YYFVv/cyjKRVAu4EepK8EMl+V9qSerVAj64M0b8HICIBESGiwgEonOKc4jDQODpbspsuqp8ICwB/2DigOnUVZ4jqx5O4esqK03NTS08VDkBZawRCRQE=', 'base64');
  // A distinct timestamp keeps the independent archived session out of upstream replay deduplication.
  const archived = Buffer.from('KLUv/WAgAJUFAJLLIx5gR+MG0aqBFErpU6XBkb8ShEHwRYlWkvvJMASOVg4Ay7IsiZg295GgkLYaP93CMVErfMzTeLVuwVCFOrbAUOOYedKf4tpaRJ+i+ik7nvEzBUEw7ZCnsz04YYK2ju+msKHaGnAf0g9lZlB3PPIS1W0P9unrDH38QGYSmSkzBRwBdMw5pkCJnu4S7bfJ6h8CCwB/2DigOnUVZ4jqx5O4esqK03NTS08VDkBZawRCRQE=', 'base64');
  const event = timestamp => JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
    model: 'gpt-5.6-sol', last_token_usage: { input_tokens: 100, cached_input_tokens: 60, cache_creation_input_tokens: 10,
      output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 } } } }) + '\n';
  const rollout = 'rollout-2026-11-13T13-00-00-019ab000-0000-7000-8000-000000000001';
  const active = join(root, 'sessions', '2026', '11', '13', `${rollout}.jsonl`);
  const archivedTwin = join(root, 'archived_sessions', '2026', '11', '13', `${rollout}.jsonl`);
  try {
    mkdirSync(dirname(active), { recursive: true });
    mkdirSync(dirname(archivedTwin), { recursive: true });
    writeFileSync(active, event('2026-11-13T13:00:00.000Z'));
    const query = async args => {
      const result = await runJson(['codex', ...args, '--speed', 'standard'], {}, { timezone: 'Australia/Sydney', env: { CODEX_HOME: root } });
      assert.equal(result.hasDiagnostics, false);
      return result;
    };
    const normalizedRow = r => {
      assert.equal(Object.keys(r.models).length, 1); // This fixture uses one model, so its cost is the parent cost.
      return { ...r, agent: 'codex', totalCost: r.costUSD,
        modelBreakdowns: Object.entries(r.models).map(([modelName,m]) => ({ ...m, modelName, cost: r.costUSD })) };
    };
    // Build unified-shaped fixtures from focused output, isolating this test from other real agents.
    async function snapshot() {
      const focused = (await query(['daily'])).json, session = (await query(['session'])).json;
      const unified = { daily: focused.daily.map(d => ({ ...normalizedRow(d), period: d.date, agents: [normalizedRow(d)] })),
        session: session.sessions.map(s => ({ ...normalizedRow(s), period: s.sessionId })),
        totals: { ...focused.totals, totalCost: focused.totals.costUSD } };
      return { focused, unified };
    }
    const { focused, unified } = await snapshot();
    const source = normalizeUnified(unified)[0]; enrichCodex(source, focused); store.importSource(source);
    const initial = store.dashboard({});
    assert.equal(initial.summary.totalTokens, 120);
    const originalId = `2026/11/13/${rollout}`;
    assert.equal(initial.sessions[0].id, originalId);
    // Replace only the synthetic old representation: the original ID must remain unchanged.
    writeFileSync(`${active}.zst`, compressed);
    rmSync(active);
    writeFileSync(join(root, 'archived_sessions', 'archive-only.jsonl.zst'), archived);
    writeFileSync(archivedTwin, event('2026-11-14T13:00:00.000Z'));
    // A different-day compressed twin must lose to the plain active file; an archived twin also loses.
    writeFileSync(join(root, 'sessions', 'new.jsonl'), event('2026-11-14T13:00:00.000Z'));
    writeFileSync(join(root, 'sessions', 'new.jsonl.zst'), compressed);
    writeFileSync(join(root, 'archived_sessions', 'new.jsonl.zst'), compressed);
    const refresh = ({ focused, unified }) => collect(store, { present: () => false, getVersion: async options => options?.newer ? 'not read here' : version(),
      query: async args => ({ json: args[0] === 'daily' ? unified : focused, hasDiagnostics: false }) });
    const health = await refresh(await snapshot());
    assert.equal(health.status, 'ok', JSON.stringify(health));
    assert.equal(store.dashboard({ since: '2026-11-15', until: '2026-11-15' }).summary.totalTokens, 120);
    assert.equal(store.dashboard({}).summary.totalTokens, 360);
    const oldIds = new Set(store.dashboard({}).sessions.map(s => s.id));
    assert.ok(initial.sessions.every(s => oldIds.has(s.id)));
    rmSync(archivedTwin);
    const archivedRollout = join(root, 'archived_sessions', `${rollout}.jsonl.zst`);
    renameSync(`${active}.zst`, archivedRollout);
    writeFileSync(join(root, 'sessions', 'new-after-archive.jsonl'), event('2026-11-15T13:00:00.000Z'));
    const afterArchive = await snapshot();
    assert.ok(afterArchive.unified.session.some(row => row.period === rollout));
    assert.ok(!afterArchive.unified.session.some(row => row.period === originalId));

    assert.equal((await refresh(afterArchive)).status, 'ok');
    assert.deepEqual(store.dashboard({}).sessions.find(session => session.id === originalId), initial.sessions[0]);
    assert.equal(store.dashboard({ since: '2026-11-16', until: '2026-11-16' }).summary.totalTokens, 120);
    assert.equal((await refresh(afterArchive)).status, 'ok');
    assert.equal(store.dashboard({}).summary.totalTokens, 480);
    assert.equal(store.dashboard({}).sessions.length, 4);

    renameSync(archivedRollout, `${active}.zst`);
    assert.equal((await refresh(await snapshot())).status, 'ok');
    assert.equal(store.dashboard({}).sessions.length, 4);
  } finally {
    store.close();
    const absolute = resolve(root), allowed = resolve(tmpdir());
    if (!absolute.startsWith(allowed + sep) || !absolute.slice(allowed.length + 1).startsWith('ai-usage-synthetic-')) throw new Error('Unsafe synthetic cleanup path');
    rmSync(absolute, { recursive: true });
  }
});
test('installed ccusage honors Sydney midnight/DST, normalized input and archived duplicate precedence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ai-usage-synthetic-'));
  try {
    mkdirSync(join(root, 'sessions')); mkdirSync(join(root, 'archived_sessions'));
    const event = timestamp => JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
      model: 'gpt-5.6-sol', last_token_usage: { input_tokens: 100, cached_input_tokens: 60, cache_creation_input_tokens: 10,
        output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 } } } });
    const timestamps = ['2026-09-21T13:59:59.000Z', '2026-09-21T14:00:00.000Z', '2026-10-03T15:59:59.000Z',
      '2026-10-03T16:00:00.000Z', '2026-10-04T12:59:59.000Z', '2026-10-04T13:00:00.000Z'];
    for (const [index, timestamp] of timestamps.entries()) writeFileSync(join(root, 'sessions', `synthetic-${index}.jsonl`), event(timestamp) + '\n');
    writeFileSync(join(root, 'archived_sessions', 'synthetic-0.jsonl'), event(timestamps[0]) + '\n');
    writeFileSync(join(root, 'archived_sessions', 'archive-only.jsonl'), event('2026-09-20T14:00:00.000Z') + '\n');
    const { json } = await runJson(['codex', 'daily', '--speed', 'standard'], {}, { timezone: 'Australia/Sydney', env: { CODEX_HOME: root } });
    assert.deepEqual(json.daily.map(d => [d.date, d.totalTokens]), [ ['2026-09-21',240], ['2026-09-22',120], ['2026-10-04',360], ['2026-10-05',120] ]);
    assert.equal(json.totals.totalTokens, 840);
    assert.equal(json.totals.inputTokens, 210);
    assert.equal(json.totals.cacheReadTokens, 420);
    assert.equal(json.totals.cacheCreationTokens, 70);
    assert.equal(json.totals.outputTokens, 140);
    assert.equal(json.totals.reasoningOutputTokens, 35);
    const bounded = (await runJson(['codex', 'daily', '--speed', 'standard'], { since: '2026-09-22', until: '2026-09-22' }, { timezone: 'Australia/Sydney', env: { CODEX_HOME: root } })).json;
    assert.equal(bounded.totals.totalTokens, 120);
  } finally {
    const absolute = resolve(root), allowed = resolve(tmpdir());
    if (!absolute.startsWith(allowed + sep) || !absolute.slice(allowed.length + 1).startsWith('ai-usage-synthetic-')) throw new Error('Unsafe synthetic cleanup path');
    rmSync(absolute, { recursive: true });
  }
});
test('full-history scan preserves valid Sydney events that ccusage since prefilter can omit with stale mtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ai-usage-synthetic-'));
  try {
    const folder = join(root, 'sessions', '2026', '09', '22');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'synthetic.jsonl');
    writeFileSync(file, JSON.stringify({ timestamp: '2026-09-22T14:02:36.791Z', type: 'event_msg', payload: { type: 'token_count', info: {
      model: 'gpt-5.6-sol', last_token_usage: { input_tokens: 100, cached_input_tokens: 60, cache_creation_input_tokens: 10,
        output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 } } } }) + '\n');
    const stale = new Date('2026-09-22T13:53:02.506Z');
    utimesSync(file, stale, stale);
    const options = { timezone: 'Australia/Sydney', env: { CODEX_HOME: root } };
    const full = (await runJson(['codex', 'daily', '--speed', 'standard'], {}, options)).json;
    assert.equal(full.daily.find(d => d.date === '2026-09-23').totalTokens, 120);
    const bounded = (await runJson(['codex', 'daily', '--speed', 'standard'], { since: '2026-09-23', until: '2026-09-23' }, options)).json;
    assert.equal(bounded.totals.totalTokens, 0, 'Pinned ccusage defect is explicit, not silently copied into the dashboard');
    const fresh = new Date('2026-09-22T14:03:00.000Z'); utimesSync(file, fresh, fresh);
    const recovered = (await runJson(['codex', 'daily', '--speed', 'standard'], { since: '2026-09-23', until: '2026-09-23' }, options)).json;
    assert.equal(recovered.totals.totalTokens, 120, 'Changing only synthetic mtime proves the prefilter cause');
  } finally {
    const absolute = resolve(root), allowed = resolve(tmpdir());
    if (!absolute.startsWith(allowed + sep) || !absolute.slice(allowed.length + 1).startsWith('ai-usage-synthetic-')) throw new Error('Unsafe synthetic cleanup path');
    rmSync(absolute, { recursive: true });
  }
});
