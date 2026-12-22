import { assertEqual, components, metrics, sum, TOKEN_FIELDS, validDate } from './metrics.js';

function text(value, label) {
  if (typeof value !== 'string' || !value.length || value.length > 1024) throw new Error(`Invalid ${label}`);
  return value;
}

function unique(rows, key, label) {
  const keys = new Set();
  for (const row of rows) {
    const id = key(row);
    if (keys.has(id)) throw new Error(`Duplicate ${label}`);
    keys.add(id);
  }
}

export function modelRows(row, agent, date, unpriced) {
  if (!Array.isArray(row.modelBreakdowns) || (!row.modelBreakdowns.length && row.totalTokens > 0)) throw new Error('Missing modelBreakdowns');
  const rawResidual = row.totalTokens - components(row);
  const models = row.modelBreakdowns.map(model => {
    const name = text(model.modelName, 'model name');
    const missing = model.missingPricing === true || unpriced.includes(name);
    const componentTokens = components(model);
    const raw = rawResidual === 0 ? componentTokens : row.modelBreakdowns.length === 1 ? row.totalTokens : null;
    return { agent, date, model: name, ...metrics({ ...model, totalTokens: raw, totalCost: model.cost,
      unpricedModels: missing ? [name] : [], pricingUncertain: missing || (model.cost === 0 && componentTokens > 0),
      // 20.1 marks a price that it took from the closest paid listing of the same model.
      isFallback: model.isFallback || model.estimatedPricing }) };
  });
  unique(models, r => r.model, 'model');
  for (const key of [...TOKEN_FIELDS, 'totalCost']) {
    const total = models.reduce((acc, m) => acc + m[key], 0);
    if (Math.abs(total - row[key]) > (key === 'totalCost' ? 0.000001 : 0)) throw new Error(`Model ${key} does not reconcile`);
  }
  return models;
}

// With an `errors` list, a source whose rows are unusable is named there and the
// others are still returned. Without one, the first problem is thrown.
export function normalizeUnified(report, errors) {
  if (!Array.isArray(report.daily) || !Array.isArray(report.session) || !report.totals) throw new Error('Unified ccusage schema changed');
  const sources = new Map();
  const failed = new Set();
  const read = (agent, parse) => {
    const source = get(agent);
    if (failed.has(agent)) return;
    try { parse(source); } catch (error) {
      if (!errors) throw error;
      failed.add(agent);
      errors.push({ agent, message: error.message });
    }
  };
  const get = agent => {
    text(agent, 'agent');
    if (!sources.has(agent)) sources.set(agent, { agent, daily: [], models: [], sessions: [] });
    return sources.get(agent);
  };
  for (const row of report.daily) {
    if (!validDate(row.period) || !Array.isArray(row.agents)) throw new Error('Missing daily date/agents');
    unique(row.agents, a => a.agent, 'daily agent');
    for (const agentRow of row.agents) read(agentRow.agent, source => {
      const models = modelRows(agentRow, source.agent, row.period, []);
      source.models.push(...models);
      source.daily.push({ date: row.period, agent: source.agent, ...metrics({ ...agentRow,
        unpricedModels: models.flatMap(m => m.unpricedModels), pricingUncertain: models.some(m => m.pricingUncertain), isFallback: models.some(m => m.isFallback) }) });
    });
    if (!failed.size) assertEqual(sum(row.agents.map(metrics)), row, 'Daily agent sum');
  }
  for (const row of report.session) read(row.agent, source => {
    text(row.period, 'session ID');
    const models = modelRows(row, source.agent, null, []);
    const activity = row.metadata?.lastActivity;
    if (activity !== undefined && !Number.isFinite(Date.parse(activity))) throw new Error('Invalid lastActivity');
    source.sessions.push({ agent: row.agent, id: row.period, lastActivity: activity ?? null, startDate: null,
      ...(models.length > 1 && models.some(m => m.unpricedModels.length) && { pricingParts: models }),
      models: models.map(m => m.model), ...metrics({ ...row, unpricedModels: models.flatMap(m => m.unpricedModels),
        pricingUncertain: models.some(m => m.pricingUncertain), isFallback: models.some(m => m.isFallback) }),
      reasoningOutputTokens: row.metadata?.reasoningOutputTokens ?? null });
  });
  for (const agent of sources.keys()) read(agent, source => {
    unique(source.daily, r => r.date, 'daily row');
    unique(source.sessions, r => r.id, 'session');
  });
  // The combined totals include the unusable rows, so they prove nothing here.
  if (failed.size) return [...sources.values()];
  assertEqual(sum([...sources.values()].flatMap(s => s.daily)), report.totals, 'Unified totals');
  // Refuse a new metadata shape that names unpriced usage without locating it in model rows.
  const marked = new Set([...sources.values()].flatMap(s => s.models.flatMap(m => m.unpricedModels)));
  for (const name of report.totals.unpricedModels ?? []) if (!marked.has(name)) throw new Error('Unpriced model metadata could not be attributed');
  return [...sources.values()];
}

// The newer release is asked for one agent at a time, as separate day and session reports. Give
// them the shape of a combined report, so that both releases pass the same checks.
export function normalizeFocused(agent, daily, session) {
  if (!Array.isArray(daily.daily) || !Array.isArray(session.sessions)) throw new Error('Focused ccusage schema changed');
  return normalizeUnified({ totals: daily.totals, daily: daily.daily.map(row => ({ ...row, period: row.date, agents: [{ ...row, agent }] })),
    session: session.sessions.map(row => ({ ...row, agent, period: row.sessionId })) })[0];
}

export function enrichCodex(source, focused) {
  if (!Array.isArray(focused.daily)) throw new Error('Focused Codex daily schema changed');
  for (const day of source.daily) {
    const row = focused.daily.find(r => r.date === day.date);
    if (!row) throw new Error('Codex focused date missing');
    assertEqual(day, { ...row, totalCost: row.costUSD }, 'Codex focused daily');
    for (const model of source.models.filter(m => m.date === day.date)) {
      const extra = row.models?.[model.model];
      if (!extra || typeof extra.isFallback !== 'boolean') throw new Error('Codex focused model metadata missing');
      for (const key of TOKEN_FIELDS) if (model[key] !== extra[key]) throw new Error('Codex model tokens changed during collection');
      Object.assign(model, metrics({ ...model, totalTokens: extra.totalTokens, isFallback: extra.isFallback }));
      model.reasoningOutputTokens = extra.reasoningOutputTokens;
    }
    day.isFallback = source.models.some(m => m.date === day.date && m.isFallback);
    assertEqual(sum(source.models.filter(m => m.date === day.date)), day, 'Codex model raw totals');
  }
  const fallbackModels = new Set(source.models.filter(m => m.isFallback).map(m => m.model));
  for (const session of source.sessions) session.isFallback = session.models.some(model => fallbackModels.has(model));
}

export function enrichHermesDay(source, date, report) {
  if (!Array.isArray(report.sessions)) throw new Error('Focused Hermes session schema changed');
  const day = source.daily.find(r => r.date === date);
  assertEqual(sum(report.sessions.map(metrics)), day, 'Hermes bounded session sum');
  const byModel = new Map();
  for (const row of report.sessions) {
    if (!Array.isArray(row.modelsUsed) || row.modelsUsed.length !== 1) throw new Error('Hermes session model attribution changed');
    if (!byModel.has(row.modelsUsed[0])) byModel.set(row.modelsUsed[0], []);
    byModel.get(row.modelsUsed[0]).push(metrics(row));
    const session = source.sessions.find(s => s.id === row.sessionId);
    if (!session) throw new Error('Hermes session identity changed during collection');
    if (session.startDate) throw new Error('Hermes duplicate session identity');
    if (session.models.length !== 1 || session.models[0] !== row.modelsUsed[0]) throw new Error('Hermes session model changed during collection');
    assertEqual(session, row, 'Hermes session');
    session.startDate = date;
  }
  for (const model of source.models.filter(m => m.date === date)) {
    const exact = sum(byModel.get(model.model) ?? []);
    for (const key of [...TOKEN_FIELDS, 'totalCost']) if (Math.abs(model[key] - exact[key]) > (key === 'totalCost' ? 0.000001 : 0)) throw new Error('Hermes model components do not reconcile');
    Object.assign(model, metrics({ ...model, totalTokens: exact.totalTokens }));
  }
}
