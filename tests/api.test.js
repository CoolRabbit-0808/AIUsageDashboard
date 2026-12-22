import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../backend/app/db.js';
import { createApp, listenLocally, refusedPorts } from '../backend/app/main.js';
import { collect } from '../backend/app/collector.js';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

test('local API handles empty filters and enforces loopback Host, same-origin refresh and safe error paths', async () => {
  const store = new Store(':memory:');
  let refreshed = 0;
  const server = createApp(store, { refresh: () => { refreshed++; } });
  await listenLocally(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const endpoint of ['dashboard','summary','daily','agents','models','sessions','health']) {
      const response = await fetch(`${base}/api/${endpoint}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    assert.equal((await fetch(`${base}/api/dashboard?since=2026-02-30`)).status, 400);
    assert.equal((await fetch(`${base}/api/dashboard?since=2026-09-21&until=2026-09-20`)).status, 400);
    const rebindingStatus = await new Promise((resolve, reject) => {
      const req = request(`${base}/api/health`, { headers: { Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(rebindingStatus, 403);
    // fetch tidies an address before sending it. Another local program may not, and must not stop the server.
    for (const path of ['//', '/%']) assert.ok([400, 500].includes(await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    })), path);
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers: { Origin: 'https://evil.example', 'X-Dashboard-Request': '1' } })).status, 403);
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers: { 'X-Dashboard-Request': '1' } })).status, 202);
    assert.equal(refreshed, 1);
    assert.equal((await fetch(`${base}/data/usage.sqlite`)).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); store.close(); }
});

test('a collection that cannot be saved leaves the server running', async () => {
  const store = new Store(':memory:');
  const server = createApp(store, { refresh: async () => { throw new Error('disk full: C:/private'); } });
  const base = await listenLocally(server), logged = [], original = console.error;
  console.error = text => logged.push(text);
  try {
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers: { 'X-Dashboard-Request': '1' } })).status, 202);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged[0], /private/);
  } finally { console.error = original; await new Promise(resolve => server.close(resolve)); store.close(); }
});

test('self-check joins duplicate requests, retries timeouts and preserves mismatched history', async () => {
  const store = new Store(':memory:');
  const usage = { agent: 'claude', inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 5, totalCost: 0,
    modelBreakdowns: [{ modelName: 'synthetic', inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0, cost: 0 }] };
  let attempt = 0, sessionId = 'saved-session', failEveryQuery = false;
  let allowQuery;
  const paused = new Promise(resolve => { allowQuery = resolve; });
  const refresh = () => collect(store, {
    present: () => false, getVersion: async () => '20.0.50',
    query: async () => {
      attempt++;
      if (attempt === 1 || failEveryQuery) {
        await paused;
        throw new Error('ccusage command timed out');
      }
      return { json: { daily: [{ ...usage, period: '2026-11-18', agents: [usage] }],
        session: [{ ...usage, period: sessionId }], totals: usage } };
    },
  });
  const server = createApp(store, { refresh });
  await listenLocally(server);
  const url = `http://127.0.0.1:${server.address().port}/api/self-check`;
  const post = (headers = {}) => fetch(url, { method: 'POST', headers: { 'X-Dashboard-Request': '1', ...headers } });
  async function result() {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const report = await (await fetch(url)).json();
      if (report.status !== 'running') return report;
      await delay(10);
    }
    assert.fail('Self-check stayed in progress');
  }
  try {
    assert.deepEqual(await result(), { status: 'idle' });
    assert.equal((await fetch(url, { method: 'POST' })).status, 403);
    assert.equal((await post({ Origin: 'https://example.test' })).status, 403);
    assert.equal((await fetch(url, { method: 'PUT' })).status, 405);
    assert.equal(attempt, 0);
    assert.equal((await post()).status, 202);
    const running = await (await post()).json();
    assert.equal(running.status, 'running');
    assert.equal(running.phase, 'collecting');
    assert.equal(attempt, 1);
    allowQuery();
    const recovery = await result();
    assert.equal(recovery.status, 'complete');
    assert.equal(recovery.retried, true);
    assert.equal(recovery.id, running.id);
    assert.deepEqual(await (await post({ 'X-Check-Id': running.id })).json(), recovery);
    assert.equal((await post({ 'X-Check-Id': 'invalid' })).status, 400);
    assert.equal(recovery.sources[0].recovered, true);
    assert.equal(attempt, 2);

    sessionId = 'different-session';
    assert.equal((await post()).status, 202);
    const blocked = await result();
    assert.equal(blocked.retried, false);
    assert.equal(blocked.sources[0].status, 'error');
    assert.equal(blocked.sources[0].reasonCode, 'decreased');
    assert.equal(blocked.sources[0].lastSuccess, recovery.sources[0].lastSuccess);
    assert.deepEqual(store.dashboard({}).sessions.map(row => row.id), ['saved-session']);
    assert.doesNotMatch(JSON.stringify(blocked), /saved-session|different-session|Inspect source/);
    assert.equal(attempt, 3);

    failEveryQuery = true;
    assert.equal((await post()).status, 202);
    const timedOut = await result();
    assert.equal(timedOut.retried, true);
    assert.equal(timedOut.sources[0].reasonCode, 'timeout');
    assert.equal(timedOut.sources[0].recovered, false);
    assert.equal(timedOut.sources[0].lastSuccess, recovery.sources[0].lastSuccess);
    assert.equal(attempt, 5);
  } finally {
    allowQuery();
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
});

test('a database error stops self-check before it starts collection', async () => {
  const store = new Store(':memory:');
  store.close();
  let attempts = 0;
  const server = createApp(store, { refresh: () => { attempts++; } });
  await listenLocally(server);
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/self-check`;
    assert.equal((await fetch(url, { method: 'POST', headers: { 'X-Dashboard-Request': '1' } })).status, 202);
    assert.equal((await (await fetch(url)).json()).status, 'database-error');
    assert.equal(attempts, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('the local server passes over ports that browsers refuse', async () => {
  for (const port of refusedPorts) await assert.rejects(fetch(`http://127.0.0.1:${port}`), error => error.cause?.message === 'bad port', String(port));
  // Windows assigns ports one after another, and five of these are neighbours.
  const serve = assigned => {
    const closed = [];
    let port;
    return { closed, once() {}, listen(wanted, host, done) { assert.deepEqual([wanted, host], [0, '127.0.0.1']); port = assigned.shift() ?? 10080; done(); },
      address: () => ({ port }), close(done) { closed.push(port); done(); } };
  };
  const server = serve([6665, 6666, 6667, 6668, 6669, 6670]);
  assert.equal(await listenLocally(server), 'http://127.0.0.1:6670');
  assert.deepEqual(server.closed, [6665, 6666, 6667, 6668, 6669]);
  await assert.rejects(listenLocally(serve([])), /No usable local port/);
  const taken = { ...serve([]), once(_name, fail) { this.fail = fail; }, listen() { this.fail(Object.assign(new Error('taken'), { code: 'EADDRINUSE' })); } };
  await assert.rejects(listenLocally(taken), { code: 'EADDRINUSE' });
});
