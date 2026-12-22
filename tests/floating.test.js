import './sydney.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentColors, detectedAgents, emptySourceNotice, floatingAgent, floatingRange, floatingTrend, matchingSnapshot, monitorShare, monitorSummary, readAgentDashboardFilters } from '../frontend/src/floating-data.ts';
import { Store } from '../backend/app/db.js';
import { dateIn, metrics } from '../backend/app/metrics.js';

function seed(store) {
  for (const agent of ['claude','codex','hermes']) {
    const factor = { claude: 1, codex: 2, hermes: 3 }[agent];
    const daily = ['2026-09-18','2026-09-19','2026-09-23','2026-09-24','2026-09-25'].map((date,index) => ({ agent,date,
      ...metrics({ inputTokens:(index+1)*100*factor,outputTokens:10,cacheReadTokens:800,cacheCreationTokens:20,
        totalTokens:(index+1)*100*factor+830+(agent==='hermes'?7:0),totalCost:agent==='hermes'?0:1,
        unpricedModels:agent==='hermes'?['synthetic-unknown']:[],pricingUncertain:agent==='hermes' }) }));
    store.importSource({ agent,daily,models:daily.map(row=>({...row,model:'synthetic'})),sessions:[] });
  }
}
test('today and inclusive 3/7 Sydney calendar days cross month, year and DST boundaries correctly', () => {
  assert.deepEqual(floatingRange('today','', '2026-09-25'),{since:'2026-09-25',until:'2026-09-25'});
  assert.deepEqual(floatingRange('3','', '2026-09-25'),{since:'2026-09-23',until:'2026-09-25'});
  assert.deepEqual(floatingRange('7','', '2026-01-03'),{since:'2025-12-28',until:'2026-01-03'});
  assert.deepEqual(floatingRange('3','', '2024-03-01'),{since:'2024-02-28',until:'2024-03-01'});
  assert.deepEqual(floatingRange('3','', '2026-10-05'),{since:'2026-10-03',until:'2026-10-05'});
  assert.equal(dateIn('Australia/Sydney', new Date('2026-10-04T13:00:00Z')),'2026-10-05');
});
test('custom selects exactly one valid day; incomplete, impossible and future dates do not query', () => {
  assert.deepEqual(floatingRange('custom','2026-09-20','2026-09-25'),{since:'2026-09-20',until:'2026-09-20'});
  for(const date of ['', '2026-02-30','2026-09-26','bad']) assert.equal(floatingRange('custom',date,'2026-09-25'),null);
});
test('all three agent cards use the shared period and preserve raw/cache/extra and unknown pricing', () => {
  const store=new Store(':memory:');
  try {
    seed(store);
    for(const [preset,expectedInput,days] of [['today',500,1],['3',1200,3],['7',1400,4]]) {
      const data=store.dashboard(floatingRange(preset,'','2026-09-25'));
      for(const agent of ['claude','codex','hermes']) {
        const factor = { claude: 1, codex: 2, hermes: 3 }[agent];
        const card=floatingAgent(agent,data);
        assert.equal(card.metrics.inputTokens,expectedInput*factor);
        assert.equal(card.metrics.freshTokens,expectedInput*factor+10*days);
        assert.equal(card.metrics.cacheReadTokens,800*days);
        assert.equal(card.metrics.totalTokens,expectedInput*factor+(830+(agent==='hermes'?7:0))*days);
        if(agent==='hermes') { assert.equal(card.metrics.extraTokens,7*days); assert.ok(card.metrics.pricingUncertain); }
      }
    }
    const single=store.dashboard(floatingRange('custom','2026-09-24','2026-09-25'));
    assert.equal(floatingAgent('claude',single).metrics.inputTokens,400);
  } finally {store.close();}
});
test('an empty period is zero, missing/failed sources are unknown, and old-period snapshots stay hidden', () => {
  const store=new Store(':memory:');
  try {
    seed(store);
    const range={since:'2026-09-20',until:'2026-09-20'}, data=store.dashboard(range);
    assert.equal(floatingAgent('hermes',data).status,'empty');
    assert.equal(floatingAgent('hermes',data).metrics.totalTokens,0);
    const missing={...data,options:{...data.options,agents:['claude','codex']}};
    assert.equal(floatingAgent('hermes',missing).status,'missing');
    assert.equal(floatingAgent('hermes',missing).metrics,null);
    store.sourceStatus('hermes','error','Synthetic failed source');
    const failed = store.dashboard(range);
    assert.equal(floatingAgent('hermes',failed).status,'unavailable');
    assert.equal(floatingAgent('hermes',failed).metrics,null);
    assert.equal(floatingAgent('hermes',data,failed.health).status,'unavailable');
    assert.equal(floatingAgent('hermes',failed,data.health).status,'unavailable');
    assert.equal(floatingAgent('hermes',data,data.health).status,'empty');
    assert.equal(matchingSnapshot({range,data},{since:'2026-09-25',until:'2026-09-25'}),null);
    assert.equal(matchingSnapshot({range,data},range),data);
  } finally {store.close();}
});

test('a failed first collection does not present empty aggregate totals as measured zeros', () => {
  const store = new Store(':memory:');
  try {
    const empty = store.dashboard({});
    assert.match(emptySourceNotice(empty), /等待/);
    store.setMeta('health', { status: 'error', lastAttempt: new Date().toISOString() });
    const failed = store.dashboard({});
    assert.match(emptySourceNotice(failed), /采集失败/);
    assert.match(emptySourceNotice(empty, failed.health), /自检/);
    assert.equal(floatingAgent('claude', failed).status, 'unavailable');
    assert.equal(floatingAgent('hermes', failed).metrics, null);
    seed(store);
    assert.equal(emptySourceNotice(store.dashboard({ since: '2029-09-25' })), null);
  } finally { store.close(); }
});

test('floating trends use each agent’s raw daily buckets and distinguish missing data from zero', () => {
  const store = new Store(':memory:');
  try {
    const range = floatingRange('7', '', '2026-09-25');
    assert.deepEqual(floatingTrend('claude', store.dashboard(range), range).map(day => day.value), Array(7).fill(null));
    assert.deepEqual(floatingTrend('claude', null, range).map(day => day.value), Array(7).fill(null));

    seed(store);
    const data = store.dashboard(range);
    const claude = floatingTrend('claude', data, range);
    assert.deepEqual(claude.map(day => day.date), ['19','20','21','22','23','24','25'].map(day => `2026-09-${day}`));
    assert.deepEqual(claude.map(day => day.value), [1030, 0, 0, 0, 1130, 1230, 1330]);
    assert.deepEqual(floatingTrend('codex', data, range).map(day => day.value), [1230, 0, 0, 0, 1430, 1630, 1830]);
    assert.deepEqual(floatingTrend('hermes', data, range).map(day => day.value), [1437, 0, 0, 0, 1737, 2037, 2337]);

    store.sourceStatus('claude', 'error', 'Synthetic failed source');
    assert.deepEqual(floatingTrend('claude', store.dashboard(range), range).map(day => day.value), [1030, null, null, null, 1130, 1230, 1330]);
    const dst = floatingRange('3', '', '2026-10-05');
    assert.deepEqual(floatingTrend('hermes', store.dashboard(dst), dst), [
      { date: '2026-10-03', value: 0 }, { date: '2026-10-04', value: 0 }, { date: '2026-10-05', value: 0 },
    ]);
    assert.deepEqual(floatingTrend('claude', data, { since: '2026-09-25', until: '2026-09-25' }), []);
  } finally { store.close(); }
});

test('the monitor uses one three-source scope for totals, model rows and relative bars', () => {
  const store = new Store(':memory:');
  try {
    seed(store);
    const range = floatingRange('30', '', '2026-09-25');
    assert.deepEqual(range, { since: '2026-08-27', until: '2026-09-25' });
    const data = store.dashboard(range);
    const mixed = { ...data, agents: [...data.agents, { ...data.agents[0], agent: 'other' }],
      models: [...data.models, { ...data.models[0], agent: 'other' }] };
    const view = monitorSummary(mixed);
    assert.equal(view.tokens, data.summary.totalTokens);
    assert.equal(view.fresh, data.summary.freshTokens);
    assert.equal(view.cost, data.summary.totalCost);
    assert.equal(view.models.length, 3);
    assert.equal(view.uncertain, true);
    assert.equal(view.limited, false);
    assert.equal(floatingTrend('codex', mixed, range).length, 30);
    assert.equal(monitorShare(21, 42), 0.5);
    assert.equal(monitorShare(null, 42), null);
    assert.equal(monitorShare(0, 0), null);
  } finally { store.close(); }
});
test('every detected source joins the monitor, with its colour, order and known defects', () => {
  const store = new Store(':memory:');
  const usage = (agent, date, model, tokens, extra = 0) => ({ agent, date, model, ...metrics({ inputTokens: tokens, outputTokens: 0,
    cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: extra === null ? null : tokens + extra, totalCost: 0 }) });
  try {
    seed(store);
    const before = store.dashboard({}).summary.totalTokens;
    for (const agent of ['qwen', 'gemini']) store.importSource({ agent, sessions: [], daily: [usage(agent, '2026-09-25', undefined, 900, 50)],
      models: [usage(agent, '2026-09-25', agent + '-small', 300, null), usage(agent, '2026-09-25', agent + '-large', 600, null)] });
    const data = store.dashboard({}), view = monitorSummary(data);
    assert.deepEqual(detectedAgents(data.health), ['claude', 'codex', 'hermes', 'gemini', 'qwen']);
    assert.equal(view.tokens, before + 1900);
    assert.equal(view.limited, false);
    assert.deepEqual(view.overcounted, ['qwen']);
    assert.deepEqual(monitorSummary(store.dashboard({ until: '2026-09-24' })).overcounted, [], 'Only warn when that usage is included');
    // Extra tokens shared by several models cannot be split, so rank those by what is known.
    const unsplit = view.models.filter(row => ['gemini', 'qwen'].includes(row.agent));
    assert.deepEqual(unsplit.map(row => [row.model, row.totalTokens]), [['gemini-large', null], ['qwen-large', null], ['gemini-small', null], ['qwen-small', null]]);
    const colors = agentColors(detectedAgents(data.health));
    assert.deepEqual(agentColors(['qwen', 'hermes', 'gemini']), colors, 'Order and filters never change a colour');
    assert.equal(new Set(Object.values(colors)).size, 5);
    assert.deepEqual(monitorSummary(new Store(':memory:').dashboard({})).tokens, null);
  } finally { store.close(); }
});
test('a source that just went silent leaves totals incomplete, an abandoned one does not', () => {
  const store = new Store(':memory:');
  try {
    seed(store);
    const row = { agent: 'opencode', date: '2026-09-18', model: 'synthetic', ...metrics({ inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 50, totalCost: 0 }) };
    const ago = days => new Date(Date.now() - days * 86_400_000).toISOString();
    const range = { since: '2026-09-23', until: '2026-09-25' };
    for (const [days, retired] of [[1, false], [6, false], [8, true], [90, true]]) {
      store.importSource({ agent: 'opencode', daily: [row], models: [row], sessions: [] }, { now: ago(days) });
      store.sourceStatus('opencode', 'absent', 'No records returned; previous data retained');
      const data = store.dashboard(range), card = floatingAgent('opencode', data);
      assert.deepEqual([card.absent, card.retired, card.metrics], [true, retired, null], `${days} days`);
      assert.equal(monitorSummary(data).limited, !retired, `${days} days`);
      assert.deepEqual(floatingTrend('opencode', data, range).map(point => point.value), [null, null, null], 'Silence is not measured as zero');
    }
  } finally { store.close(); }
});
test('no reliable usage and partial empty days stay unknown, even beside an empty healthy source', () => {
  const store = new Store(':memory:');
  try {
    assert.equal(monitorSummary(null).tokens, null);
    seed(store);
    const range = { since: '2026-09-20', until: '2026-09-20' };
    assert.equal(monitorSummary(store.dashboard(range)).tokens, 0);
    store.sourceStatus('claude','partial','Historical review');
    const missing = monitorSummary(store.dashboard(range));
    assert.equal(missing.tokens, null);
    assert.equal(missing.cost, null);
    assert.equal(missing.limited, true);
    const populated = monitorSummary(store.dashboard({}));
    assert.ok(populated.tokens > 0);
    assert.equal(populated.limited, true);
  } finally { store.close(); }
});
test('stale or future success dates leave empty days unknown while retaining measured points', () => {
  const store = new Store(':memory:');
  try {
    seed(store);
    for (const offset of [-16, 5]) {
      store.sourceStatus('claude', 'ok', 'snapshot', new Date(Date.now() + offset * 60_000).toISOString());
      const day = store.dashboard({ since: '2026-09-20', until: '2026-09-20' });
      assert.equal(floatingAgent('claude', day).status, 'unavailable');
      assert.equal(monitorSummary(day).tokens, null);
      assert.equal(monitorSummary(day).cost, null);
      const range = { since: '2026-09-22', until: '2026-09-24' };
      const data = store.dashboard(range);
      assert.deepEqual(floatingTrend('claude', data, range).map(row => row.value), [null, 1130, 1230]);
      assert.equal(monitorSummary(data).tokens, data.summary.totalTokens);
      assert.ok(monitorSummary(data).limited);
    }
  } finally { store.close(); }
});
test('card links keep the agent and exact inclusive range for presets and single days', () => {
  const range = floatingRange('3', '', '2026-01-01');
  const query = new URLSearchParams({ agent: 'hermes', ...range });
  assert.deepEqual(readAgentDashboardFilters(`?${query}`), { agent: 'hermes', since: '2025-12-30', until: '2026-01-01' });
  assert.deepEqual(readAgentDashboardFilters('?agent=claude&since=2024-02-29&until=2024-02-29'), { agent: 'claude', since: '2024-02-29', until: '2024-02-29' });
  assert.equal(readAgentDashboardFilters('?agent=gemini&since=2026-04-01&until=2026-04-02').agent, 'gemini');
  for (const invalid of ['', '?agent=codex&since=2026-04-01', '?agent=__proto__&since=2026-04-01&until=2026-04-01', '?agent=other&since=2026-04-01&until=2026-04-01',
    '?agent=codex&since=2026-02-29&until=2026-03-01', '?agent=codex&since=2026-04-02&until=2026-04-01',
    '?agent=codex&since=0000-01-01&until=0000-01-01']) {
    assert.equal(readAgentDashboardFilters(invalid), null);
  }
});
