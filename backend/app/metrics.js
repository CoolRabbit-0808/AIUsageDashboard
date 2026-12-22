export const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'];
export const SOURCE_FIELDS = [...TOKEN_FIELDS, 'totalTokens', 'totalCost'];
// Private builds before the first public release filed all usage under this calendar, wherever the computer was.
export const ORIGINAL_TIMEZONE = 'Australia/Sydney';
// The name of the computer's time zone. A TZ setting such as CST-8 leaves none, and ccusage takes no offsets like +08:00.
export function localTimezone() {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  if (/^[+-]/.test(timeZone)) return undefined;
  try { new Intl.DateTimeFormat('en', { timeZone }); return timeZone; } catch { return undefined; }
}

export function number(value, name, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`Invalid or missing numeric field: ${name}`);
  }
  return value;
}

export function components(row) {
  return number(TOKEN_FIELDS.reduce((sum, key) => sum + number(row[key], key, true), 0), 'componentTokens', true);
}

export function metrics(row) {
  const componentTokens = components(row);
  const totalTokens = row.totalTokens === null ? null : number(row.totalTokens, 'totalTokens', true);
  if (totalTokens !== null && totalTokens < componentTokens) throw new Error('Raw tokens below component sum');
  const cacheTokens = row.cacheReadTokens + row.cacheCreationTokens;
  return {
    ...Object.fromEntries(TOKEN_FIELDS.map(key => [key, row[key]])),
    totalTokens, componentTokens, freshTokens: row.inputTokens + row.outputTokens, cacheTokens,
    extraTokens: totalTokens === null ? null : totalTokens - componentTokens,
    cacheShare: totalTokens ? cacheTokens / totalTokens : null,
    totalCost: number(row.totalCost, 'totalCost'),
    unpricedModels: [...new Set(row.unpricedModels ?? [])].sort(),
    pricingUncertain: Boolean(row.pricingUncertain), isFallback: Boolean(row.isFallback),
  };
}

export function sum(rows) {
  const value = Object.fromEntries(SOURCE_FIELDS.map(key => [key, 0]));
  value.unpricedModels = [];
  for (const row of rows) {
    for (const key of SOURCE_FIELDS) {
      value[key] = value[key] === null || row[key] === null ? null : value[key] + row[key];
    }
    value.unpricedModels.push(...(row.unpricedModels ?? []));
    value.pricingUncertain ||= row.pricingUncertain;
    value.isFallback ||= row.isFallback;
  }
  return metrics(value);
}

export function assertEqual(actual, expected, label) {
  for (const key of SOURCE_FIELDS) {
    number(expected[key], `${label}.${key}`, key !== 'totalCost');
    const tolerance = key === 'totalCost' ? 0.000001 : 0;
    if (Math.abs(actual[key] - expected[key]) > tolerance || actual[key] === null) {
      throw new Error(`${label}: ${key} does not reconcile`);
    }
  }
}

export function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function dateIn(timezone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// Whether clocks in two zones agreed at every hour since that day, so that both file usage under the same dates.
export function sameClock(a, b, since, now = Date.now()) {
  const [first, second] = [a, b].map(timeZone => new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }));
  for (let time = Date.parse(since) - 86_400_000; time <= now; time += 3_600_000) if (first.format(time) !== second.format(time)) return false;
  return true;
}

export function completedWeekRanges(timezone, now = new Date()) {
  const today = dateIn(timezone, now);
  const noon = Date.parse(`${today}T12:00:00Z`);
  // Do arithmetic on calendar labels so a DST change cannot shift a boundary.
  const daysAgo = days => new Date(noon - days * 86_400_000).toISOString().slice(0, 10);
  return {
    today,
    current: { since: daysAgo(7), until: daysAgo(1) },
    previous: { since: daysAgo(14), until: daysAgo(8) },
  };
}
