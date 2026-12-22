import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../backend/app/db.js';
import { createApp, listenLocally } from '../backend/app/main.js';
import { confirmSourceSummary, sourceDetail } from '../backend/app/source-details.js';
import { sourceAge } from '../frontend/src/floating-data.ts';

const now = Date.parse('2026-11-18T13:05:00Z');
const recent = '2026-11-18T13:00:00.000Z';
const earlier = '2026-11-18T12:30:00.000Z';
function health(changes = {}) {
  return { status: 'ok', collecting: false, lastAttempt: recent, version: '20.0.50', sources: [], ...changes };
}

test('each source has its own success time, age and state even when other sources succeed', () => {
  const data = health({ sources: [
    { agent: 'claude', status: 'ok', lastSuccess: recent },
    { agent: 'codex', status: 'ok', lastSuccess: earlier },
    { agent: 'hermes', status: 'error', lastSuccess: earlier, message: 'Previously detected source absent; previous data retained' },
  ] });
  const claude = sourceDetail(data, 'claude', now);
  assert.equal(claude.status, 'ok');
  assert.equal(claude.lastSuccess, recent);
  assert.equal(claude.summary, null);
  assert.equal(sourceAge(claude.lastSuccess, now), '5 分钟前');
  const codex = sourceDetail(data, 'codex', now);
  assert.equal(codex.status, 'stale');
  assert.equal(codex.lastSuccess, earlier);
  assert.equal(sourceAge(codex.lastSuccess, now), '35 分钟前');
  const hermes = sourceDetail(data, 'hermes', now);
  assert.equal(hermes.status, 'error');
  assert.equal(hermes.reasonCode, 'absent');
  assert.equal(hermes.lastSuccess, earlier);
  const kept = sourceDetail(health({ sources: [{ agent: 'gemini', status: 'ok', lastSuccess: recent, keptDays: 12 }] }), 'gemini', now);
  assert.deepEqual([kept.status, kept.label, kept.reasonCode], ['ok', '采集正常', 'kept']);
  assert.match(kept.reason, /不再报告的用量.*涉及 12 天/);
  const retry = sourceDetail({ ...data, status: 'collecting', collecting: true, message: 'Reading local ccusage data' }, 'hermes', now);
  assert.equal(retry.status, 'collecting');
  assert.equal(retry.lastSuccess, earlier);
  assert.equal(retry.reasonCode, null);
  assert.equal(retry.summary, null);
});

test('first read, absent source, bad timestamps and system clock do not manufacture a success time', () => {
  assert.equal(sourceDetail(health({ lastAttempt: null }), 'claude', now).status, 'pending');
  const missing = sourceDetail(health(), 'claude', now);
  assert.equal(missing.status, 'missing');
  assert.equal(missing.lastSuccess, null);
  assert.equal(sourceAge(missing.lastSuccess, now), '—');
  const invalid = health({ sources: [{ agent: 'claude', status: 'ok', lastSuccess: '2026-02-30T12:00:00Z' }] });
  assert.equal(sourceDetail(invalid, 'claude', now).lastSuccess, null);
  const clock = health({ sources: [{ agent: 'claude', status: 'ok', lastSuccess: '2026-11-18T13:10:00Z' }] });
  const future = sourceDetail(clock, 'claude', now);
  assert.equal(future.reasonCode, 'clock');
  assert.equal(sourceAge(future.lastSuccess, now), '时钟待核对');
});

test('diagnostics keep only fixed source labels, classified reasons and validated metadata', () => {
  const marker = 'PRIVATE_FIXTURE_should_never_appear';
  const badVersion = 'version ' + marker;
  const raw = health({
    status: 'error',
    version: badVersion,
    lastAttempt: 'date ' + marker,
    message: 'unknown report in C:\\Users\\' + marker + '\\session.jsonl',
    sources: [
      { agent: 'claude', status: 'error', lastSuccess: recent, message: 'Collection failed; previous snapshot retained' },
      { agent: 'codex', status: 'error', lastSuccess: earlier, message: 'Source sessions decreased or disappeared; previous snapshot retained. ' + marker },
    ],
  });
  const claude = sourceDetail(raw, 'claude', now);
  assert.equal(claude.reasonCode, 'unknown');
  assert.match(claude.summary, /上次成功采集 \(UTC\): 2026-11-18T13:00:00.000Z/);
  const codex = sourceDetail(raw, 'codex', now);
  assert.equal(codex.reasonCode, 'decreased');
  assert.doesNotMatch(JSON.stringify([claude, codex]), /PRIVATE_FIXTURE|C:\\|session\.jsonl/);
  assert.equal(confirmSourceSummary(raw, 'codex', codex.summaryId, now), codex.summary);
  assert.throws(() => confirmSourceSummary(raw, 'claude', codex.summaryId, now), /changed/);
  assert.throws(() => confirmSourceSummary(raw, 'codex', marker, now), /changed/);
  assert.throws(() => confirmSourceSummary(raw, marker, codex.summaryId, now), /Unsupported/);
  const timedOut = sourceDetail({ ...raw, message: 'ccusage command timed out' }, 'hermes', now);
  assert.equal(timedOut.reasonCode, 'timeout');
  const versionError = sourceDetail({ ...raw, version: '20.0.50', message: 'Untested ccusage version; reinstall pinned dependencies or validate the new schema first' }, 'claude', now);
  assert.equal(versionError.reasonCode, 'version');
  assert.match(versionError.summary, /最近验证的 ccusage 版本: 20\.0\.50/);
  assert.equal(sourceDetail(health({
    sources: [{ agent: 'hermes', status: 'error', message: 'Hermes model components do not reconcile' }],
  }), 'hermes', now).reasonCode, 'reconcile');
});

test('source details API is date independent, read only and excludes raw source messages', async () => {
  const store = new Store(':memory:');
  const server = createApp(store);
  await listenLocally(server);
  try {
    store.sourceStatus('codex', 'error', 'PRIVATE_FIXTURE_NOT_FOR_CLIENT', recent);
    const url = 'http://127.0.0.1:' + server.address().port + '/api/source-details';
    const r = await fetch(url + '?since=wrong&agent=elsewhere');
    assert.equal(r.status, 200);
    const raw = await r.text();
    assert.doesNotMatch(raw, /PRIVATE_FIXTURE_NOT_FOR_CLIENT/);
    const rows = JSON.parse(raw);
    assert.deepEqual(rows.map(row => row.agent), ['codex']);
    assert.equal(rows[0].lastSuccess, recent);
    assert.equal(rows[0].reasonCode, 'unknown');
    store.sourceStatus('gemini', 'ok', 'synthetic', recent);
    store.sourceStatus('claude', 'ok', 'synthetic', recent);
    assert.deepEqual((await (await fetch(url)).json()).map(row => row.agent), ['claude', 'codex', 'gemini']);
    assert.equal((await fetch(url, { headers: { Origin: 'https://example.test' } })).status, 403);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  } finally { await new Promise(resolve => server.close(resolve)); store.close(); }
});
