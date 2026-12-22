import type { Dashboard, Metrics } from './types.ts';

// Only project the display fields. Session model names must retain their original aliases.
export function referencePrice<T extends Metrics>(row: T): T {
  if (!row.reference) return row;
  const { totalCost, pricingUncertain, unpricedModels } = row.reference;
  return { ...row, totalCost, pricingUncertain, unpricedModels };
}

export function referenceDashboard(data: Dashboard): Dashboard {
  return {
    ...data, summary: referencePrice(data.summary),
    daily: data.daily.map(day => ({ ...referencePrice(day), agents: day.agents.map(referencePrice) })),
    agents: data.agents.map(referencePrice), models: data.models.map(referencePrice),
    sessions: data.sessions.map(referencePrice),
  };
}
