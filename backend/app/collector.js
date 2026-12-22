import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS, hasOwnHistoryRules, NEWER_CCUSAGE_VERSION } from './agents.js';
import { runJson, version, CCUSAGE_VERSION } from './ccusage_client.js';
import { normalizeFocused, normalizeUnified, enrichCodex, enrichHermesDay } from './normalize.js';
import { assertEqual, localTimezone, SOURCE_FIELDS, sum } from './metrics.js';

const combined = AGENTS.filter(agent => !agent.newer);
const untested = () => new Error('Untested ccusage version; reinstall pinned dependencies or validate the new schema first');
const withheld = () => Object.assign(new Error('ccusage reported diagnostics; snapshot withheld to avoid accepting a partial source'), { unreadable: true });

async function scan(query, range, env) {
  const { json, hasDiagnostics } = await query(['daily', '--sections', 'daily,monthly,session', '--by-agent'], range, env && { env });
  if (hasDiagnostics) throw withheld();
  const errors = [];
  return { sources: normalizeUnified(json, errors), errors, totals: json.totals };
}

// One agent's unreadable files can stop ccusage's combined report, or add a warning
// that does not say whose snapshot is incomplete. Scan each agent alone to find out.
async function scanSeparately(query, range, cause) {
  let empty;
  try {
    empty = mkdtempSync(join(tmpdir(), 'ai-usage-empty-'));
    mkdirSync(join(empty, 'projects')); // ccusage rejects a Claude folder without one.
  } catch { throw cause; } // The system message would name a private path.
  const nowhere = join(empty, 'none');
  const only = agents => ({ COPILOT_OTEL_FILE_EXPORTER_PATH: agents.includes('copilot') ? process.env.COPILOT_OTEL_FILE_EXPORTER_PATH : nowhere,
    ...Object.fromEntries(combined.filter(agent => !agents.includes(agent.id)).map(agent => [agent.env, agent.id === 'claude' ? empty : nowhere])) });
  try {
    const sources = [], errors = [];
    const waiting = combined.map(agent => agent.id);
    const work = async () => {
      for (let agent; (agent = waiting.shift());) {
        try {
          let found = await scan(query, range, only([agent]));
          // ccusage leaves OpenCode turns that Claude already counted to Claude, so its
          // figures need both. Alone, it only shows whether OpenCode is used here.
          if (agent === 'opencode' && found.sources.length) found = await scan(query, range, only(['claude', agent]));
          sources.push(...found.sources.filter(source => source.agent === agent));
          errors.push(...found.errors.filter(error => error.agent === agent));
        } catch ({ message, unreadable }) {
          errors.push({ agent, unreadable, message: unreadable && message.startsWith('ccusage process failed') ? 'Source files could not be read' : message });
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, work));
    // Not one scan that works points at ccusage itself, not at one agent.
    if (errors.length === combined.length) throw cause;
    return { sources, errors, totals: sum(sources.flatMap(source => source.daily)) };
  } finally {
    try { rmSync(empty, { recursive: true, force: true }); } catch { /* An empty folder in Temp must not cost a finished scan. */ }
  }
}

const hasData = ({ env, folder }) => Boolean(process.env[env]?.trim()) || existsSync(join(homedir(), folder));

// One agent that only the newer release reads. A failure here never changes the result of the others.
// It is worth reporting as soon as the agent is known to be used on this computer.
async function scanNewer({ id, ...agent }, { range, query, getVersion, present }) {
  const newer = true;
  let found = false, logs = 0;
  const read = async (report, rows) => {
    const { json, hasDiagnostics, damagedLogs } = await query([id, report], range, { newer });
    found ||= hasDiagnostics || json[rows]?.length > 0;
    // Damage is there to stay, so refusing the rest because of it would stop this agent for good.
    if (hasDiagnostics && !damagedLogs) throw withheld();
    logs = Math.max(logs, damagedLogs ?? 0);
    return json;
  };
  try {
    if (await getVersion({ newer }) !== NEWER_CCUSAGE_VERSION) throw untested();
    const source = normalizeFocused(id, await read('daily', 'daily'), await read('session', 'sessions'));
    let damaged;
    if (logs) {
      const { hasDiagnostics, onlyUnfinished } = await query([id, 'daily', '--debug'], range, { newer });
      damaged = { logs, unfinished: onlyUnfinished || !hasDiagnostics }; // Without a warning, the write was completed meanwhile.
    }
    if (!source && damaged?.unfinished === false) throw withheld();
    // The two reports are separate loads, so a session in use can advance between them.
    if (source && !range.since && !range.until) assertEqual(sum(source.sessions), sum(source.daily), 'Lifetime session/day total');
    return { ...source, ...(damaged && { damaged }) };
  } catch (error) { throw Object.assign(error, { found: !error.aborted && (found || present(agent)) }); }
}

export async function capture({ range = {}, query: ask = runJson, getVersion = version, present = hasData, timezone } = {}) {
  const query = (args, range, options) => ask(args, range, { ...options, timezone });
  const installedVersion = await getVersion();
  if (installedVersion !== CCUSAGE_VERSION) throw untested();
  const { sources, errors, totals } = await scan(query, range).catch(error => {
    if (!error.unreadable) throw error;
    return scanSeparately(query, range, error);
  });
  const unusable = new Set(errors.map(error => error.agent));
  for (const source of sources) {
    if (unusable.has(source.agent)) continue;
    try {
      if (!range.since && !range.until) {
        const sessions = sum(source.sessions), days = sum(source.daily);
        // ccusage leaves OpenCode turns that ran in Claude Code to Claude, matched by day in the daily
        // section but by session in the other. A turn that passes midnight then stays in the days alone.
        if (source.agent !== 'opencode' || SOURCE_FIELDS.some(field => days[field] < sessions[field])) assertEqual(sessions, days, 'Lifetime session/day total');
      }
      if (source.agent === 'codex') {
        const { json, hasDiagnostics: diagnostics } = await query(['codex', 'daily'], range);
        if (diagnostics) throw new Error('Codex reported diagnostics');
        enrichCodex(source, json);
      }
      if (source.agent === 'hermes') {
        for (const day of source.daily) {
          const { json, hasDiagnostics: diagnostics } = await query(['hermes', 'session'], { since: day.date, until: day.date });
          if (diagnostics) throw new Error('Hermes reported diagnostics');
          enrichHermesDay(source, day.date, json);
        }
      }
    } catch (error) { errors.push({ agent: source.agent, message: error.message }); }
  }
  const damagedOnly = [];
  for (const agent of AGENTS.filter(agent => agent.newer)) {
    const attempt = () => scanNewer(agent, { range, query, getVersion, present });
    try {
      const source = await attempt().catch(error => { if (!error.message.endsWith('does not reconcile')) throw error; return attempt(); });
      if (source.agent) sources.push(source); else if (source.damaged) damagedOnly.push(agent.id);
    } catch ({ message, found }) { errors.push({ agent: agent.id, newer: true, found, message }); }
  }
  // The totals cover the combined report only.
  return { sources, errors, damagedOnly, version: installedVersion, sourceTotals: totals };
}

// Usage is filed under the days of the computer's time zone. When that has changed, everything is read again in the new
// zone and replaced at once, unless something saved would be lost. Returns why the calendar stays as it is, if it has to.
// Call this after a normal collection, which keeps whatever vanished or changed its model since the one before.
async function followTimezone(store, options, importOptions, failed) {
  const timezone = localTimezone();
  if (!timezone || timezone === store.timezone) return;
  if (store.sharesDays(timezone)) { store.setMeta('timezone', timezone); return; }
  if (store.hasOwnHistory()) return 'history';
  if (store.agents.some(agent => failed.has(agent))) return 'source';
  // Every attempt is a second full scan. A session in use can spoil one, so allow a few until the next start.
  if (store.attempts?.timezone !== timezone) store.attempts = { timezone, left: 3 };
  const { attempts } = store;
  if (!attempts.left) return attempts.issue;
  attempts.left--;
  return attempts.issue = await changeOver(store, timezone, options, importOptions);
}

async function changeOver(store, timezone, options, importOptions) {
  let report;
  try { report = await capture({ ...options, timezone }); } catch { return 'source'; }
  const spoiled = new Set(report.errors.map(error => error.agent));
  if (store.agents.some(agent => spoiled.has(agent))) return 'source';
  if (!store.changeTimezone(timezone, report.sources.filter(source => !spoiled.has(source.agent)), importOptions)) return 'history';
}

export function collect(store, options = {}) {
  if (store.collecting) return store.collecting;
  const task = (async () => {
    const previous = store.health();
    const now = new Date().toISOString();
    store.setMeta('health', { ...previous, status: 'collecting', lastAttempt: now, message: 'Reading local ccusage data' });
    try {
      const { timezone } = store;
      let snapshot = await capture({ ...options, timezone });
      // Active sessions can advance between ccusage's independent loads. Retry once, never blend snapshots.
      if (snapshot.errors.some(error => !error.unreadable && !error.newer)) snapshot = await capture({ ...options, timezone });
      const recoverHistory = !options.range?.since && !options.range?.until;
      const importOptions = { ...options, timezone, captureStartedAt: now, recoverHistory };
      const known = new Set(store.sources().map(source => source.agent));
      const reported = new Set(snapshot.sources.map(source => source.agent));
      const failed = new Map();
      for (const { agent, message, unreadable, found } of snapshot.errors) {
        // Unreadable files prove an agent is here, even before its first import. A timeout does not.
        if (unreadable || found || known.has(agent) || reported.has(agent)) failed.set(agent, message);
      }
      let successes = 0;
      let partial = false;
      const save = source => {
        // What a damaged log held cannot be read again, so it is kept even when lower usage is accepted.
        const gaps = store.importSource(source, source.damaged ? { ...importOptions, acceptDecreases: false } : importOptions);
        if (gaps || source.damaged?.unfinished === false) partial = true;
        successes++;
      };
      for (const source of snapshot.sources) {
        if (failed.has(source.agent)) continue;
        try { save(source); } catch (error) { failed.set(source.agent, error.message); }
      }
      for (const agent of known) {
        if (reported.has(agent) || failed.has(agent)) continue;
        if (options.acceptDecreases && !snapshot.damagedOnly.includes(agent)) {
          store.importSource({ agent, daily: [], models: [], sessions: [] }, importOptions);
          store.sourceStatus(agent, 'empty', 'Source absence explicitly accepted');
          continue;
        }
        // Removed, emptied, or a database that ccusage skipped in silence. Saved usage stays,
        // without claiming a successful collection.
        if (hasOwnHistoryRules(agent)) failed.set(agent, 'Previously detected source absent; previous data retained');
        else if (!store.dropUnused(agent)) store.sourceStatus(agent, 'absent', 'No records returned; previous data retained');
      }
      for (const [agent, message] of failed) store.sourceStatus(agent, 'error', message);
      if (recoverHistory) store.timezoneIssue = await followTimezone(store, options, importOptions, failed);
      store.setMeta('health', { status: failed.size || partial ? 'warning' : snapshot.sources.length ? 'ok' : 'empty',
        lastAttempt: now, lastSuccess: successes ? new Date().toISOString() : previous.lastSuccess,
        version: snapshot.version,
        message: failed.size ? '部分来源采集失败，已保留上次记录。' : partial ? '已更新可核实的用量，部分历史待核对。' : snapshot.sources.length ? '本地用量已核对。' : '尚未检测到本机用量。' });
    } catch (error) {
      for (const source of store.sources()) store.sourceStatus(source.agent, 'error', 'Collection failed; previous snapshot retained');
      store.setMeta('health', { status: 'error', lastAttempt: now, lastSuccess: previous.lastSuccess, version: previous.version,
        message: error.message });
    }
    return store.health();
  })();
  store.collecting = task;
  const finished = () => { store.collecting = null; };
  void task.then(finished, finished);
  return task;
}
