import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AGENTS, agentName, COLLECTOR, sortAgents } from '../backend/app/agents.js';
import { execute, runJson, version, windowsLocations } from '../backend/app/ccusage_client.js';
import { capture, collect } from '../backend/app/collector.js';
import { Store } from '../backend/app/db.js';
import { createApp, listenLocally } from '../backend/app/main.js';
import { normalizeUnified } from '../backend/app/normalize.js';
import { checkSources, detailAgents, sourceDetail } from '../backend/app/source-details.js';
import { followCheck } from '../frontend/src/check-client.ts';
import { agentHome, expectedDay, FIXTURE_DAYS, writers } from './agent-fixtures.js';

// These run the installed native collector on synthetic logs. Nothing reads this machine's own usage.
const everyAgent = AGENTS.map(agent => agent.id);
async function withHome(agents, run) {
  const box = agentHome(), store = new Store(':memory:');
  let queries = 0;
  const options = { present: () => false, getVersion: version, query: (args, range, extra) => {
    queries++;
    return runJson(args, range, { ...extra, env: { ...box.env, ...extra?.env } });
  } };
  try {
    box.write(agents);
    await run({ ...box, store, options, collect: () => collect(store, options), queries: () => queries,
      status: agent => sourceDetail({ ...store.health(), collecting: false }, agent),
      days: agent => store.dashboard({ agent }).daily.map(day => [day.date, day.totalTokens]) });
  } finally { store.close(); box.remove(); }
}
const put = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
const unreadable = Buffer.alloc(4096, 7);
const later = { iso: '2026-11-14T02:00:00.000Z', id: 'c' };

test('the agent list matches exactly what the pinned ccusage releases support', async () => {
  const supported = async options => [...(await execute(['--help'], options)).stdout.matchAll(/^ {2}([a-z]+) +Show .+ (?:usage|token usage) commands$/gm)].map(match => match[1]);
  const combined = await supported(), newer = await supported({ newer: true });
  assert.deepEqual(AGENTS.filter(agent => !agent.newer).map(agent => agent.id).sort(), combined.sort());
  assert.deepEqual(AGENTS.filter(agent => agent.newer).map(agent => agent.id), ['dsh']);
  assert.ok(newer.includes('dsh') && combined.every(agent => newer.includes(agent)));
  assert.deepEqual([...everyAgent].sort(), Object.keys(writers).sort());
  assert.equal(new Set(AGENTS.map(agent => agent.env)).size, AGENTS.length);
  assert.equal(new Set(AGENTS.slice(3).map(agent => agent.mark)).size, AGENTS.length - 3);
  assert.deepEqual(sortAgents(['unknown', 'pi', 'codex', 'pi', 'claude']), ['claude', 'codex', 'pi', 'unknown']);
  assert.equal(agentName('unknown'), 'unknown');
});

test('usage of every supported agent is detected, reconciled and stored without configuration', async () => {
  await withHome(everyAgent, async ({ store, collect, queries }) => {
    const health = await collect();
    assert.equal(health.status, 'ok', JSON.stringify(health.sources.filter(source => source.status !== 'ok')));
    assert.deepEqual(detailAgents(health), everyAgent);
    for (const agent of everyAgent) {
      const data = store.dashboard({ agent });
      assert.deepEqual(data.daily.map(day => day.date), FIXTURE_DAYS, agent);
      assert.equal(data.sessions.length, 2, agent);
      const expected = expectedDay(agent);
      for (const day of data.daily) for (const [field, value] of Object.entries(expected)) {
        // ccusage 20.0.50 counts cached Qwen input twice. The interface says so next to the number.
        const defect = agent === 'qwen' && ['inputTokens', 'totalTokens'].includes(field) ? expected.cacheReadTokens : 0;
        assert.equal(day[field], value + defect, `${agent} ${field}`);
      }
    }
    assert.deepEqual(AGENTS.filter(agent => agent.overcounted).map(agent => agent.id), ['qwen']);
    const before = store.dashboard({}).summary.totalTokens, scans = queries();
    await collect();
    assert.equal(store.dashboard({}).summary.totalTokens, before);
    assert.equal(queries(), scans * 2, 'A healthy refresh must not start separate scans');
  });
});

test('an agent installed later appears on the next refresh', async () => {
  await withHome(['claude'], async ({ store, collect, write }) => {
    assert.deepEqual(detailAgents(await collect()), ['claude']);
    write(['gemini']);
    assert.deepEqual(detailAgents(await collect()), ['claude', 'gemini']);
    assert.deepEqual(store.dashboard({}).options.agents, ['claude', 'gemini']);
  });
});

test('unreadable files of one agent leave every other agent current', async () => {
  await withHome(['claude', 'codex', 'hermes', 'opencode'], async ({ home, store, collect, write, status, days }) => {
    const broken = join(home, '.gemini/antigravity/conversations/broken.db');
    put(broken, unreadable);
    const health = await collect();
    assert.equal(health.status, 'warning');
    assert.deepEqual(detailAgents(health), ['claude', 'codex', 'hermes', 'antigravity', 'opencode']);
    for (const agent of ['claude', 'codex', 'hermes', 'opencode']) {
      assert.equal(status(agent).status, 'ok', agent);
      assert.deepEqual(days(agent), FIXTURE_DAYS.map(date => [date, expectedDay(agent).totalTokens]), agent);
    }
    assert.equal(status('antigravity').reasonCode, 'reported');
    assert.equal(status('antigravity').lastSuccess, null);
    assert.doesNotMatch(JSON.stringify([store.sources(), status('antigravity')]), /broken\.db|ai-usage-synthetic/);

    write(['claude'], [later]);
    await collect();
    assert.deepEqual(days('claude').at(-1), ['2026-11-14', 160]);
    rmSync(broken);
    const repaired = await collect();
    assert.equal(repaired.status, 'ok');
    assert.deepEqual(detailAgents(repaired), ['claude', 'codex', 'hermes', 'opencode']);
  });
});

test('a source that stops the combined report is isolated and named', async () => {
  await withHome(['claude', 'codex', 'goose'], async ({ env, store, options, collect, status, days }) => {
    assert.equal((await collect()).status, 'ok');
    const saved = days('claude');
    env.CLAUDE_CONFIG_DIR = join(env.HOME, 'missing');
    const health = await collect();
    assert.equal(health.status, 'warning');
    assert.equal(status('claude').reasonCode, 'unreadable');
    assert.deepEqual(detailAgents(health), ['claude', 'codex', 'goose'], 'OpenCode is scanned with Claude but is not installed here');
    assert.deepEqual(days('claude'), saved);
    assert.equal(status('codex').status, 'ok');
    assert.equal(status('goose').status, 'ok');
    // Accepting lower usage is for readable reports. It must not clear an unreadable source.
    await collect_(store, { ...options, acceptDecreases: true });
    assert.deepEqual(days('claude'), saved);
  });
});
const collect_ = collect;

test('a failure of ccusage itself is not blamed on single agents', async () => {
  await withHome(['claude'], async ({ store, options, collect }) => {
    await collect();
    for (const [message, unreadable, scans] of [['ccusage command timed out', false, 1], ['ccusage process failed (1)', true, AGENTS.filter(agent => !agent.newer).length + 1]]) {
      let calls = 0;
      const failing = { ...options, query: async () => { calls++; throw Object.assign(new Error(message), { unreadable }); } };
      await assert.rejects(() => capture({ ...failing, timezone: 'Australia/Sydney' }), new RegExp(message.slice(0, 15)));
      assert.equal(calls, scans);
      const health = await collect_(store, failing);
      assert.equal(health.status, 'error');
      assert.deepEqual(health.sources.map(source => [source.agent, source.status]), [['claude', 'error']]);
    }
  });
});

test('separate scans clean up and never expose or depend on the temporary folder', async () => {
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  await withHome(['claude', 'codex'], async ({ home, env, store, options, status }) => {
    const temp = join(home, 'private-temp');
    const use = path => { for (const name of Object.keys(saved)) process.env[name] = path; };
    env.CODEX_HOME = undefined;
    const stopping = { ...options, query: (args, range, extra) => extra?.env || args[0] !== 'daily' ? options.query(args, range, extra)
      : Promise.reject(Object.assign(new Error('ccusage process failed (1)'), { unreadable: true })) };
    try {
      mkdirSync(temp);
      use(temp);
      assert.equal((await collect_(store, stopping)).status, 'ok');
      assert.deepEqual(readdirSync(temp), []);
      use(join(home, 'missing', 'temp'));
      const health = await collect_(store, stopping);
      assert.equal(health.status, 'error');
      assert.equal(health.message, 'ccusage process failed (1)');
      assert.doesNotMatch(JSON.stringify(health), /private-temp|ai-usage-/);
      use(temp);
      const abort = new AbortController();
      const closing = { ...stopping, query: (args, range, extra) => { if (extra?.env) abort.abort(); return stopping.query(args, range, { ...extra, signal: abort.signal }); } };
      const before = store.dashboard({}).summary.totalTokens;
      const stopped = await collect_(store, closing);
      assert.notEqual(stopped.status, 'ok');
      assert.deepEqual(stopped.sources.map(source => source.agent), ['claude', 'codex'], 'Closing the app must not invent sources');
      assert.equal(store.dashboard({}).summary.totalTokens, before);
      assert.deepEqual(readdirSync(temp), []);
      assert.equal((await collect_(store, stopping)).status, 'ok');
      assert.equal(status('codex').status, 'ok');
    } finally { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
});

test('one agent with unusable rows does not withhold the others', () => {
  const usage = agent => ({ agent, inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 5, totalCost: 0,
    modelBreakdowns: [{ modelName: 'synthetic', inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0, cost: 0 }] });
  const good = usage('claude'), bad = { ...usage('pi'), totalTokens: 4 };
  const report = { daily: [{ ...good, period: '2026-11-18', agents: [good, bad], totalTokens: 9 }],
    session: [{ ...good, period: 'a' }, { ...usage('pi'), period: 'b' }], totals: { ...good, totalTokens: 9 } };
  assert.throws(() => normalizeUnified(report), /below component sum/);
  const errors = [];
  const sources = normalizeUnified(report, errors);
  assert.deepEqual(errors, [{ agent: 'pi', message: 'Raw tokens below component sum' }]);
  assert.equal(sources.find(source => source.agent === 'claude').daily[0].totalTokens, 5);
  const duplicate = { daily: [{ ...good, period: '2026-11-18', agents: [good] }], session: [{ ...good, period: 'a' }, { ...good, period: 'a' }], totals: good };
  const found = [];
  normalizeUnified(duplicate, found);
  assert.deepEqual(found, [{ agent: 'claude', message: 'Duplicate session' }]);
});

test('the self-check button retains a missing Codex rollout, separates growth and releases it on archive return', async t => {
  await withHome([], async ({ home, store, collect, status, days, options }) => {
    const root = join(home, '.codex');
    const entry = (stamp, input, output, cached, reasoning, archived = false) => {
      const hex = Date.parse(stamp).toString(16).padStart(12, '0');
      const day = stamp.slice(0, 10);
      const filename = 'rollout-' + stamp.slice(0, 19).replaceAll(':', '-') + '-' + hex.slice(0, 8) + '-' + hex.slice(8) + '-7000-a000-000000000000.jsonl';
      const file = join(root, archived ? 'archived_sessions' : 'sessions/' + day.replaceAll('-', '/'), filename);
      put(file, JSON.stringify({ timestamp: stamp, type: 'event_msg', payload: { type: 'token_count', info: {
        model: 'gpt-5.6-sol', last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output,
          reasoning_output_tokens: reasoning, total_tokens: input + output } } } }) + '\n');
      return file;
    };
    const gap = '2026-11-15T10:01:00+11:00';
    const file = entry(gap, 130, 20, 30, 5);
    entry('2026-11-15T10:02:00+11:00', 120, 15, 40, 4);
    assert.equal((await collect()).status, 'ok');
    assert.deepEqual(days('codex'), [['2026-11-15', 285]]);
    rmSync(file);
    entry('2026-11-15T10:03:00+11:00', 230, 10, 60, 2);
    entry('2026-11-16T10:01:00+11:00', 30, 10, 10, 1);
    await collect_(store, { ...options, range: { since: '2026-11-16' } });
    assert.equal(status('codex').status, 'error');
    const server = createApp(store, { refresh: collect });
    await listenLocally(server);
    t.after(() => new Promise(resolve => server.close(resolve)));
    const press = async id => {
      const updates = [];
      await followCheck(id, AbortSignal.timeout(30000), report => updates.push(report), false,
        (url, init) => fetch('http://127.0.0.1:' + server.address().port + url, init),
        () => new Promise(resolve => setTimeout(resolve, 25)));
      const result = updates.at(-1);
      assert.equal(result.status, 'complete');
      assert.doesNotMatch(JSON.stringify(result), /rollout-|ai-usage-synthetic|gpt-5\.6-sol/);
      return result;
    };
    const check = await press(crypto.randomUUID());
    assert.deepEqual(check.sources.map(s => [s.status, s.recovered]), [['partial', true]]);
    assert.deepEqual(check.sources[0].history, { outcome: 'retained', retainedTokens: 150, addedTokens: 280 });
    assert.equal(check.retried, false);
    assert.deepEqual(await press(check.id), check, 'Retrying a lost response returns the original repair report');
    assert.match(status('codex').reason, /1 条.*2026-11-15/);
    assert.doesNotMatch(status('codex').summary, /rollout-|2026-11-15|ai-usage-synthetic/);
    const expected = [['2026-11-15', 525], ['2026-11-16', 40]];
    assert.deepEqual(days('codex'), expected);
    const day = store.saved('daily_models', 'codex').find(row => row.date === '2026-11-15');
    assert.deepEqual([day.inputTokens, day.outputTokens, day.cacheReadTokens, day.reasoningOutputTokens], [350, 45, 130, 11]);
    const repeated = await press(crypto.randomUUID());
    assert.deepEqual(repeated.sources[0].history, { outcome: 'retained', retainedTokens: 150, addedTokens: 0 });
    assert.equal(repeated.sources[0].recovered, false);
    assert.deepEqual(days('codex'), expected);
    entry(gap, 130, 20, 30, 5, true);
    const restored = await press(crypto.randomUUID());
    assert.equal(restored.sources[0].status, 'ok');
    assert.deepEqual(restored.sources[0].history, { outcome: 'restored', addedTokens: 0 });
    assert.deepEqual(days('codex'), expected);
    assert.equal(store.saved('sessions', 'codex').length, 4);
    assert.deepEqual(store.saved('daily_models', 'codex').find(row => row.date === day.date), day);
  });
});

test('an agent that clears old logs keeps its saved history and continues to update', async () => {
  await withHome(['gemini', 'claude'], async ({ home, store, collect, write, status, days }) => {
    await collect();
    const log = id => join(home, '.gemini/tmp/project/chats/session-' + id + '.jsonl');
    rmSync(log('a'));
    write(['gemini'], [later]);
    assert.equal((await collect()).status, 'ok');
    const kept = [...FIXTURE_DAYS, '2026-11-14'].map(date => [date, 155]);
    assert.deepEqual(days('gemini'), kept);
    assert.equal(store.dashboard({ agent: 'gemini' }).sessions.length, 3);
    await collect();
    assert.deepEqual(days('gemini'), kept, 'Repeated refreshes must not add the kept usage again');
    assert.equal(status('gemini').status, 'ok', 'A cleanup that adds up needs no review');

    const { lastSuccess } = status('gemini');
    for (const id of ['b', 'c']) rmSync(log(id));
    const health = await collect();
    assert.equal(health.status, 'ok');
    assert.deepEqual(days('gemini'), kept, 'Clearing every log keeps the saved days');
    // ccusage also returns nothing, without a warning, when it cannot open a database.
    assert.deepEqual([status('gemini').status, status('gemini').reasonCode, status('gemini').lastSuccess], ['absent', 'no-records', lastSuccess]);
    const checked = await checkSources(store, collect);
    assert.deepEqual(checked.sources.map(source => [source.status, source.recovered]), [['ok', false], ['absent', false]]);
    write(['gemini'], [{ iso: '2026-11-15T02:00:00.000Z', id: 'd' }]);
    await collect();
    assert.deepEqual(days('gemini'), [...kept, ['2026-11-15', 155]]);
    assert.equal(status('gemini').status, 'ok');
  });
});

test('deleting a session never blocks later usage, reduces a saved day or counts it twice', async t => {
  // Only a day that was still growing at the last collection can hide a deletion, so set the clock.
  const clock = day => t.mock.timers.setTime(Date.parse(day + 'T06:00:00.000Z'));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-12T06:00:00.000Z') });
  await withHome(['kimi'], async ({ home, store, options, collect, status, days }) => {
    const folder = id => join(home, '.kimi/sessions/group', id);
    const use = (id, day, input) => put(join(folder(id), 'wire.jsonl'), JSON.stringify({ timestamp: Date.parse(day + 'T05:00:00.000Z') / 1000,
      message: { type: 'StatusUpdate', payload: { message_id: id, token_usage: { input_other: input, output: 20, input_cache_read: 30, input_cache_creation: 10 } } } }));
    use('other', '2026-11-12', 40);
    await collect();
    assert.deepEqual(days('kimi'), [['2026-11-10', 160], ['2026-11-12', 260]]);
    rmSync(folder('kimi-b'), { recursive: true });
    use('other', '2026-11-12', 80);
    await collect();
    assert.deepEqual(days('kimi'), [['2026-11-10', 160], ['2026-11-12', 300]], 'The deleted 160 stay beside the 140 now reported');
    clock('2026-11-13');
    use('other', '2026-11-12', 500);
    use('next-day', '2026-11-13', 60);
    await collect();
    assert.deepEqual(days('kimi'), [['2026-11-10', 160], ['2026-11-12', 720], ['2026-11-13', 120]]);
    assert.equal(store.dashboard({}).sessions.length, 4, 'The deleted session stays listed');
    assert.deepEqual([status('kimi').status, status('kimi').reasonCode], ['ok', 'kept']);
    assert.match(status('kimi').reason, /涉及 1 天/);
    assert.doesNotMatch(status('kimi').summary, /kimi-b|next-day|ai-usage/);
    // A file that cannot be read for a while is not a second session once it is back.
    const log = join(folder('next-day'), 'wire.jsonl'), content = readFileSync(log);
    rmSync(log);
    await collect();
    assert.deepEqual(days('kimi').at(-1), ['2026-11-13', 120]);
    put(log, content);
    await collect();
    assert.deepEqual(days('kimi'), [['2026-11-10', 160], ['2026-11-12', 720], ['2026-11-13', 120]]);
    assert.equal(store.dashboard({}).sessions.length, 4);
    await collect_(store, { ...options, acceptDecreases: true });
    assert.deepEqual(days('kimi'), [['2026-11-10', 160], ['2026-11-12', 560], ['2026-11-13', 120]], 'Accepting lower usage drops what the tool no longer reports');
    assert.equal(status('kimi').reasonCode, null);
  });
});

test('reverting a conversation keeps what it had used and accepts what follows', async () => {
  await withHome(['opencode'], async ({ home, store, collect, status, days }) => {
    await collect();
    const file = join(home, '.local/share/opencode/opencode.db');
    const run = (sql, ...values) => { const db = new DatabaseSync(file); try { db.prepare(sql).run(...values); } finally { db.close(); } };
    const turn = (id, day, input) => run('INSERT INTO message VALUES (?,?,?,?)', id, 'session-a', Date.parse(day + 'T03:00:00.000Z'), JSON.stringify({ id, role: 'assistant',
      providerID: 'anthropic', modelID: 'claude-sonnet-4-20250514', time: { created: Date.parse(day + 'T03:00:00.000Z') }, tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 }));
    turn('extra', '2026-11-12', 400);
    await collect();
    assert.deepEqual(days('opencode'), [['2026-11-10', 165], ['2026-11-12', 565]]);
    run('DELETE FROM message WHERE id=?', 'extra');
    await collect();
    assert.deepEqual(days('opencode'), [['2026-11-10', 165], ['2026-11-12', 565]]);
    assert.deepEqual([status('opencode').status, status('opencode').reasonCode], ['ok', 'kept']);
    turn('after', '2026-11-12', 500);
    turn('next', '2026-11-13', 50);
    await collect();
    assert.deepEqual(days('opencode'), [['2026-11-10', 165], ['2026-11-12', 1065], ['2026-11-13', 50]], 'The undone 400 stay beside the 500 that followed');
    const [session] = store.dashboard({}).sessions;
    assert.deepEqual([session.id, session.totalTokens], ['session-a', 1115]);
  });
});

test('an OpenCode turn that ran in Claude Code past midnight does not stop OpenCode', async () => {
  await withHome(['opencode'], async ({ home, collect, status, days }) => {
    // 23:59:30 and 00:00:30 in Sydney. Claude counts the turn on the second day.
    const started = Date.parse('2026-11-12T12:59:30.000Z'), logged = '2026-11-12T13:00:30.000Z';
    put(join(home, '.claude/projects/project/native.jsonl'), JSON.stringify({ type: 'assistant', timestamp: logged, sessionId: 'native', version: '2.0.0', requestId: 'one',
      message: { id: 'one', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 70, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }) + '\n');
    const db = new DatabaseSync(join(home, '.local/share/opencode/opencode.db'));
    db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER NOT NULL DEFAULT 0, time_created INTEGER, data TEXT)');
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run('turn', 'session-turn', 'assistant', 1, started, JSON.stringify({ time: { created: started },
      model: { id: 'claude-sonnet-4-20250514', providerID: 'claude-agent' }, content: [{ type: 'text', native: { sessionID: 'native', messageID: 'one' } }],
      tokens: { input: 70, output: 7, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 }));
    db.close();
    await collect();
    assert.deepEqual([status('claude').status, status('opencode').status], ['ok', 'ok']);
    assert.deepEqual(days('claude'), [['2026-11-13', 77]]);
    assert.deepEqual(days('opencode'), [['2026-11-10', 165], ['2026-11-12', 242]]);
  });
});

test('a session reported under a later day is moved, not counted on both', async () => {
  await withHome([], async ({ home, store, collect, status, days }) => {
    // Copilot reports an open session as credits only. Its shutdown then names the tokens, on the next day.
    const events = join(home, '.copilot/session-state/open/events.jsonl');
    const checkpoint = { type: 'session.usage_checkpoint', id: 'one', timestamp: '2026-11-10T02:00:00.000Z', data: { totalNanoAiu: 5000000000 } };
    put(events, JSON.stringify(checkpoint));
    await collect();
    assert.deepEqual(days('copilot'), [['2026-11-10', 0]]);
    put(events, [checkpoint, { type: 'session.shutdown', id: 'two', timestamp: '2026-11-11T02:00:00.000Z', data: { totalNanoAiu: 5000000000,
      modelMetrics: { 'gpt-5.4': { usage: { inputTokens: 40, outputTokens: 10 }, requests: { count: 2 }, totalNanoAiu: 5000000000 } } } }].map(row => JSON.stringify(row)).join('\n'));
    await collect();
    assert.deepEqual(days('copilot'), [['2026-11-11', 50]]);
    assert.equal(status('copilot').status, 'ok');

    // Droid without a recorded time uses the file's own time.
    const droid = (id, day, inputTokens) => {
      const file = join(home, '.factory/sessions/project', id + '.settings.json'), at = new Date(day + 'T02:00:00.000Z');
      put(file, JSON.stringify({ model: 'claude-sonnet-4-20250514', tokenUsage: { inputTokens } }));
      utimesSync(file, at, at);
      return file;
    };
    const deleted = droid('deleted', '2026-11-10', 100);
    droid('running', '2026-11-10', 50);
    await collect();
    assert.deepEqual(days('droid'), [['2026-11-10', 150]]);
    droid('running', '2026-11-11', 80);
    await collect();
    assert.deepEqual(days('droid'), [['2026-11-10', 100], ['2026-11-11', 80]]);
    rmSync(deleted);
    droid('running', '2026-11-12', 90);
    await collect();
    assert.deepEqual(days('droid'), [['2026-11-10', 100], ['2026-11-12', 90]], 'Only the deleted session may be kept');
    assert.equal(store.dashboard({ agent: 'droid' }).summary.totalTokens, 190);
  });
});

test('a moved log that returns under another ID is not counted twice', async () => {
  await withHome(['codebuff'], async ({ home, store, collect, status, days }) => {
    await collect();
    const saved = days('codebuff');
    rmSync(join(home, '.config/manicode/projects/project'), { recursive: true });
    const moved = agentHomeWriter(home, 'renamed');
    for (const entry of [{ iso: '2026-11-10T02:00:00.000Z', id: 'a' }, { iso: '2026-11-12T02:00:00.000Z', id: 'b' }]) moved(entry);
    await collect();
    assert.equal(status('codebuff').status, 'ok');
    assert.deepEqual(days('codebuff'), saved);
    assert.deepEqual(store.dashboard({}).sessions.map(session => session.id.split('/')[1]), ['renamed', 'renamed']);
  });
});
const agentHomeWriter = (home, project) => entry => put(join(home, '.config/manicode/projects', project, 'chats', entry.iso.replaceAll(':', '-'), 'chat-messages.json'),
  JSON.stringify([{ id: 'message-' + entry.id, role: 'assistant', timestamp: entry.iso, metadata: { model: 'claude-sonnet-4-20250514',
    usage: { inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 10, cacheReadInputTokens: 30 } } }]));

test('Copilot credits without token counts are stored as cost', async () => {
  await withHome([], async ({ home, store, collect }) => {
    put(join(home, '.copilot/session-state/credits/events.jsonl'), [
      { type: 'session.shutdown', id: 'one', timestamp: '2026-11-10T02:00:00.000Z', data: { totalNanoAiu: 9000000000,
        modelMetrics: { 'gpt-5.4': { usage: { inputTokens: 40, outputTokens: 10 }, requests: { count: 2 }, totalNanoAiu: 3000000000 } } } },
      { type: 'session.usage_checkpoint', id: 'two', timestamp: '2026-11-12T01:00:00.000Z', data: { totalNanoAiu: 11000000000 } },
    ].map(row => JSON.stringify(row)).join('\n'));
    assert.equal((await collect()).status, 'ok');
    const [first, second] = store.dashboard({ agent: 'copilot' }).daily;
    assert.equal(first.totalTokens, 50);
    assert.equal(second.totalTokens, 0);
    assert.ok(Math.abs(second.totalCost - 0.02) < 1e-9, 'Two credits are two cents');
  });
});

test('self-check reports each detected agent and explains an empty computer', async () => {
  await withHome([], async ({ store, collect, write }) => {
    const empty = await checkSources(store, collect);
    assert.equal(empty.status, 'complete');
    assert.deepEqual(empty.sources.map(source => [source.agent, source.status, source.reasonCode]), [[COLLECTOR, 'missing', 'missing']]);
    assert.equal(store.health().status, 'empty');
    write(['grok', 'claude']);
    const found = await checkSources(store, collect);
    assert.deepEqual(found.sources.map(source => [source.agent, source.status, source.recovered]), [['claude', 'ok', false], ['grok', 'ok', false]]);
  });
});

test('Windows folders outside ccusage’s search are added only when nothing else is set', () => {
  const home = mkdtempSync(join(tmpdir(), 'ai-usage-synthetic-'));
  try {
    const env = { USERPROFILE: home, APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local') };
    assert.deepEqual(windowsLocations(env, 'win32'), {});
    put(join(home, 'Local/hermes/state.db'), '');
    put(join(home, 'Roaming/Block/goose/data/sessions/sessions.db'), '');
    const found = { HERMES_HOME: join(home, 'Local', 'hermes'), GOOSE_PATH_ROOT: join(home, 'Roaming', 'Block', 'goose') };
    assert.deepEqual(windowsLocations(env, 'win32'), found);
    assert.deepEqual(windowsLocations(env, 'linux'), {});
    assert.deepEqual(windowsLocations({ ...env, HERMES_HOME: 'D:\\mine', GOOSE_PATH_ROOT: 'D:\\goose' }, 'win32'), {});
    put(join(home, '.hermes/state.db'), '');
    put(join(home, '.local/share/goose/sessions/sessions.db'), '');
    assert.deepEqual(windowsLocations(env, 'win32'), {});
  } finally { rmSync(home, { recursive: true, force: true }); }
});
