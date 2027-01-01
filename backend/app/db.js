import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasOwnHistoryRules } from './agents.js';
import { ROOT } from './ccusage_client.js';
import { CODEX_ROLLOUT_ID, keepVanished, recoverIncompleteHistory, unassigned } from './history-recovery.js';
import { priceDate, priceDays, priceModels, priceSession, reportSum } from './official-pricing.js';
import { completedWeekRanges, dateIn, localTimezone, ORIGINAL_TIMEZONE, sameClock, sum, TOKEN_FIELDS, validDate } from './metrics.js';

function group(rows, key, build) {
  const groups = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return [...groups.values()].map(values => ({ ...build(values[0]), ...reportSum(values) }));
}

export function filtersFrom(params) {
  const result = {};
  for (const key of ['since', 'until', 'agent', 'model']) {
    const value = params.get(key);
    if (value) {
      if (value.length > 1024 || ((key === 'since' || key === 'until') && !validDate(value))) throw new Error(`Invalid ${key}`);
      result[key] = value;
    }
  }
  if (result.since && result.until && result.since > result.until) throw new Error('since must be before until');
  return result;
}

function comparisonStatus(source, now, { today, timezone }, lastAttempt) {
  if (!source || source.status === 'empty') return 'missing';
  if (source.status === 'absent') return 'absent';
  if (source.status === 'stale') return 'stale';
  if (!['ok', 'partial'].includes(source.status)) return 'abnormal';
  const updatedAt = Date.parse(source.lastSuccess);
  // A scan that started before midnight may have missed the end of yesterday,
  // even if it finished today. Legacy rows can only use the shared attempt time.
  const startedAt = Date.parse(source.captureStartedAt ?? lastAttempt);
  if (!Number.isFinite(updatedAt) || updatedAt > now.getTime() || now.getTime() - updatedAt > 15 * 60_000
    || !Number.isFinite(startedAt) || startedAt > updatedAt || dateIn(timezone, new Date(startedAt)) < today) return 'stale';
  return source.status;
}

function comparisonPeriod(rows, usable) {
  return { hasRecords: rows.length > 0, metrics: rows.length || usable ? reportSum(rows) : null };
}

function comparisonDelta(current, previous, usable) {
  const recent = current.metrics;
  const earlier = previous.metrics;
  const difference = (a, b) => a == null || b == null ? null : a - b;
  const canCompare = usable && recent && earlier;
  const unknownPrice = row => row.pricingUncertain || row.unpricedModels.length > 0;
  const a = recent?.reference ?? recent, b = earlier?.reference ?? earlier;
  const comparableEstimate = canCompare && (recent.reference || earlier.reference) && !unknownPrice(a) && !unknownPrice(b);
  return {
    totalTokens: canCompare ? difference(recent.totalTokens, earlier.totalTokens) : null,
    freshTokens: canCompare ? difference(recent.freshTokens, earlier.freshTokens) : null,
    ...(comparableEstimate && { referenceCost: a.totalCost - b.totalCost }),
    totalCost: canCompare && !unknownPrice(recent) && !unknownPrice(earlier)
      ? difference(recent.totalCost, earlier.totalCost) : null,
  };
}

const TOKEN_TOTAL_FIELDS = [...TOKEN_FIELDS, 'totalTokens'];

function sessionsByUniqueFilename(sessions) {
  const byFilename = new Map();
  for (const session of sessions) {
    const filename = session.id.split('/').at(-1);
    byFilename.set(filename, byFilename.has(filename) ? null : session);
  }
  return byFilename;
}

function codexArchiveMatch(old, previousByFilename, currentByFilename) {
  const previousId = CODEX_ROLLOUT_ID.exec(old.id);
  if (!previousId || previousByFilename.get(previousId[2]) !== old) return null;
  const candidate = currentByFilename.get(previousId[2]);
  const currentId = candidate && CODEX_ROLLOUT_ID.exec(candidate.id);
  // ccusage uses relative paths. Archiving can move a dated rollout to a flat directory.
  return currentId && Boolean(previousId[1]) !== Boolean(currentId[1]) ? candidate : null;
}

// Align archive moves before looking for gaps. Otherwise a single missing rollout
// would also make every archived rollout look like both a loss and a new session.
function alignCodexArchives(previous, current) {
  const ids = new Set(current.map(row => row.id));
  const before = sessionsByUniqueFilename(previous), after = sessionsByUniqueFilename(current);
  const retained = new Map();
  for (const old of previous) {
    if (ids.has(old.id)) continue;
    const moved = codexArchiveMatch(old, before, after);
    if (moved) retained.set(moved.id, old.id);
  }
  const aligned = current.map(row => retained.has(row.id) ? { ...row, id: retained.get(row.id) } : row);
  // Also check a complete report: a returning session might be present at both paths.
  const identities = new Map();
  for (const row of [...previous, ...aligned]) {
    if (!CODEX_ROLLOUT_ID.test(row.id)) continue;
    const uuid = row.id.slice(-36).toLowerCase();
    if (identities.has(uuid) && identities.get(uuid) !== row.id) {
      throw new Error('Source sessions decreased or disappeared; previous snapshot retained. Ambiguous rollout identity.');
    }
    identities.set(uuid, row.id);
  }
  return aligned;
}

function validateSessionHistory(previous, current) {
  const currentById = new Map(current.map(session => [session.id, session]));
  for (const old of previous) {
    const session = currentById.get(old.id);
    if (!session || TOKEN_TOTAL_FIELDS.some(key => session[key] < old[key])) {
      throw new Error('Source sessions decreased or disappeared; previous snapshot retained. Inspect source before accepting corrections.');
    }
  }
}

function validateDailyHistory(previous, current) {
  for (const old of previous) {
    const day = current.find(row => row.date === old.date);
    if (!day || TOKEN_TOTAL_FIELDS.some(key => day[key] < old[key])) {
      throw new Error('Source usage decreased or disappeared; previous snapshot retained. Inspect source before accepting corrections.');
    }
  }
}

// Whether a report in another calendar still holds everything saved for an agent.
function holdsSaved(agent, daily, sessions, source) {
  if (!source) return false;
  try { validateSessionHistory(sessions, agent === 'codex' ? alignCodexArchives(sessions, source.sessions) : source.sessions); } catch { return false; }
  // A whole Hermes session is reported under its latest model. A change since the last import would lose the one before.
  const models = new Map(source.sessions.map(row => [row.id, row.models[0]]));
  if (agent === 'hermes' && sessions.some(row => row.models[0] !== models.get(row.id))) return false;
  const before = sum(daily), after = sum(source.daily);
  return TOKEN_TOTAL_FIELDS.every(key => after[key] >= before[key]);
}

export class Store {
  constructor(path = join(ROOT, 'data/usage.sqlite'), { timezone = localTimezone() ?? 'UTC' } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS daily_agents (date TEXT NOT NULL, agent TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(date,agent));
      CREATE TABLE IF NOT EXISTS daily_models (date TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(date,agent,model));
      CREATE TABLE IF NOT EXISTS sessions (agent TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(agent,id));
      CREATE TABLE IF NOT EXISTS source_state (agent TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS models_filter ON daily_models(agent,model,date);`);
    // All saved days belong to one calendar. Those from private builds before the first public release do not name theirs.
    if (!this.timezone) this.setMeta('timezone', this.agents.length ? ORIGINAL_TIMEZONE : timezone);
  }
  close() { this.db.close(); }
  get timezone() { return this.getMeta('timezone'); }
  get agents() { return this.db.prepare('SELECT agent FROM daily_agents UNION SELECT agent FROM sessions').all().map(row => row.agent); }
  saved(table, agent) { return this.db.prepare(`SELECT payload FROM ${table} WHERE agent=?`).all(agent).map(row => JSON.parse(row.payload)); }
  getMeta(key) { const value = this.db.prepare('SELECT payload FROM metadata WHERE key=?').get(key); return value ? JSON.parse(value.payload) : null; }
  setMeta(key, value) { this.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run(key, JSON.stringify(value)); }
  sources() { return this.db.prepare('SELECT payload FROM source_state ORDER BY agent').all().map(r => JSON.parse(r.payload)); }
  sourceStatus(agent, status, message, lastSuccess, captureStartedAt, historyGaps, keptDays, damaged) {
    const prior = this.sources().find(s => s.agent === agent);
    const gaps = status === 'error' ? prior?.historyGaps : historyGaps;
    this.db.prepare('INSERT OR REPLACE INTO source_state VALUES (?,?)').run(agent, JSON.stringify({
      agent, status, message, lastSuccess: lastSuccess ?? prior?.lastSuccess ?? null,
      captureStartedAt: lastSuccess == null ? prior?.captureStartedAt ?? null : captureStartedAt ?? null,
      ...(gaps && { historyGaps: gaps }), ...(keptDays && { keptDays }), ...(damaged && { damaged }),
    }));
  }
  // Whether the days saved so far are the same days in another time zone.
  sharesDays(timezone) {
    const { first } = this.db.prepare('SELECT MIN(date) first FROM daily_agents').get();
    return !first || sameClock(this.timezone, timezone, first);
  }
  // Whether the logs can no longer give all that is saved: known gaps, sources that went silent, usage kept from
  // sessions that are gone, and the model that a renamed Hermes session had before.
  hasOwnHistory() {
    const { agents } = this;
    return this.sources().some(source => source.historyGaps || (source.status === 'absent' && agents.includes(source.agent)))
      || agents.some(agent => ['daily_agents', 'daily_models', 'sessions'].some(table => this.saved(table, agent).some(row => row.kept || row.reportedPricing)));
  }
  // Saved days cannot be converted to another calendar, only read again there. A complete report in the
  // new one replaces them all at once, or nothing changes because it lacks something that is saved.
  changeTimezone(timezone, sources, options) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const complete = !this.hasOwnHistory() && this.agents.every(agent =>
        holdsSaved(agent, this.saved('daily_agents', agent), this.saved('sessions', agent), sources.find(source => source.agent === agent)));
      if (complete) {
        this.setMeta('timezone', timezone);
        for (const source of sources) this.importSource(source, { ...options, timezone, acceptDecreases: true });
      }
      this.db.exec('COMMIT');
      return complete;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  importSource(source, { acceptDecreases = false, recoverHistory = false, now = new Date().toISOString(), captureStartedAt, timezone } = {}) {
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN IMMEDIATE');
    try {
      // Another process can have changed the calendar since this report was made.
      if (timezone && timezone !== this.timezone) throw new Error('Calendar changed during collection');
      let historyGaps;
      let snapshot = source;
      if (!acceptDecreases) {
        const read = table => this.saved(table, source.agent);
        const daily = read('daily_agents'), protectedSessions = read('sessions');
        const review = source.agent === 'claude' ? this.getMeta('claudeSessionReview') : null;
        const sessions = review ?? protectedSessions;
        const codexGap = source.agent === 'codex' && this.sources().find(row => row.agent === 'codex')?.historyGaps;
        if (source.agent === 'codex') {
          snapshot = { ...source, sessions: alignCodexArchives(sessions, source.sessions) };
        }
        if (recoverHistory && !hasOwnHistoryRules(source.agent)) {
          const captured = this.sources().find(row => row.agent === source.agent)?.captureStartedAt;
          snapshot = keepVanished({ daily, models: read('daily_models'), sessions }, source, captured ? dateIn(this.timezone, new Date(captured)) : '', this.timezone);
        } else try {
          validateDailyHistory(daily, source.daily);
          validateSessionHistory(sessions, snapshot.sessions);
          if (review) validateSessionHistory(protectedSessions, source.sessions);
          if (codexGap || ['claude', 'hermes'].includes(source.agent)) {
            const byModel = new Map(source.models.map(row => [JSON.stringify([row.date, row.model]), row]));
            for (const old of read('daily_models')) {
              const model = byModel.get(JSON.stringify([old.date, old.model]));
              if (!model || TOKEN_TOTAL_FIELDS.some(key => old[key] !== null && (model[key] == null || model[key] < old[key]))) {
                throw new Error('Source usage decreased or disappeared; previous snapshot retained. Model details changed.');
              }
            }
          }
          if (source.agent === 'hermes') {
            const byId = new Map(source.sessions.map(row => [row.id, row]));
            if (sessions.some(row => row.modelBaseline || row.startDate !== byId.get(row.id)?.startDate
              || row.models[0] !== byId.get(row.id)?.models[0])) {
              throw new Error('Hermes session attribution changed during collection');
            }
          }
        } catch (error) {
          if (!recoverHistory) throw error;
          const recovered = recoverIncompleteHistory({ daily, sessions, protectedSessions, underReview: !!review, models: read('daily_models') }, snapshot, this.timezone);
          if (!recovered) throw error;
          snapshot = recovered;
          historyGaps = recovered.historyGaps;
        }
      }
      // The independent session view reconciles to the new daily totals but
      // must never overwrite a larger saved Claude ID or be added to it.
      if (source.agent === 'claude') {
        if (historyGaps?.sessionHold) this.setMeta('claudeSessionReview', snapshot.sessions);
        else this.db.prepare("DELETE FROM metadata WHERE key='claudeSessionReview'").run();
      }
      const tables = historyGaps?.sessionHold ? ['daily_agents', 'daily_models'] : ['daily_agents', 'daily_models', 'sessions'];
      for (const table of tables) this.db.prepare(`DELETE FROM ${table} WHERE agent=?`).run(source.agent);
      const daily = this.db.prepare('INSERT INTO daily_agents VALUES (?,?,?)');
      const models = this.db.prepare('INSERT INTO daily_models VALUES (?,?,?,?)');
      const sessions = this.db.prepare('INSERT INTO sessions VALUES (?,?,?)');
      for (const row of snapshot.daily) daily.run(row.date, source.agent, JSON.stringify(row));
      for (const row of snapshot.models) models.run(row.date, source.agent, row.model, JSON.stringify(row));
      if (!historyGaps?.sessionHold) for (const row of snapshot.sessions) {
        sessions.run(source.agent, row.id, JSON.stringify(row));
      }
      // Damage other than an unfinished last write can hide usage that was never saved.
      const incomplete = historyGaps || source.damaged?.unfinished === false;
      this.sourceStatus(source.agent, incomplete ? 'partial' : 'ok',
        historyGaps ? '历史有缺口。已保留原有记录并同步可核实的用量。' : incomplete ? '部分日志无法读取。已同步其余用量。' : 'Validated ccusage snapshot', now, captureStartedAt, historyGaps, snapshot.keptDays, source.damaged);
      if (!nested) this.db.exec('COMMIT');
      return historyGaps;
    } catch (error) { if (!nested) this.db.exec('ROLLBACK'); throw error; }
  }
  // A source that never produced a record leaves nothing to retain.
  dropUnused(agent) {
    if (this.db.prepare('SELECT 1 FROM daily_agents WHERE agent=? UNION SELECT 1 FROM sessions WHERE agent=?').get(agent, agent)) return false;
    this.db.prepare('DELETE FROM source_state WHERE agent=?').run(agent);
    return true;
  }
  health() {
    const health = this.getMeta('health') ?? { status: 'empty', lastSuccess: null, lastAttempt: null, message: 'No collection yet', version: 'unknown' };
    return { ...health, timezone: this.timezone, timezoneIssue: this.timezoneIssue, collecting: Boolean(this.collecting), sources: this.sources() };
  }
  select(table, filters) {
    const where = [], values = [];
    for (const [key, op] of [['since', '>='], ['until', '<=']]) {
      if (filters[key]) { where.push(`date ${op} ?`); values.push(filters[key]); }
    }
    if (filters.agent) { where.push('agent=?'); values.push(filters.agent); }
    if (filters.model && table === 'daily_models') { where.push('model=?'); values.push(filters.model); }
    return this.db.prepare(`SELECT payload FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY date,agent`).all(...values).map(r => JSON.parse(r.payload));
  }
  pricedModels(filters) {
    const rows = this.select('daily_models', filters);
    const sessions = rows.some(row => row.agent === 'hermes' && row.unpricedModels.length)
      ? this.db.prepare("SELECT payload FROM sessions WHERE agent='hermes'").all().map(row => JSON.parse(row.payload))
      : [];
    return priceModels(rows, sessions);
  }
  periodComparison(now = new Date()) {
    // One SQLite snapshot for both periods and their source states, even with another writer.
    this.db.exec('BEGIN');
    try {
      const { timezone } = this, ranges = completedWeekRanges(timezone, now);
      const sources = new Map(this.sources().map(source => [source.agent, source]));
      const lastAttempt = this.getMeta('health')?.lastAttempt;
      const filters = { since: ranges.previous.since, until: ranges.current.until };
      const rows = priceDays(this.select('daily_agents', filters), this.pricedModels(filters));
      const buckets = new Map();
      for (const row of rows) {
        if (!buckets.has(row.agent)) buckets.set(row.agent, { current: [], previous: [] });
        const period = row.date >= ranges.current.since ? 'current' : 'previous';
        buckets.get(row.agent)[period].push(row);
      }
      const agents = [...new Set([...sources.keys(), ...buckets.keys()])].sort().map(agent => {
        const source = sources.get(agent);
        const status = comparisonStatus(source, now, { ...ranges, timezone }, lastAttempt);
        const usable = status === 'ok';
        const days = buckets.get(agent);
        const current = comparisonPeriod(days?.current ?? [], usable);
        const previous = comparisonPeriod(days?.previous ?? [], usable);
        return { agent, status, lastSuccess: source?.lastSuccess ?? null, current, previous,
          delta: comparisonDelta(current, previous, usable) };
      });
      return { ...ranges, timezone, agents };
    } finally { this.db.exec('ROLLBACK'); }
  }
  dashboard(filters) {
    const modelRows = this.pricedModels(filters);
    const rows = filters.model ? modelRows : priceDays(this.select('daily_agents', filters), modelRows);
    const summary = reportSum(rows);
    const daily = group(rows, r => r.date, r => ({ date: r.date })).map(day => ({ ...day,
      agents: group(rows.filter(r => r.date === day.date), r => r.agent, r => ({ agent: r.agent })) }));
    const agents = group(rows, r => r.agent, r => ({ agent: r.agent })).map(row => ({ ...row,
      share: summary.totalTokens && row.totalTokens !== null ? row.totalTokens / summary.totalTokens : null })).sort((a,b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0));
    const models = group(modelRows, r => JSON.stringify([r.agent, r.model]), r => ({ agent: r.agent, model: r.model })).sort((a,b) => (b.totalTokens ?? b.componentTokens) - (a.totalTokens ?? a.componentTokens));
    let sessions = this.db.prepare(`SELECT payload FROM sessions${filters.agent ? ' WHERE agent=?' : ''}`).all(...(filters.agent ? [filters.agent] : [])).map(r => JSON.parse(r.payload));
    const review = (!filters.agent || filters.agent === 'claude') && this.getMeta('claudeSessionReview');
    if (review) sessions = [...sessions.filter(row => row.agent !== 'claude'), ...review];
    if (filters.model) sessions = sessions.filter(s => s.models.includes(filters.model)
      || (s.modelBaseline && [s.modelBaseline.model, unassigned].includes(filters.model)));
    sessions = sessions.map(priceSession);
    sessions.sort((a,b) => b.totalTokens - a.totalTokens);
    const dates = this.db.prepare('SELECT MIN(date) minDate,MAX(date) maxDate FROM daily_agents').get();
    const options = { ...dates,
      agents: this.db.prepare('SELECT DISTINCT agent FROM daily_agents ORDER BY agent').all().map(r => r.agent),
      models: this.db.prepare('SELECT DISTINCT model FROM daily_models ORDER BY model').all().map(r => r.model) };
    return { priceDate, summary, daily, agents, models, sessions, options, health: this.health(), sessionScope: 'lifetime; date filters do not apply; model filter matches membership', filters };
  }
}
