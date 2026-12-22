import { agentInfo, sortAgents } from '../../backend/app/agents.js';
import { localTimezone } from '../../backend/app/metrics.js';
import type { Dashboard, Health, Metrics } from './types.ts';

// Sources appear here once the collector has found them on this computer.
export const detectedAgents = (health?: Health | null): string[] => sortAgents((health?.sources ?? []).map(source => source.agent));

// The first three keep their established colours. Others take these in a fixed order
// among the detected sources, so filtering never repaints one. Any further source is
// grey and relies on its name. Checked for colour-blind separation on the dark panel.
const ESTABLISHED: Record<string, string> = { claude: '#e28c68', codex: '#56b6c2', hermes: '#5695f6' };
const ADDED = ['#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
export function addedColors(detected: string[]): Record<string, string> {
  const added = sortAgents(detected).filter(agent => !ESTABLISHED[agent]);
  return Object.fromEntries(added.map((agent, i) => [agent, ADDED[i] ?? '#9aa7ba']));
}
export const agentColors = (detected: string[]): Record<string, string> => ({ ...ESTABLISHED, ...addedColors(detected) });
export type DatePreset = 'today' | '3' | '7' | '30' | 'custom';
export type DateRange = { since: string; until: string };
export type AgentDashboardFilters = DateRange & { agent: string };
export type UsageSnapshot = { range: DateRange; data: Dashboard };

// The calendar of the saved days and its name on screen. One other than the computer's own comes with the reason.
export interface Calendar { timezone?: string; name: string; note?: string }
const issues = {
  history: '有些已存记录只保存在看板里，无法从现有日志重新读取，换用新时区会丢失它们，所以沿用原来的时区。已存用量不受影响，新用量也按原来的时区划分。',
  source: '有来源没有通过采集或核对，暂时沿用原来的时区。请查看来源状态，处理后重新启动程序会再次尝试。',
};
export function calendarOf(health?: Health | null): Calendar {
  const local = localTimezone(), timezone = health?.timezone ?? local;
  if (!timezone || new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone === local) return { timezone, name: '本机时间' };
  const name = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, timeZoneName: 'longGeneric' })
    .formatToParts().find(part => part.type === 'timeZoneName')!.value;
  return { timezone, name, note: `看板按${name}划分日期，` + (local
    ? '与电脑现在的时区不同。' + (health?.timezoneIssue ? issues[health.timezoneIssue] : '下次采集或重新启动程序后会尝试换用新时区。')
    : '因为无法识别这台电脑的时区。请检查名为 TZ 的环境变量，改正后重新启动程序。') };
}

export function sourceAge(lastSuccess: string | null, now: number): string {
  const elapsed = lastSuccess ? now - Date.parse(lastSuccess) : NaN;
  if (!Number.isFinite(elapsed)) return '—';
  if (elapsed < 0) return '时钟待核对';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes === 0) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

function validDate(value: string): boolean {
  const date = new Date(`${value}T12:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000-')
    && Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value;
}
export function floatingRange(preset: DatePreset, customDate: string, today: string): DateRange | null {
  if (!validDate(today)) return null;
  if (preset === 'custom') return validDate(customDate) && customDate <= today ? { since: customDate, until: customDate } : null;
  const start = new Date(`${today}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - (preset === 'today' ? 0 : Number(preset) - 1));
  return { since: start.toISOString().slice(0,10), until: today };
}
export function matchingSnapshot(snapshot: UsageSnapshot | null, range: DateRange | null): Dashboard | null {
  return snapshot && range && snapshot.range.since === range.since && snapshot.range.until === range.until ? snapshot.data : null;
}

export function readAgentDashboardFilters(search: string): AgentDashboardFilters | null {
  const params = new URLSearchParams(search);
  const agent = params.get('agent');
  const since = params.get('since'), until = params.get('until');
  return agent && agentInfo(agent) && since && until && validDate(since) && validDate(until) && since <= until
    ? { agent, since, until } : null;
}

const ZERO: Metrics = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0,
  componentTokens: 0, freshTokens: 0, cacheTokens: 0, cacheShare: null, extraTokens: 0, totalCost: 0,
  unpricedModels: [], pricingUncertain: false, isFallback: false };

export function emptySourceNotice(data: Dashboard | null, latestHealth?: Health | null) {
  if (!data || data.options.agents.length || data.daily.length) return null;
  const health = latestHealth ?? data.health;
  if (health.status === 'error') return '本机采集失败，暂无可用快照。请点击「自检与修复」。';
  if (health.collecting || !health.lastAttempt) return '正在等待首次成功采集。';
  return '暂未检测到可用的本机用量。请检查来源或运行「自检与修复」。';
}

export function needsRefresh(source: Health['sources'][number], now = Date.now()) {
  if (['error', 'warning', 'stale'].includes(source.status)) return true;
  if (!['ok', 'partial'].includes(source.status)) return false;
  const age = source.lastSuccess ? now - Date.parse(source.lastSuccess) : NaN;
  return !Number.isFinite(age) || age < 0 || age > 15 * 60_000;
}

// ccusage also returns nothing when it cannot open a database. A source that was read within
// the last week may still be in use, so its silence must not pass for a complete total.
export const recentlyAbsent = (source: Health['sources'][number], now = Date.now()) =>
  source.status === 'absent' && now - Date.parse(source.lastSuccess ?? '') < 7 * 86_400_000;

export function floatingAgent(agent: string, data: Dashboard | null, latestHealth?: Health | null) {
  if (!data) return { metrics: null, status: 'loading' as const, sourceFailed: false, sourcePartial: false, absent: false, retired: false };
  // Health can report a new failure before usage is reloaded. Recovery needs a fresh usage snapshot.
  const sourceFailed = [data.health, latestHealth].some(health => health?.status === 'error' || health?.sources.some(row =>
    row.agent === agent && needsRefresh(row)));
  const has = (test: (source: Health['sources'][number]) => boolean) => [data.health, latestHealth].some(health => health?.sources.some(row => row.agent === agent && test(row)));
  const absent = has(row => row.status === 'absent');
  const state = { sourceFailed, sourcePartial: absent || has(row => row.status === 'partial'), absent, retired: absent && !has(row => recentlyAbsent(row)) };
  const metrics = data.agents.find(row => row.agent === agent);
  if (metrics) return { metrics, status: 'ready' as const, ...state };
  if (sourceFailed || state.sourcePartial) return { metrics: null, status: 'unavailable' as const, ...state };
  if (!data.options.agents.includes(agent)) return { metrics: null, status: 'missing' as const, ...state };
  return { metrics: { ...ZERO, unpricedModels: [] }, status: 'empty' as const, ...state };
}

export function floatingTrend(agent: string, data: Dashboard | null, range: DateRange | null) {
  if (!range || range.since === range.until) return [];
  // UTC noon is used only to step through calendar labels, even across DST.
  const start = Date.parse(`${range.since}T12:00:00Z`);
  const dayMs = 86_400_000;
  const length = (Date.parse(`${range.until}T12:00:00Z`) - start) / dayMs + 1;
  if (length !== 3 && length !== 7 && length !== 30) return [];

  const card = floatingAgent(agent, data);
  const missingDay = card.metrics && !card.sourceFailed && !card.sourcePartial ? 0 : null;
  const values = new Map(data?.daily.map(day => [day.date, day.agents.find(row => row.agent === agent)]));
  return Array.from({ length }, (_, index) => {
    const date = new Date(start + index * dayMs).toISOString().slice(0, 10);
    const row = values.get(date);
    return { date, value: row ? row.totalTokens : missingDay };
  });
}

export function monitorSummary(data: Dashboard | null) {
  // Keep the same detected sources in the hero, model list and agent list.
  const agents = detectedAgents(data?.health);
  const cards = agents.map(agent => floatingAgent(agent, data));
  const models = (data?.models ?? []).filter(row => agents.includes(row.agent))
    .sort((a, b) => (b.totalTokens ?? b.componentTokens) - (a.totalTokens ?? a.componentTokens) || a.model.localeCompare(b.model));
  const rows = cards.flatMap(card => card.metrics ? [card.metrics] : []);
  // An agent that is no longer used must not leave every later total marked incomplete.
  const current = cards.filter(card => !card.retired);
  const limited = !data || current.some(card => !card.metrics || card.sourceFailed || card.sourcePartial);
  const available = rows.length && (!limited || cards.some(card => card.status === 'ready'));
  return {
    models, limited,
    tokens: available ? rows.reduce((n, row) => n + (row.totalTokens ?? 0), 0) : null,
    fresh: available ? rows.reduce((n, row) => n + row.freshTokens, 0) : null,
    cost: available ? rows.reduce((n, row) => n + row.totalCost, 0) : null,
    uncertain: !data || current.some(card => !card.metrics) || rows.some(row => row.pricingUncertain || row.unpricedModels.length > 0),
    fallback: rows.some(row => row.isFallback),
    officialUsd: rows.reduce((n, row) => n + (row.reference?.officialUsd ?? 0), 0),
    overcounted: agents.filter((agent, i) => agentInfo(agent)?.overcounted && (cards[i].metrics?.totalTokens ?? 0) > 0),
  };
}

export function monitorShare(tokens: number | null, total: number | null) {
  return tokens == null || !total || tokens > total ? null : tokens / total;
}
