import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NEWER_CCUSAGE_VERSION } from '../backend/app/agents.js';
import { execute, runJson, version, CCUSAGE_VERSION } from '../backend/app/ccusage_client.js';
import { capture, collect } from '../backend/app/collector.js';
import { Store } from '../backend/app/db.js';
import { checkSources, detailAgents, sourceDetail } from '../backend/app/source-details.js';
import { agentHome, dshFrame, dshHeader, dshLog, dshRoute, dshUsage, FIXTURE_DAYS } from './agent-fixtures.js';

// DeepSeek Harness is read by the second pinned ccusage release. These run both installed
// collectors on synthetic logs. Nothing reads this machine's own usage.
async function withHome(agents, run) {
  const box = agentHome(), store = new Store(':memory:'), calls = [];
  // `present` looks for the real folder of this computer, so every test says what it would find.
  const options = { present: () => false, getVersion: version, query: (args, range, extra) => {
    calls.push([...args, ...(extra?.newer ? ['newer'] : [])].join(' '));
    return runJson(args, range, { ...extra, env: { ...box.env, ...extra?.env } });
  } };
  try {
    box.write(agents);
    await run({ ...box, store, options, calls, collect: changes => collect(store, { ...options, ...changes }),
      detail: agent => sourceDetail({ ...store.health(), collecting: false }, agent),
      days: agent => store.dashboard({ agent }).daily.map(day => [day.date, day.totalTokens]) });
  } finally { store.close(); box.remove(); }
}
const save = (path, ...parts) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, Buffer.concat(parts)); };
const saved = FIXTURE_DAYS.map(date => [date, 160]);
const iso = '2026-11-14T02:00:00.000Z';

test('the second release reads DeepSeek Harness only and leaves no trace of its own', async () => {
  await withHome(['claude', 'codex', 'dsh'], async ({ home, store, collect, calls, days, detail }) => {
    const health = await collect();
    assert.equal(health.status, 'ok');
    assert.equal(health.version, CCUSAGE_VERSION);
    assert.deepEqual(detailAgents(health), ['claude', 'codex', 'dsh']);
    assert.deepEqual(days('dsh'), saved);
    assert.deepEqual([detail('dsh').status, detail('dsh').reason], ['ok', null]);
    assert.deepEqual(calls.filter(call => call.includes('newer')), ['dsh daily newer', 'dsh session newer']);
    assert.ok(calls.filter(call => !call.includes('newer')).every(call => !call.includes('dsh')));
    const { summary, models, sessions } = store.dashboard({ agent: 'dsh' });
    assert.deepEqual(models.map(row => [row.model, row.totalTokens]), [['deepseek-flash', 320]]);
    assert.deepEqual(sessions.map(row => row.id).sort(), ['dsh-a', 'dsh-b']);
    assert.ok(summary.totalCost > 0 && !summary.pricingUncertain);
    // Its usage statistics are stored here, with a random ID, as soon as they are allowed.
    assert.equal(existsSync(join(home, '.config/ccusage')), false);
  });
});

test('both releases run with usage statistics switched off', async () => {
  const script = ['-e', 'console.log([process.env.CCUSAGE_TELEMETRY_DISABLED, process.env.DO_NOT_TRACK])'];
  for (const newer of [false, true]) {
    const { stdout } = await execute(script, { binary: process.execPath, newer, env: { CCUSAGE_TELEMETRY_DISABLED: '0', DO_NOT_TRACK: '' } });
    assert.match(stdout, /'1', '1'/);
  }
});

test('requests are filed under their own Sydney day, forks count only what is new and unknown prices stay visible', async () => {
  await withHome([], async ({ home, store, collect, days }) => {
    const first = dshUsage(2, '2026-11-12T12:59:00.000Z'), past = dshUsage(3, '2026-11-12T13:01:00.000Z', { inputTokens: 200, totalTokens: 260 });
    save(dshLog(home, 'parent'), dshFrame(dshHeader('parent', iso)), dshFrame(dshRoute(iso), first), dshFrame(past));
    // An older generation of the same log stays beside the current one after an upgrade.
    save(dshLog(home, 'parent', 'session.v3.jsonl.zstd'), dshFrame(dshHeader('parent', iso), dshRoute(iso), first));
    save(dshLog(home, 'fork'), dshFrame(dshHeader('fork', iso, { isSeeded: true })), dshFrame(dshRoute(iso), first, past,
      { type: 'session/end-seed', seq: 4, time: Date.parse(iso), data: { inherited: true } }),
    dshFrame(dshRoute(iso, 'local-model', 'my-server'), dshUsage(5, iso, { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3 })));
    assert.equal((await collect()).status, 'ok');
    assert.deepEqual(days('dsh'), [['2026-11-12', 160], ['2026-11-13', 260], ['2026-11-14', 3]], 'Midnight in Sydney is 13:00 UTC');
    const { models, summary } = store.dashboard({ agent: 'dsh' });
    assert.deepEqual(summary.unpricedModels, ['local-model']);
    assert.equal(models.find(row => row.model === 'local-model').pricingUncertain, true);
    rmSync(dirname(dshLog(home, 'parent')), { recursive: true });
    await collect();
    assert.deepEqual(days('dsh'), [['2026-11-12', 160], ['2026-11-13', 260], ['2026-11-14', 3]], 'Deleting the original keeps its usage once');
  });
});

test('a log cut off by a crash stays readable and current, and the details say so', async () => {
  await withHome(['claude', 'dsh'], async ({ home, env, write, store, collect, detail, days }) => {
    await collect();
    const torn = dshFrame(dshUsage(9, iso)), path = dshLog(home, 'crashed');
    save(path, dshFrame(dshHeader('crashed', iso)), dshFrame(dshRoute(iso), dshUsage(2, iso)), torn.subarray(0, torn.length >> 1));
    const { damagedLogs, hasDiagnostics } = await runJson(['dsh', 'daily'], {}, { newer: true, env, timezone: 'Australia/Sydney' });
    assert.deepEqual([hasDiagnostics, damagedLogs], [true, 1]);
    for (let round = 0; round < 2; round++) {
      assert.equal((await collect()).status, 'ok');
      assert.deepEqual(days('dsh'), [...saved, ['2026-11-14', 160]]);
      assert.deepEqual([detail('dsh').status, detail('dsh').reasonCode], ['ok', 'unfinished']);
      assert.match(detail('dsh').reason, /涉及 1 份日志/);
    }
    assert.doesNotMatch(JSON.stringify([store.health(), detail('dsh')]), /crashed|ai-usage-synthetic/);
    assert.match(detail('dsh').summary, new RegExp('ccusage 版本: ' + NEWER_CCUSAGE_VERSION.replaceAll('.', '\\.')));
    // A whole session turning unreadable keeps what was saved from it.
    save(path, Buffer.from('not a log'));
    write(['dsh'], [{ iso: '2026-11-15T02:00:00.000Z', id: 'next' }]);
    assert.equal((await collect()).status, 'warning');
    const all = [...saved, ['2026-11-14', 160], ['2026-11-15', 160]];
    assert.deepEqual(days('dsh'), all);
    assert.deepEqual([detail('dsh').status, detail('dsh').reasonCode], ['partial', 'damaged']);
    assert.match(detail('dsh').reason, /涉及 1 天.*涉及 1 份日志/);
    assert.match(detail('dsh').summary, /原因: .*\[kept\] .*涉及 1 份日志。 \[damaged\]/);
    assert.equal(detail('claude').reason, null);
    // Accepting lower usage is for readable logs. Nothing could bring this session back.
    await collect({ acceptDecreases: true });
    assert.deepEqual(days('dsh'), all);
    rmSync(path);
    assert.equal((await collect()).status, 'ok');
    assert.deepEqual([detail('dsh').status, detail('dsh').reasonCode], ['ok', 'kept'], 'The note goes once the damaged log is gone');
    assert.doesNotMatch(detail('dsh').reason, /份日志/);
    await collect({ acceptDecreases: true });
    assert.deepEqual(days('dsh'), [...saved, ['2026-11-15', 160]]);
  });
});

test('logs in a format the collector cannot read never pass as a complete total', async () => {
  await withHome(['dsh'], async ({ home, collect, detail, days, store }) => {
    const unknown = count => { for (let i = 0; i < count; i++) save(dshLog(home, 'future-' + i, 'session.v5.jsonl.zstd'), dshFrame({ type: 'session-v5', id: 'future-' + i }, dshUsage(2, iso))); };
    unknown(7);
    assert.equal((await collect()).status, 'warning');
    assert.deepEqual(days('dsh'), saved);
    assert.deepEqual([detail('dsh').status, detail('dsh').reasonCode], ['partial', 'damaged']);
    assert.match(detail('dsh').reason, /新格式.*涉及 7 份日志，份数较多/);
    assert.equal(store.periodComparison().agents[0].status === 'ok', false);
  });
  await withHome([], async ({ home, collect, detail }) => {
    save(dshLog(home, 'future', 'session.v5.jsonl.zstd'), dshFrame({ type: 'session-v5', id: 'future' }, dshUsage(2, iso)));
    assert.deepEqual(detailAgents(await collect()), ['dsh'], 'An agent whose every log is unreadable is not left out in silence');
    assert.deepEqual([detail('dsh').status, detail('dsh').reasonCode], ['error', 'reported']);
  });
});

test('an unfinished log without any usage is not an error', async () => {
  await withHome(['claude'], async ({ home, write, collect, detail, days }) => {
    const header = dshFrame(dshHeader('crashed', iso)), torn = dshFrame(dshUsage(2, iso));
    save(dshLog(home, 'crashed'), header, torn.subarray(0, torn.length >> 1));
    let health = await collect();
    assert.deepEqual([health.status, detailAgents(health)], ['ok', ['claude']]);
    write(['dsh']);
    await collect();
    for (const id of ['dsh-a', 'dsh-b']) rmSync(dirname(dshLog(home, id)), { recursive: true });
    health = await collect();
    assert.deepEqual([health.status, detail('dsh').status], ['ok', 'absent']);
    assert.deepEqual(days('dsh'), saved);
    await collect({ acceptDecreases: true });
    assert.deepEqual([detail('dsh').status, days('dsh')], ['absent', saved], 'The unfinished log could have held this usage');
    rmSync(dirname(dshLog(home, 'crashed')), { recursive: true });
    await collect({ acceptDecreases: true });
    assert.deepEqual(days('dsh'), []);
  });
});

test('importing a source with damaged logs reports only gaps in its history', async () => {
  await withHome(['dsh'], async ({ home, store, options }) => {
    for (const tail of [dshFrame(dshUsage(9, iso)).subarray(0, 30), Buffer.from('not a frame')]) {
      save(dshLog(home, 'damaged'), dshFrame(dshHeader('damaged', iso)), dshFrame(dshRoute(iso), dshUsage(2, iso)), tail);
      const { sources: [source] } = await capture({ ...options, timezone: 'Australia/Sydney' });
      assert.equal(source.damaged.logs, 1);
      assert.equal(store.importSource(source, { recoverHistory: true }), undefined);
    }
  });
});

test('a write completed before the second look is not reported as damage', async () => {
  await withHome(['dsh'], async ({ home, options, collect, detail }) => {
    const path = dshLog(home, 'dsh-b'), whole = readFileSync(path), next = dshFrame(dshUsage(3, iso));
    save(path, whole, next.subarray(0, 30));
    const query = async (args, range, extra) => {
      if (args.includes('--debug')) save(path, whole, next);
      return options.query(args, range, extra);
    };
    assert.equal((await collect({ query })).status, 'ok');
    assert.equal(detail('dsh').reasonCode, 'unfinished');
    await collect();
    assert.equal(detail('dsh').reason, null);
  });
});

test('the real folder or setting decides whether a failure is worth reporting, unless the application is closing', async () => {
  const names = ['HOME', 'USERPROFILE', 'DSH_HOME'], before = names.map(name => process.env[name]);
  const set = values => names.forEach((name, i) => { if (values[i] === undefined) delete process.env[name]; else process.env[name] = values[i]; });
  await withHome(['claude'], async ({ home, options, collect }) => {
    const failing = error => ({ present: undefined, query: (args, range, extra) => extra?.newer ? Promise.reject(error) : options.query(args, range, extra) });
    const stopped = () => new Error('ccusage process failed (1)');
    try {
      set([home, home, undefined]);
      assert.deepEqual(detailAgents(await collect(failing(stopped()))), ['claude']);
      set([home, home, '  ']);
      assert.deepEqual(detailAgents(await collect(failing(stopped()))), ['claude']);
      set([home, home, join(home, 'elsewhere')]);
      assert.deepEqual(detailAgents(await collect(failing(stopped()))), ['claude', 'dsh']);
      await collect();
      set([home, home, undefined]);
      mkdirSync(join(home, '.dsh'));
      const closing = await execute(['-e', 'setTimeout(() => {}, 5000)'], { binary: process.execPath, signal: AbortSignal.abort() }).catch(error => error);
      assert.equal(closing.aborted, true);
      assert.deepEqual(detailAgents(await collect(failing(closing))), ['claude']);
      assert.deepEqual(detailAgents(await collect(failing(stopped()))), ['claude', 'dsh']);
    } finally { set(before); }
  });
});

test('a price taken from a similar model stays marked as an estimate', async () => {
  await withHome([], async ({ home, store, collect }) => {
    save(dshLog(home, 'routed'), dshFrame(dshHeader('routed', iso)), dshFrame(dshRoute(iso, 'glm-4.7-flash', 'openrouter'), dshUsage(2, iso)));
    await collect();
    const { summary, models, sessions } = store.dashboard({});
    assert.ok(summary.totalCost > 0);
    assert.deepEqual([summary, models[0], sessions[0]].map(row => [row.isFallback, row.pricingUncertain]), Array(3).fill([true, false]));
  });
});

test('only damaged content is passed over, never a file that could not be opened', async () => {
  const run = text => execute(['-e', 'console.error(process.argv[1])', text], { binary: process.execPath });
  const warn = async text => (await run(text)).damagedLogs;
  assert.equal(await warn('WARN  dsh: skipped 1 input (invalid data)'), 1);
  assert.equal(await warn('WARN  dsh: skipped 2 inputs and 3 records in 4 inputs (invalid data)\nWARN  dsh: skipped 1 record in 1 input (invalid timestamp)'), 4);
  const reason = 'dsh: invalid data: C:\\x\\session.v4.jsonl.zstd: zstd stream ends inside a frame; earlier records were kept';
  for (const [text, expected] of [[reason, true], [reason + '\ndsh: invalid data: C:\\y\\session.jsonl:4: last line is truncated at column 60', true],
    [reason + '\ndsh: invalid data: C:\\y\\session.v4.jsonl.zstd: zstd stream is corrupt; earlier records were kept', false],
    [reason + '\ndsh: invalid data: 3 more not listed', false], ['WARN  dsh: skipped 1 input (invalid data)', false]]) assert.equal((await run(text)).onlyUnfinished, expected, text);
  for (const text of ['WARN  dsh: skipped 1 input (unreadable)', 'WARN  dsh: skipped 1 input (read interrupted)', 'something new', '',
    'WARN  dsh: skipped 1 input (invalid data)\nWARN  dsh: skipped 1 input (unreadable)']) assert.equal(await warn(text), 0, text);
  await withHome(['claude', 'dsh'], async ({ options, collect, detail, days, write }) => {
    await collect();
    const { lastSuccess } = detail('dsh');
    write(['claude', 'dsh'], [{ iso, id: 'c' }]);
    const locked = (args, range, extra) => options.query(args, range, extra).then(result => extra?.newer ? { ...result, hasDiagnostics: true, damagedLogs: 0 } : result);
    assert.equal((await collect({ query: locked })).status, 'warning');
    assert.deepEqual([detail('dsh').status, detail('dsh').reasonCode, detail('dsh').lastSuccess], ['error', 'reported', lastSuccess]);
    assert.deepEqual(days('dsh'), saved);
    assert.deepEqual(days('claude'), [...saved, ['2026-11-14', 160]]);
    await collect();
    assert.deepEqual(days('dsh'), [...saved, ['2026-11-14', 160]]);
  });
});

test('a failing second release never holds back or blames the others', async () => {
  const failures = {
    version: { getVersion: async options => options?.newer ? '20.1.4' : version(options) },
    process: { newerQuery: async () => { throw Object.assign(new Error('ccusage process failed (1)'), { unreadable: true }); } },
    timeout: { newerQuery: async () => { throw Object.assign(new Error('ccusage command timed out'), { unreadable: false }); } },
    format: { newerQuery: async () => ({ json: { daily: {} } }) },
  };
  for (const agents of [['claude'], ['claude', 'dsh']]) await withHome(agents, async ({ options, store, calls, collect, detail, days, write }) => {
    if (agents.includes('dsh')) await collect();
    write(agents, [{ iso, id: 'c' }]);
    for (const [reasonCode, { newerQuery, ...changes }] of Object.entries(failures)) {
      calls.length = 0;
      const health = await collect({ ...changes, ...(newerQuery && { query: (args, range, extra) => extra?.newer ? newerQuery() : options.query(args, range, extra) }) });
      assert.equal(calls.filter(call => call.startsWith('daily')).length, 1, 'The other agents are not scanned again');
      assert.deepEqual(days('claude'), [...saved, ['2026-11-14', 160]]);
      assert.equal(detail('claude').status, 'ok');
      assert.deepEqual(detailAgents(health), agents, 'An agent that was never found is not invented');
      if (!agents.includes('dsh')) { assert.equal(health.status, 'ok'); continue; }
      assert.deepEqual([health.status, detail('dsh').status, detail('dsh').reasonCode], ['warning', 'error', reasonCode]);
      assert.deepEqual(days('dsh'), saved);
    }
    if (!agents.includes('dsh')) {
      // Installed here, but the program that reads it never ran. Staying silent would hide all of its usage.
      const health = await collect({ present: agent => agent.folder === '.dsh', query: (args, range, extra) => extra?.newer ? failures.process.newerQuery() : options.query(args, range, extra) });
      assert.deepEqual([health.status, detailAgents(health), detail('dsh').reasonCode], ['warning', ['claude', 'dsh'], 'process']);
      assert.deepEqual(detailAgents(await collect()), agents, 'Without any usage the source goes again');
    }
    assert.equal((await collect()).status, 'ok');
    assert.equal(store.dashboard({}).summary.totalTokens, 480 * agents.length);
  });
});

test('a session in use between the two reports is read again without scanning the others twice', async () => {
  await withHome(['claude', 'dsh'], async ({ home, options, calls, collect, detail, days }) => {
    let pending = 1;
    const query = async (args, range, extra) => {
      const result = await options.query(args, range, extra);
      if (extra?.newer && args[1] === 'daily' && pending-- > 0) {
        const path = dshLog(home, 'dsh-b');
        save(path, readFileSync(path), dshFrame(dshUsage(3, iso)));
      }
      return result;
    };
    assert.equal((await collect({ query })).status, 'ok');
    assert.deepEqual(days('dsh'), [...saved, ['2026-11-14', 160]]);
    assert.deepEqual(calls.filter(call => call.startsWith('daily')).length, 1);
    const { errors } = await capture({ ...options, timezone: 'Australia/Sydney', query: async (args, range, extra) => {
      const result = await options.query(args, range, extra);
      return extra?.newer && args[1] === 'session' ? { ...result, json: { ...result.json, sessions: result.json.sessions.slice(1) } } : result;
    } });
    const mismatch = { agent: 'dsh', newer: true, found: true, message: 'Lifetime session/day total: inputTokens does not reconcile' };
    assert.deepEqual(errors, [mismatch]);
    assert.equal(detail('dsh').status, 'ok');
  });
});

test('the first import says so when reports that hold usage cannot be used', async () => {
  await withHome(['claude', 'dsh'], async ({ options, collect, detail }) => {
    const health = await collect({ query: async (args, range, extra) => {
      const result = await options.query(args, range, extra);
      return extra?.newer && args[1] === 'session' ? { ...result, json: { ...result.json, sessions: result.json.sessions.slice(1) } } : result;
    } });
    assert.deepEqual([health.status, detailAgents(health), detail('dsh').reasonCode], ['warning', ['claude', 'dsh'], 'reconcile']);
  });
});

test('trouble in the combined report does not stop DeepSeek Harness', async () => {
  // Rows that contradict each other leave out one agent, also when they spoil the combined total.
  await withHome(['claude', 'pi', 'dsh'], async ({ options, collect, detail, days }) => {
    const health = await collect({ query: async (args, range, extra) => {
      const result = await options.query(args, range, extra);
      if (extra?.newer || args[0] !== 'daily') return result;
      for (const day of result.json.daily) day.agents.find(row => row.agent === 'pi').totalTokens = 1;
      result.json.totals.totalTokens = 1;
      return result;
    } });
    assert.equal(health.status, 'warning');
    assert.deepEqual(['claude', 'pi', 'dsh'].map(agent => detail(agent).status), ['ok', 'error', 'ok']);
    assert.deepEqual(days('dsh'), saved);
  });
  // The only other agent here has an unreadable database, so the first release returns nothing at all.
  await withHome(['dsh'], async ({ home, collect, detail, days }) => {
    save(join(home, '.gemini/antigravity/conversations/broken.db'), Buffer.alloc(4096, 7));
    assert.equal((await collect()).status, 'warning');
    assert.deepEqual(['antigravity', 'dsh'].map(agent => detail(agent).status), ['error', 'ok']);
    assert.deepEqual(days('dsh'), saved);
  });
});

test('hidden warnings cannot turn a partial report into a complete one', async () => {
  const before = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = '0';
  try {
    await withHome(['dsh'], async ({ home, collect, detail }) => {
      save(dshLog(home, 'damaged'), Buffer.from('not a log'));
      await collect();
      assert.equal(detail('dsh').reasonCode, 'damaged');
    });
  } finally { if (before === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = before; }
});

test('removing DeepSeek Harness keeps its saved usage', async () => {
  await withHome(['claude', 'dsh'], async ({ home, store, collect, detail, days }) => {
    await collect();
    rmSync(join(home, '.dsh'), { recursive: true });
    assert.equal((await collect()).status, 'ok');
    assert.deepEqual([detail('dsh').status, detail('dsh').reasonCode], ['absent', 'no-records']);
    assert.deepEqual(days('dsh'), saved);
    const report = await checkSources(store, collect);
    assert.deepEqual(report.sources.map(source => [source.agent, source.status]), [['claude', 'ok'], ['dsh', 'absent']]);
  });
});
