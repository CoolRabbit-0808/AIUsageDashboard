import { sum, TOKEN_FIELDS } from './metrics.js';
import { modelParts } from './history-recovery.js';

// https://developers.openai.com/api/docs/pricing.md — Standard, short context.
// USD per million tokens: input, output, cached input, 30-minute cache write.
export const priceDate = '2026-12-15';
const rates = new Map([
  ['gpt-6.3-astra', [8, 40, 0.40, 10]],
  ['gpt-6.2-astra', [8, 40, 0.40, 10]],
  ['gpt-6.2-sol', [2, 10, 0.10, 2.50]],
  ['gpt-6.1-sol', [2, 10, 0.10, 2.50]],
  ['gpt-6.1-terra', [1, 5, 0.05, 1.25]],
  ['gpt-6-astra', [10, 50, 1, 12.50]],
  ['gpt-6-sol', [2, 10, 0.20, 2.50]],
  ['gpt-6-luna', [0.10, 0.50, 0.01, 0.125]],
  ['gpt-5.6-sol', [5, 30, 0.50, 6.25]],
  ['gpt-5.6-terra', [2, 12, 0.20, 2.50]],
  ['gpt-5.6-luna', [0.20, 1.20, 0.02, 0.25]],
]);

// Hermes picker aliases only. Window capacity says nothing about individual prompt sizes.
const aliases = new Map([
  ['gpt-6.2-sol-900k', 'gpt-6.2-sol'],
  ['gpt-6.2-astra-900k', 'gpt-6.2-astra'],
  ['gpt-6.1-sol-900k', 'gpt-6.1-sol'],
  ['gpt-6.1-terra-900k', 'gpt-6.1-terra'],
  ['gpt-6-sol-900k', 'gpt-6-sol'],
  ['gpt-6-luna-900k', 'gpt-6-luna'],
  ['gpt-6-astra-900k', 'gpt-6-astra'],
  ['gpt-5.6-sol-900k', 'gpt-5.6-sol'],
  ['gpt-5.6-terra-900k', 'gpt-5.6-terra'],
  ['gpt-5.6-luna-900k', 'gpt-5.6-luna'],
]);

export function priceModel(row, name = row.model) {
  if (row.reference || row.totalCost !== 0 || !row.unpricedModels.includes(name)
      || row.unpricedModels.length !== 1 || row.modelBaseline || row.totalTokens == null) return row;
  const base = row.agent === 'hermes' ? aliases.get(name) ?? name : name;
  const price = rates.get(base);
  if (!price || (row.agent !== 'hermes' && row.extraTokens !== 0)) return row;
  const [input, output, read, write] = price;
  // ccusage includes Codex reasoning in output but reports Hermes reasoning separately.
  const officialUsd = (row.inputTokens * input + (row.outputTokens + row.extraTokens) * output
    + row.cacheReadTokens * read + row.cacheCreationTokens * write) / 1_000_000;
  if (!(officialUsd > 0) || !Number.isFinite(officialUsd)) return row;
  return { ...row, reference: { totalCost: officialUsd, officialUsd, pricingUncertain: false,
    unpricedModels: [], models: [base] } };
}

// Keep ccusage amounts, missing-price flags and token fields intact for reconciliation.
// Unknown models and already priced portions never receive a second charge.
function withReference(parent, parts) {
  if (!parts.some(row => row.reference)) return parent;
  const officialUsd = parts.reduce((n, row) => n + (row.reference?.officialUsd ?? 0), 0);
  const models = [...new Set(parts.flatMap(row => row.reference?.models ?? []))].sort();
  const remaining = [...new Set(parts.flatMap(row => (row.reference ?? row).unpricedModels))].sort();
  return { ...parent, reference: { totalCost: parent.totalCost + officialUsd, officialUsd, models,
    pricingUncertain: parts.some(row => (row.reference ?? row).pricingUncertain), unpricedModels: remaining } };
}

export const reportSum = rows => withReference(sum(rows), rows);

function fromBreakdown(parent, parts) {
  if (!parts?.some(row => row.reference)) return parent;
  const combined = sum(parts);
  if ([...TOKEN_FIELDS, 'totalTokens'].some(key => combined[key] !== parent[key])
      || Math.abs(combined.totalCost - parent.totalCost) > 1e-6
      || parent.unpricedModels.some(name => !combined.unpricedModels.includes(name))) return parent;
  return withReference(parent, parts);
}

// A Hermes day can mix paid and unpriced sessions for the same model.
// A switched session's positive cumulative cost may already include its old model.
function hermesParts(session) {
  return modelParts(session).map(part => session.totalCost > 0
    ? part : priceModel({ ...part, agent: 'hermes' }));
}

export function priceModels(rows, hermesSessions) {
  const key = row => JSON.stringify([row.date, row.model]);
  const byModel = Map.groupBy(hermesSessions.flatMap(hermesParts), key);
  return rows.map(row => {
    if (row.agent !== 'hermes') return priceModel(row);
    if (!row.unpricedModels.includes(row.model)) return row;
    const parts = byModel.get(key(row));
    return parts ? fromBreakdown(row, parts) : priceModel(row);
  });
}

export function priceDays(days, models) {
  const byDay = Map.groupBy(models, row => JSON.stringify([row.agent, row.date]));
  return days.map(row => fromBreakdown(row, byDay.get(JSON.stringify([row.agent, row.date]))));
}

export function priceSession(session) {
  if (session.agent === 'hermes' && session.modelBaseline) return withReference(session, hermesParts(session));
  if (session.models.length === 1) return priceModel(session, session.models[0]);
  if (!session.pricingParts) return session;
  const { pricingParts, ...row } = session;
  return fromBreakdown(row, pricingParts.map(part => priceModel(part)));
}
