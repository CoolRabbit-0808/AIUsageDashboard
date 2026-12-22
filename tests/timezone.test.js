import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS } from '../backend/app/agents.js';
import { CCUSAGE_VERSION, restoreTimezone, runJson, version } from '../backend/app/ccusage_client.js';
import { collect } from '../backend/app/collector.js';
import { Store } from '../backend/app/db.js';
import { createApp, listenLocally } from '../backend/app/main.js';
import { dateIn, localTimezone, metrics, sameClock } from '../backend/app/metrics.js';
import { sourceDetail } from '../backend/app/source-details.js';
import { calendarOf } from '../frontend/src/floating-data.ts';
import { agentHome } from './agent-fixtures.js';

// Node reads TZ again whenever it is set, so this moves the computer to another time zone.
async function inZone(timezone, work) {
  const before = process.env.TZ;
  process.env.TZ = timezone;
  try { return await work(); } finally { process.env.TZ = before; }
}
const SYDNEY = 'Australia/Sydney', NEW_YORK = 'America/New_York', SHANGHAI = 'Asia/Shanghai';
const rows = store => ['daily_agents', 'daily_models', 'sessions'].map(table => store.db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all());
const days = (store, agent) => store.dashboard(agent ? { agent } : {}).daily.map(day => [day.date, day.totalTokens]);

// Stands in for ccusage and files the same events under the days of whichever time zone it is asked for.
const tokens = list => {
  const n = list.reduce((total, event) => total + event.tokens, 0);
  return { inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: n,
    totalCost: list.reduce((total, event) => total + (event.model === 'unpriced' ? 0 : event.tokens / 100), 0) };
};
const groups = (list, key) => [...Map.groupBy(list, key)].sort(([a], [b]) => a.localeCompare(b));
const row = list => ({ ...tokens(list), modelBreakdowns: groups(list, event => event.model ?? 'synthetic').map(([modelName, own]) =>
  ({ modelName, ...tokens(own), cost: tokens(own).totalCost, missingPricing: modelName === 'unpriced' })) });
// Like ccusage, file a whole Hermes session under its first day and its latest model.
const filed = events => events.map(event => {
  const own = events.filter(other => event.agent === 'hermes' && other.agent === 'hermes' && other.id === event.id);
  return own.length ? { ...event, at: own[0].at, model: own.at(-1).model } : event;
});
function report(list, timezone) {
  const events = filed(list), day = event => dateIn(timezone, new Date(event.at));
  return {
    daily: groups(events, day).map(([period, list]) => ({ period, ...tokens(list), agents: groups(list, event => event.agent).map(([agent, own]) => ({ agent, ...row(own) })) })),
    session: groups(events, event => event.agent + ' ' + event.id).map(([, list]) => ({ agent: list[0].agent, period: list[0].id, ...row(list),
      metadata: { lastActivity: list.map(event => event.at).sort().at(-1) } })),
    totals: tokens(events),
    sessions: date => groups(events.filter(event => event.agent === 'hermes' && day(event) === date), event => event.id)
      .map(([sessionId, list]) => ({ sessionId, ...row(list), modelsUsed: [list[0].model ?? 'synthetic'] })),
  };
}
function logs(...entries) {
  const event = ([agent, id, at, tokens, model]) => ({ agent, id, at, tokens, model });
  const events = entries.map(event), scans = [];
  const options = { present: () => false, getVersion: async options => options?.newer ? 'not read here' : CCUSAGE_VERSION,
    query: async ([agent], range, { timezone }) => {
      const json = report(events, timezone);
      if (agent === 'hermes') return { json: { sessions: json.sessions(range.since) }, hasDiagnostics: false };
      scans.push(timezone);
      return { json, hasDiagnostics: false };
    } };
  return { options, add: (...entry) => events.push(event(entry)), find: id => events.find(event => event.id === id),
    remove: id => events.splice(0, events.length, ...events.filter(event => event.id !== id)), scans: () => scans.splice(0) };
}
// 13:30 UTC is after midnight in Sydney, in the evening in Shanghai and in the morning in New York.
const evening = ['claude', 'a', '2026-11-10T13:30:00.000Z', 100], noon = ['gemini', 'b', '2026-11-12T01:00:00.000Z', 40];

test('a new database takes the calendar of the computer, one from a private build keeps the days it has', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ai-usage-synthetic-')), path = join(folder, 'usage.sqlite');
  const reopen = change => { const store = new Store(path); try { change?.(store); return store.timezone; } finally { store.close(); } };
  const forget = store => store.db.exec("DELETE FROM metadata WHERE key='timezone'");
  try {
    await inZone(SHANGHAI, async () => {
      assert.equal(reopen(forget), null);
      assert.equal(reopen(store => store.importSource({ agent: 'claude', daily: [{ date: '2026-11-10', agent: 'claude', ...metrics(tokens([{ tokens: 5 }])) }], models: [], sessions: [] })), SHANGHAI);
    });
    assert.equal(reopen(), SHANGHAI, 'The database keeps its calendar wherever it is opened');
    await inZone(SHANGHAI, async () => { reopen(forget); assert.equal(reopen(), SYDNEY); });
  } finally { rmSync(folder, { recursive: true }); }
});

test('both releases file usage of every agent under the days of the computer, and file it again after a move', async () => {
  const box = agentHome(), store = new Store(':memory:');
  let queries = 0;
  const options = { present: () => false, getVersion: version, query: (args, range, extra) => {
    queries++;
    return runJson(args, range, { ...extra, env: { ...box.env, ...extra?.env } });
  } };
  const check = async (timezone, dates) => {
    const health = await collect(store, options);
    assert.equal(health.status, 'ok', JSON.stringify(health));
    assert.equal(health.timezone, timezone);
    for (const { id } of AGENTS) assert.deepEqual(days(store, id).map(([date]) => date), dates, `${id} in ${timezone}`);
  };
  try {
    box.write();
    // The computer, and with it the TZ setting that ccusage inherits, stays in Sydney here.
    for (const [agent, newer] of [['claude', false], ['dsh', true]]) {
      const { json } = await runJson([agent, 'daily'], {}, { newer, timezone: NEW_YORK, env: box.env });
      assert.deepEqual(json.daily.map(day => day.date), ['2026-11-09', '2026-11-11'], 'The collector decides on the calendar, not the computer');
    }
    await assert.rejects(runJson(['claude', 'daily'], {}, { env: box.env }), /Time zone missing/);
    await check(SYDNEY, ['2026-11-10', '2026-11-12']);
    const total = store.dashboard({}).summary.totalTokens;
    queries = 0;
    await check(SYDNEY, ['2026-11-10', '2026-11-12']);
    const usual = queries;
    await inZone(NEW_YORK, async () => {
      // 02:00 UTC is still the evening before.
      await check(NEW_YORK, ['2026-11-09', '2026-11-11']);
      assert.equal(store.dashboard({}).summary.totalTokens, total);
      const before = rows(store);
      queries = 0;
      await check(NEW_YORK, ['2026-11-09', '2026-11-11']);
      assert.deepEqual([queries, rows(store)], [usual, before], 'A settled calendar must not cost another scan');
      box.write(['claude', 'dsh'], [{ iso: '2026-11-14T04:59:00.000Z', id: 'c' }, { iso: '2026-11-14T05:01:00.000Z', id: 'd' }]);
      await collect(store, options);
      for (const agent of ['claude', 'dsh']) assert.deepEqual(days(store, agent).slice(2), [['2026-11-13', 160], ['2026-11-14', 160]], agent);
    });
    const started = new Store(':memory:');
    try {
      await collect(store, options);
      await collect(started, options);
      assert.deepEqual(rows(store), rows(started), 'Moving back must give what a first collection there gives');
    } finally { started.close(); }
  } finally { store.close(); box.remove(); }
});

test('whatever the logs no longer hold is kept after a move, just as on a computer that stayed', async t => {
  const changes = {
    'a cleared Claude session': ours => ours.remove('a'),
    'a deleted session of another agent': ours => ours.remove('b'),
    'a session that was partly undone': ours => { ours.find('b').tokens = 30; },
    // Comparing sessions and totals would not show this loss.
    'a session that was partly undone and has grown since': ours => { ours.find('b').tokens = 30; ours.add('gemini', 'b', '2026-11-14T01:00:00.000Z', 20); },
    'a Hermes session that went on under a model without a price': ours => ours.add('hermes', 'h', '2026-11-14T01:00:00.000Z', 3, 'unpriced'),
    'a Hermes session that was only renamed': ours => { ours.find('h').model = 'other'; },
  };
  t.mock.timers.enable({ apis: ['Date'] });
  for (const [name, change] of Object.entries(changes)) for (const noticed of [true, false]) {
    const folder = mkdtempSync(join(tmpdir(), 'ai-usage-synthetic-')), path = join(folder, 'usage.sqlite');
    const ours = logs(evening, noon, ['gemini', 'c', '2026-11-12T02:00:00.000Z', 3], ['claude', 'live', '2026-11-12T01:00:00.000Z', 7], ['hermes', 'h', '2026-11-11T01:00:00.000Z', 9, 'old']);
    const stayed = new Store(':memory:');
    let moved = new Store(path);
    const at = async (time, timezone) => {
      t.mock.timers.setTime(Date.parse(time));
      await collect(stayed, ours.options);
      ours.scans();
      return inZone(timezone, () => collect(moved, ours.options));
    };
    const label = name + (noticed ? ', noticed before the move' : ', not noticed yet');
    try {
      await at('2026-11-12T04:00:00.000Z', SYDNEY);
      change(ours);
      if (noticed) await at('2026-11-14T02:00:00.000Z', SYDNEY);
      ours.add('claude', 'live', '2026-11-14T03:00:00.000Z', 500);
      for (const time of ['2026-11-14T04:00:00.000Z', '2026-11-14T04:05:00.000Z', 'restart']) {
        if (time === 'restart') { moved.close(); moved = new Store(path); }
        const health = await at(time === 'restart' ? '2026-11-14T04:10:00.000Z' : time, NEW_YORK);
        assert.deepEqual([health.timezone, health.timezoneIssue], [SYDNEY, 'history'], label);
        assert.deepEqual(ours.scans(), [SYDNEY], 'What is already known must not cost another scan');
        assert.deepEqual(rows(moved), rows(stayed), label);
      }
      assert.ok(days(moved).some(([date, total]) => date === '2026-11-14' && total >= 500), 'New usage continues in the calendar that was kept');
    } finally { moved.close(); stayed.close(); rmSync(folder, { recursive: true }); }
  }
});

test('only a report that holds each saved session, day total and model can replace the calendar', () => {
  const day = '2026-11-10', next = '2026-11-11';
  const source = (agent, date, sessions) => {
    const value = list => metrics(tokens(list));
    return { agent, daily: [{ date, agent, ...value(sessions) }], models: [...Map.groupBy(sessions, row => row.model)].map(([model, list]) => ({ date, agent, model, ...value(list) })),
      sessions: sessions.map(row => ({ agent, id: row.id, models: [row.model], lastActivity: row.last ?? null, startDate: agent === 'hermes' ? date : null, ...value([row]) })) };
  };
  const rollout = 'rollout-2026-11-10T13-00-00-019ab000-0000-7000-8000-000000000001', one = { id: 'x', model: 'm', tokens: 9 };
  const cases = [
    ['an archived Codex session keeps its usage', true, [source('codex', day, [{ ...one, id: '2026/11/10/' + rollout }])], source('codex', next, [{ ...one, id: rollout }])],
    ['fewer tokens in one session', false, [source('codex', day, [one])], source('codex', next, [{ ...one, tokens: 8 }, { ...one, id: 'y', tokens: 90 }])],
    ['a Hermes session under a new model since the last import', false, [source('hermes', day, [one])], source('hermes', next, [{ ...one, model: 'new', tokens: 12 }])],
    ['a Hermes session that grew under a new model', false, [source('hermes', day, [one]), source('hermes', day, [{ ...one, model: 'new', tokens: 12 }])], source('hermes', next, [{ ...one, model: 'new', tokens: 12 }])],
    ['a Hermes session that was only renamed', false, [source('hermes', day, [one]), source('hermes', day, [{ ...one, model: 'new' }])], source('hermes', next, [{ ...one, model: 'new' }])],
    ['Claude sessions that are still in dispute', false, [source('claude', day, [{ ...one, tokens: 90, last: day + 'T01:00:00Z' }]),
      source('claude', day, [{ ...one, tokens: 5, last: next + 'T01:00:00Z' }, { ...one, id: 'y', tokens: 95, last: day + 'T01:00:00Z' }])],
    source('claude', next, [{ ...one, tokens: 95 }, { ...one, id: 'y', tokens: 95 }])],
    ['a source that returned nothing', false, [source('codex', day, [one])], source('claude', next, [one])],
    ['days that hold less than before', false, [source('claude', day, [one])], { ...source('claude', next, [one]), daily: [{ date: next, agent: 'claude', ...metrics(tokens([{ tokens: 5 }])) }] }],
  ];
  for (const [name, accepted, saved, moved] of cases) {
    const store = new Store(':memory:');
    try {
      for (const report of saved) store.importSource(report, { recoverHistory: true });
      const before = rows(store);
      assert.equal(store.changeTimezone(NEW_YORK, [moved], { timezone: SYDNEY }), accepted, name);
      assert.equal(store.timezone, accepted ? NEW_YORK : SYDNEY, name);
      if (accepted) assert.deepEqual(days(store), [[next, 9]], name);
      else assert.deepEqual(rows(store), before, name);
    } finally { store.close(); }
  }
  const store = new Store(':memory:');
  try {
    store.importSource(source('gemini', day, [one]));
    store.sourceStatus('gemini', 'absent', 'No records returned; previous data retained');
    assert.equal(store.hasOwnHistory(), true, 'A source that went silent has no logs to read again');
    store.importSource(source('gemini', day, [one]));
    // One source that cannot be written takes back the others as well.
    const before = rows(store), broken = source('codex', next, [{ ...one, tokens: 1 }]);
    broken.daily.push(broken.daily[0]);
    assert.throws(() => store.changeTimezone(NEW_YORK, [source('gemini', next, [one]), broken], {}), /UNIQUE/);
    assert.deepEqual([store.timezone, rows(store), store.db.isTransaction], [SYDNEY, before, false]);
  } finally { store.close(); }
});

test('zones whose clocks always agreed only change the name of the calendar', async () => {
  const since = '2025-11-01', now = Date.parse('2026-11-01');
  for (const [a, b, same] of [[SHANGHAI, 'Asia/Singapore', true], [SYDNEY, 'Australia/Melbourne', true], ['Asia/Kolkata', 'Asia/Calcutta', true],
    [SYDNEY, 'Australia/Brisbane', false], ['Asia/Kolkata', 'Asia/Kathmandu', false], ['Europe/Athens', 'Asia/Beirut', false]]) {
    assert.equal(sameClock(a, b, since, now), same, `${a} and ${b}`);
  }
  assert.equal(sameClock(SYDNEY, 'Australia/Brisbane', '2026-05-01', Date.parse('2026-08-01')), true, 'Both are at UTC+10 all winter');
  const ours = logs(evening, noon), store = new Store(':memory:', { timezone: SHANGHAI });
  try {
    await inZone(SHANGHAI, () => collect(store, ours.options));
    const before = rows(store);
    ours.remove('a'); // Nothing has to be read again, so cleared logs do not matter either.
    ours.scans();
    await inZone('Asia/Singapore', async () => {
      const health = await collect(store, ours.options);
      assert.deepEqual([health.timezone, health.timezoneIssue, ours.scans()], ['Asia/Singapore', undefined, [SHANGHAI]]);
      await collect(store, ours.options);
      assert.deepEqual(ours.scans(), ['Asia/Singapore']);
    });
    assert.deepEqual(days(store), [['2026-11-10', 100], ['2026-11-12', 40]]);
    assert.deepEqual(rows(store)[0], before[0]);
  } finally { store.close(); }
});

test('a source that cannot be read postpones the change, without stopping collection or scanning twice for ever', async () => {
  const ours = logs(evening, noon), busy = json => { json.session.find(row => row.agent === 'claude').inputTokens++; };
  const late = () => { throw new Error('ccusage command timed out'); };
  let spoil = () => {};
  const store = new Store(':memory:');
  const run = () => collect(store, { ...ours.options, query: async (args, range, extra) => { const result = await ours.options.query(args, range, extra); spoil(result.json, extra.timezone); return result; } });
  const there = damage => (json, timezone) => { if (timezone === NEW_YORK) damage(json); };
  try {
    await run();
    ours.add('claude', 'a', '2026-11-13T13:30:00.000Z', 11);
    await inZone(NEW_YORK, async () => {
      for (const [damage, status, scans] of [[busy, 'warning', [SYDNEY, SYDNEY]], [there(busy), 'ok', [SYDNEY, NEW_YORK]], [there(late), 'ok', [SYDNEY, NEW_YORK]]]) {
        ours.scans();
        spoil = damage;
        const health = await run();
        assert.deepEqual([health.status, health.timezone, health.timezoneIssue, ours.scans()], [status, SYDNEY, 'source', scans]);
      }
      assert.equal(store.dashboard({}).summary.totalTokens, 151, 'Usage is collected all the same');
      spoil = () => {};
      const health = await run();
      assert.deepEqual([health.timezone, health.timezoneIssue, ours.scans()], [NEW_YORK, undefined, [SYDNEY, NEW_YORK]]);
      assert.deepEqual(days(store), [['2026-11-10', 100], ['2026-11-11', 40], ['2026-11-13', 11]]);
    });
    spoil = (json, timezone) => { if (timezone === SHANGHAI) late(); };
    await inZone(SHANGHAI, async () => {
      for (let i = 0; i < 3; i++) await run();
      ours.scans();
      assert.deepEqual([(await run()).timezoneIssue, ours.scans()], ['source', [NEW_YORK]], 'Three attempts are enough until the next start');
    });
    assert.equal((await inZone(NEW_YORK, run)).timezoneIssue, undefined);
    ours.scans();
    assert.deepEqual([(await inZone(SHANGHAI, run)).timezoneIssue, ours.scans()], ['source', [NEW_YORK]], 'The reason outlasts a trip back');
  } finally { store.close(); }
});

test('a report made before another process changed the calendar is not mixed in', async () => {
  const ours = logs(evening, noon), store = new Store(':memory:');
  try {
    await collect(store, ours.options);
    const before = rows(store);
    const health = await collect(store, { ...ours.options, query: async (...args) => {
      const result = await ours.options.query(...args);
      store.setMeta('timezone', SHANGHAI);
      return result;
    } });
    assert.equal(health.status, 'warning');
    assert.deepEqual(rows(store), before);
    for (const agent of ['claude', 'gemini']) assert.equal(sourceDetail({ ...store.health(), collecting: false }, agent).reasonCode, 'reconcile');
  } finally { store.close(); }
});

test('a TZ setting that names no time zone is put right, and does no harm if that fails', async () => {
  const { TZ, ...env } = process.env;
  const actual = execFileSync(process.execPath, ['-p', 'Intl.DateTimeFormat().resolvedOptions().timeZone'], { env, encoding: 'utf8' }).trim();
  for (const setting of ['CST-8', 'GMT+8', 'China Standard Time']) await inZone(setting, async () => {
    assert.equal(localTimezone(), undefined, setting);
    const ours = logs(evening, noon), old = new Store(':memory:', { timezone: SYDNEY }), fresh = new Store(':memory:');
    try {
      for (const [store, timezone] of [[old, SYDNEY], [fresh, 'UTC']]) {
        const health = await collect(store, ours.options);
        assert.deepEqual([health.status, health.timezone, health.timezoneIssue, store.dashboard({}).summary.totalTokens], ['ok', timezone, undefined, 140]);
        assert.equal(store.periodComparison().timezone, timezone);
        assert.match(calendarOf(health).note, /无法识别这台电脑的时区.*TZ/);
      }
    } finally { old.close(); fresh.close(); }
    assert.deepEqual(calendarOf(), { timezone: undefined, name: '本机时间' }, 'Before the first answer there is nothing to compare');
    restoreTimezone();
    assert.equal(localTimezone(), actual, setting);
  });
  await inZone(SHANGHAI, async () => { restoreTimezone(); assert.equal(localTimezone(), SHANGHAI, 'A setting that works is respected'); });
  // Windows takes the name in any case.
  const modules = ['ccusage_client.js', 'metrics.js'].map(file => JSON.stringify(new URL('../backend/app/' + file, import.meta.url).href));
  const script = `const [a, b] = await Promise.all([import(${modules[0]}), import(${modules[1]})]); a.restoreTimezone(); console.log(b.localTimezone());`;
  assert.equal(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { env: { ...env, Tz: 'CST-8' }, encoding: 'utf8' }).trim(), actual);
});

test('history rules, comparison and interface use the calendar of the saved days, not that of the computer', async () => {
  // The computer is in Sydney throughout and the saved days are those of Shanghai.
  const shanghai = () => new Store(':memory:', { timezone: SHANGHAI });
  const source = (agent, entries) => {
    const ours = report(entries.map(([id, at, tokens]) => ({ agent, id, at, tokens })), SHANGHAI);
    const list = rows => rows.map(row => ({ agent, ...metrics({ ...row, unpricedModels: [] }) }));
    return { agent, daily: list(ours.daily).map((row, i) => ({ ...row, date: ours.daily[i].period })),
      models: list(ours.daily).map((row, i) => ({ ...row, date: ours.daily[i].period, model: 'synthetic' })),
      sessions: list(ours.session).map((row, i) => ({ ...row, id: ours.session[i].period, models: ['synthetic'], startDate: null, lastActivity: ours.session[i].metadata.lastActivity })) };
  };
  const total = (agent, first, second, options = {}) => {
    const store = shanghai();
    try {
      store.importSource(source(agent, first), options);
      store.importSource(source(agent, second), { recoverHistory: true });
      return store.dashboard({}).summary.totalTokens;
    } finally { store.close(); }
  };
  // The last event of the cleared session is on the 14th in Shanghai, so growth on the 15th is not held back.
  assert.equal(total('claude', [['old', '2026-11-14T13:01:00.000Z', 50], ['live', '2026-11-15T02:00:00.000Z', 9]], [['live', '2026-11-15T02:00:00.000Z', 15]]), 65);
  // The covering session was last used on the same day in Shanghai.
  assert.equal(total('claude', [['past', '2026-11-13T02:00:00.000Z', 7], ['live', '2026-11-14T12:30:00.000Z', 90]],
    [['past', '2026-11-13T02:00:00.000Z', 7], ['live', '2026-11-14T12:00:00.000Z', 5], ['live', '2026-11-16T02:00:00.000Z', 8], ['other', '2026-11-14T13:30:00.000Z', 100]]), 120);
  // The last collection was on the 14th in Shanghai, so new usage on that day can hide the deleted session.
  const deleted = [['a', '2026-11-14T02:00:00.000Z', 100], ['b', '2026-11-14T02:00:00.000Z', 50]], added = [['b', '2026-11-14T02:00:00.000Z', 50], ['c', '2026-11-14T15:00:00.000Z', 99]];
  assert.equal(total('gemini', deleted, added, { captureStartedAt: '2026-11-14T13:30:00.000Z', now: '2026-11-14T13:30:10.000Z' }), 249);
  // Once the 14th was over, usage found there later cannot hide it. The other session is then a copy of all but one token.
  const late = [['a', '2026-11-14T13:10:00.000Z', 100], ['b', '2026-11-14T02:00:00.000Z', 50]], copied = [['b', '2026-11-14T02:00:00.000Z', 50], ['c', '2026-11-14T13:10:00.000Z', 99]];
  assert.equal(total('gemini', late, copied, { captureStartedAt: '2026-11-14T16:30:00.000Z', now: '2026-11-14T16:30:10.000Z' }), 150);

  const store = shanghai(), now = new Date('2026-11-14T15:59:00.000Z'); // 23:59 there, and the 15th in Sydney.
  const server = createApp(store);
  await listenLocally(server);
  try {
    store.importSource(source('claude', [['x', '2026-11-13T02:00:00.000Z', 5]]), { captureStartedAt: '2026-11-14T15:50:00.000Z', now: '2026-11-14T15:50:10.000Z' });
    const { today, timezone, current, agents } = store.periodComparison(now);
    assert.deepEqual([today, timezone, current.until, agents[0].status], ['2026-11-14', SHANGHAI, '2026-11-13', 'ok']);
    // Five minutes into the 15th there, a scan from before midnight may lack the end of the 14th.
    const status = started => {
      store.importSource(source('claude', [['x', '2026-11-13T02:00:00.000Z', 5]]), { captureStartedAt: started, now: '2026-11-14T16:02:00.000Z' });
      return store.periodComparison(new Date('2026-11-14T16:05:00.000Z')).agents[0].status;
    };
    assert.deepEqual([status('2026-11-14T15:59:00.000Z'), status('2026-11-14T16:01:00.000Z')], ['stale', 'ok']);
    const read = async path => (await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`)).json();
    store.timezoneIssue = 'history';
    const health = await read('health');
    assert.deepEqual([health.timezone, health.timezoneIssue, (await read('dashboard')).health.timezone, (await read('period-comparison')).timezone], [SHANGHAI, 'history', SHANGHAI, SHANGHAI]);
    store.sourceStatus('claude', 'error', 'ccusage command timed out');
    assert.match(sourceDetail({ ...store.health(), lastAttempt: now.toISOString() }, 'claude').summary, /^看板时区: Asia\/Shanghai$/m);
    assert.deepEqual([calendarOf(health).timezone, calendarOf(health).name], [SHANGHAI, '中国标准时间']);
  } finally { await new Promise(resolve => server.close(resolve)); store.close(); }
  assert.deepEqual(calendarOf({ timezone: SYDNEY }), { timezone: SYDNEY, name: '本机时间' });
  const notes = [undefined, 'history', 'source'].map(timezoneIssue => calendarOf({ timezone: SHANGHAI, timezoneIssue }).note);
  for (const [i, pattern] of [/会尝试换用新时区/, /只保存在看板里.*沿用原来的时区/, /没有通过采集或核对.*重新启动/].entries()) assert.match(notes[i], pattern);
  await inZone('Asia/Kolkata', async () => assert.equal(calendarOf({ timezone: 'Asia/Calcutta' }).name, '本机时间'));
});
