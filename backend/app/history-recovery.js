import { agentInfo } from './agents.js';
import { assertEqual, dateIn, metrics, sum, TOKEN_FIELDS, validDate } from './metrics.js';

const tokens = [...TOKEN_FIELDS, 'totalTokens'];
const dateOf = row => row.date;
const idOf = row => row.id;
const modelKey = row => JSON.stringify([row.date, row.model]);
const index = (rows, key) => new Map(rows.map(row => [key(row), row]));
const fingerprint = row => JSON.stringify([...tokens.map(field => row[field]), row.agent === 'hermes' ? [] : [...row.models].sort()]);

function keepsTokens(previous, current) {
  return current && tokens.every(field => previous[field] === null
    || (Number.isSafeInteger(current[field]) && current[field] >= previous[field]));
}

function covers(previous, current, key) {
  const byKey = index(current, key);
  return previous.every(row => keepsTokens(row, byKey.get(key(row))));
}

function groupedMetrics(rows, key) {
  const grouped = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(row);
  }
  return new Map([...grouped].map(([id, members]) => [id, sum(members)]));
}

function assertGroups(grouped, rows, key, label) {
  if (grouped.size !== rows.length) throw new Error(label);
  for (const row of rows) {
    const total = grouped.get(key(row));
    if (!total) throw new Error(label);
    assertEqual(total, row, label);
  }
}

function recoverClosedDays(previous, current, missing, possibleCopies, timezone) {
  // Keep the complete older side of the boundary and only advance days beyond it.
  const lastEvents = missing.map(row => Date.parse(row.lastActivity));
  if (possibleCopies.length || !lastEvents.every(Number.isFinite)) return null;
  const end = missing.length ? dateIn(timezone, new Date(Math.max(...lastEvents))) : '';
  const older = row => row.date <= end;
  const previousDays = previous.daily.filter(older);
  const previousModels = previous.models.filter(older);
  const reportedDays = current.daily.filter(older);
  const reportedModels = current.models.filter(older);
  if (!covers(reportedDays, previousDays, dateOf) || !covers(reportedModels, previousModels, modelKey)) return null;
  const reportedDayKeys = index(reportedDays, dateOf), reportedModelKeys = index(reportedModels, modelKey);
  const dates = new Set([
    ...previousDays.filter(row => !keepsTokens(row, reportedDayKeys.get(row.date))).map(dateOf),
    ...previousModels.filter(row => !keepsTokens(row, reportedModelKeys.get(modelKey(row)))).map(dateOf),
  ]);
  return {
    daily: [...previousDays, ...current.daily.filter(row => !older(row))],
    models: [...previousModels, ...current.models.filter(row => !older(row))],
    dates,
  };
}

export const CODEX_ROLLOUT_ID = /^(\d{4}\/\d{2}\/\d{2}\/)?(rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12})$/;

// The UUIDv7 millisecond timestamp (RFC 9562 §5.7) is an independent check on
// the filename date. The filename alone carries no timezone or event history.
function rolloutDay(row, timezone) {
  const match = CODEX_ROLLOUT_ID.exec(row.id);
  if (!match) return null;
  const [, directory, name] = match;
  const uuid = name.slice(-36), date = name.slice(8, 18);
  if (uuid[14] !== '7' || !/[89ab]/i.test(uuid[19]) || (directory && directory.slice(0, 10).replaceAll('/', '-') !== date)) return null;
  const created = Number.parseInt(uuid.slice(0, 13).replace('-', ''), 16);
  if (!(created <= Date.parse(row.lastActivity)) || dateIn(timezone, new Date(created)) !== date) return null;
  return date;
}

function singleCodexBucket(row, timezone) {
  if (row.models.length !== 1) return null;
  const date = rolloutDay(row, timezone);
  if (!date || date !== dateIn(timezone, new Date(row.lastActivity))) return null;
  return { ...row, date, model: row.models[0] };
}

function recoverCodex(previous, current, missing, newSessions, timezone) {
  if (!missing.length || !current.sessions.length) return null;
  // Archive moves already have the saved ID. Identical copies (even if
  // repriced) and plausible replacements that grew are not safe to add.
  const parts = [];
  for (const old of missing) {
    if (!CODEX_ROLLOUT_ID.test(old.id) || !Number.isFinite(Date.parse(old.lastActivity))) return null;
    const end = dateIn(timezone, new Date(old.lastActivity));
    for (const row of newSessions) {
      if (tokens.every(key => row[key] === old[key])) return null;
      if (!keepsTokens(old, row) || !old.models.some(model => row.models.includes(model))) continue;
      const start = rolloutDay(row, timezone);
      if (!start || start <= end) return null;
    }
    const part = singleCodexBucket(old, timezone);
    if (part) parts.push(part);
  }
  // Without a unique day and model, keep the old prefix only if the entire
  // difference reconciles to the missing sessions. Never guess a split.
  if (parts.length !== missing.length) return recoverClosedDays(previous, current, missing, [], timezone);

  const byModel = groupedMetrics(parts, modelKey);
  const prior = index(previous.models, modelKey);
  const reported = index(current.models, modelKey);
  // A newer file can replay old events. Require independent evidence for *all*
  // growth in each affected bucket. A later or multi-day ID cannot establish it.
  const saved = index(previous.sessions, idOf);
  const changes = new Map([...byModel.keys()].map(key => [key, { before: [], after: [] }]));
  for (const row of current.sessions) {
    const old = saved.get(row.id);
    if (old && tokens.every(key => old[key] === row[key]) && old.totalCost === row.totalCost) continue;
    const part = singleCodexBucket(row, timezone);
    if (!part) continue;
    const key = modelKey(part), change = changes.get(key);
    if (!change) continue;
    if (old) {
      const before = singleCodexBucket(old, timezone);
      if (!before || modelKey(before) !== key) return null;
      change.before.push(old);
    }
    change.after.push(row);
  }
  for (const [key, values] of byModel) {
    const bucket = prior.get(key);
    if (!keepsTokens(values, bucket) || values.totalCost > bucket.totalCost + 1e-6) return null;
    const live = reported.get(key), { before, after } = changes.get(key);
    assertEqual(sum([bucket, ...after]), sum([values, ...(live ? [live] : []), ...before]), 'Codex gap growth');
  }
  const daily = addRetainedUsage(previous.daily, current.daily, groupedMetrics(parts, dateOf), dateOf);
  const models = addRetainedUsage(previous.models, current.models, byModel, modelKey);
  const grouped = Map.groupBy(parts, modelKey);
  for (const row of models) {
    const key = modelKey(row);
    if (!grouped.has(key) || !reported.has(key)) continue;
    // Reasoning is metadata already included in output, never an extra token field.
    const counts = [reported.get(key), ...grouped.get(key)].map(r => r.reasoningOutputTokens);
    row.reasoningOutputTokens = counts.every(Number.isSafeInteger) ? counts.reduce((a, b) => a + b, 0) : null;
  }
  return { daily, models, dates: new Set(parts.map(dateOf)) };
}

// A later report can put an entire growing Hermes session under a different
// model. The date and session totals are known, the split by model is not.
export const unassigned = '未分配（模型变更）';
export function modelParts(session) {
  const base = session.modelBaseline;
  if (!base) return [{ ...session, date: session.startDate, model: session.models[0] }];
  const delta = metrics({
    ...Object.fromEntries(tokens.map(key => [key, session[key] - base[key]])),
    totalCost: session.totalCost - base.totalCost, pricingUncertain: true,
    unpricedModels: [unassigned], isFallback: session.isFallback,
  });
  return [base, { date: session.startDate, model: unassigned, ...delta }];
}

function verifyHermesMembership(snapshot) {
  if (snapshot.sessions.some(row => !validDate(row.startDate) || row.models?.length !== 1)) return false;
  assertGroups(groupedMetrics(snapshot.sessions, row => row.startDate), snapshot.daily, dateOf, 'Hermes session/day grouping');
  assertGroups(groupedMetrics(snapshot.sessions.flatMap(modelParts), modelKey), snapshot.models, modelKey, 'Hermes session/model grouping');
  return true;
}

function addRetainedUsage(previous, current, missing, key) {
  const rows = index(current, key);
  const prior = index(previous, key);
  for (const [id, saved] of missing) {
    const recent = rows.get(id);
    // When the whole bucket is missing, retain its exact original metadata too.
    rows.set(id, recent ? { ...recent, ...sum([recent, saved]) } : prior.get(id));
  }
  return [...rows.values()];
}

function switchedSession(saved, recent) {
  const reportedPricing = { model: recent.models[0], totalCost: recent.totalCost,
    unpricedModels: recent.unpricedModels, pricingUncertain: recent.pricingUncertain, isFallback: recent.isFallback };
  // A relabel alone gives no evidence for moving or repricing past usage.
  if (!saved.modelBaseline && tokens.every(key => saved[key] === recent[key])) {
    return { ...saved, reportedPricing, isFallback: saved.isFallback || saved.totalCost > 0 };
  }
  const modelBaseline = saved.modelBaseline ?? { date: saved.startDate, model: saved.models[0], ...metrics(saved) };
  // Missing pricing is not a refund. Only the known portion can be retained.
  if (recent.totalCost === 0 && modelBaseline.totalCost > 0 && recent.unpricedModels.includes(recent.models[0])) {
    return { ...recent, modelBaseline, reportedPricing, totalCost: modelBaseline.totalCost,
      pricingUncertain: true, isFallback: true };
  }
  return { ...recent, modelBaseline };
}

function recoverHermes(previous, current, missing, reportedSessions, newSessions, possibleCopies) {
  if (!verifyHermesMembership(previous) || !verifyHermesMembership(current)) return null;
  if (current.models.some(row => row.model === unassigned)) return null;
  const changes = new Map();
  for (const row of previous.sessions) {
    const recent = reportedSessions.get(row.id);
    if (!recent) continue;
    if (recent.startDate !== row.startDate) return null;
    if (row.modelBaseline || row.models[0] !== recent.models[0]) {
      changes.set(row.id, switchedSession(row, recent));
    }
  }
  const gapDays = new Set(missing.map(row => row.startDate));
  // A newly seen ID on a gap day could be a re-keyed copy. Keep that day's old cohort intact.
  const heldDays = new Set([...possibleCopies, ...newSessions.filter(row => gapDays.has(row.startDate))].map(row => row.startDate));
  const held = row => heldDays.has(row.date);
  const retained = missing.filter(row => !heldDays.has(row.startDate));
  const sessions = [...current.sessions.filter(row => !heldDays.has(row.startDate))
    .map(row => changes.get(row.id) ?? row),
    ...retained, ...previous.sessions.filter(row => heldDays.has(row.startDate))];
  const changed = new Set(sessions.filter(row => row.modelBaseline).map(row => row.startDate));
  const rebuild = new Set([...changes.values()].map(row => row.startDate));
  const daily = [...previous.daily.filter(held), ...addRetainedUsage(previous.daily, current.daily.filter(row => !held(row)),
    groupedMetrics(retained, row => row.startDate), dateOf)];
  const models = [...previous.models.filter(held), ...addRetainedUsage(previous.models, current.models.filter(row => !held(row) && !rebuild.has(row.date)),
    groupedMetrics(retained.filter(row => !rebuild.has(row.startDate)).flatMap(modelParts), modelKey), modelKey)];
  for (const date of rebuild) {
    if (heldDays.has(date)) continue;
    const parts = sessions.filter(row => row.startDate === date).flatMap(modelParts);
    for (const [model, totals] of groupedMetrics(parts, row => row.model)) {
      models.push({ agent: 'hermes', date, model, ...totals });
    }
    const i = daily.findIndex(row => row.date === date);
    const day = daily[i];
    const adjustment = [...changes.values()].filter(row => row.startDate === date && row.reportedPricing)
      .reduce((cost, row) => cost + (row.totalCost - row.reportedPricing.totalCost), 0);
    const totals = sum(parts);
    assertEqual(totals, { ...day, totalCost: day.totalCost + adjustment }, 'Hermes model change');
    daily[i] = { ...day, ...totals };
  }
  return { daily, models, sessions, dates: new Set([...gapDays, ...heldDays, ...changed]), modelChanges: changed.size };
}

// A covering new ID is evidence for validating aggregate growth only. It
// cannot establish identity. Keep the protected lifetime table untouched.
function canHoldClaudeSessions(reduced, newSessions, reportedSessions, timezone) {
  const used = new Set();
  return reduced.every(old => {
    const recent = reportedSessions.get(old.id);
    if (!(Date.parse(recent.lastActivity) > Date.parse(old.lastActivity))) return false;
    const matches = newSessions.filter(row => keepsTokens(old, row)
      && Date.parse(row.lastActivity) >= Date.parse(old.lastActivity)
      && dateIn(timezone, new Date(row.lastActivity)) === dateIn(timezone, new Date(old.lastActivity))
      && old.models.length === row.models.length && old.models.every(model => row.models.includes(model)));
    if (matches.length !== 1 || used.has(matches[0].id)) return false;
    used.add(matches[0].id);
    return true;
  });
}

export const clearedModel = '未分配（已清理会话）';
const amounts = [...TOKEN_FIELDS, 'extraTokens', 'totalCost'], counts = amounts.slice(0, -1);
const each = value => Object.fromEntries(amounts.map(field => [field, value(field)]));
const none = each(() => 0);
const amount = row => each(field => row?.[field] ?? 0);
const plus = (a, b) => each(field => a[field] + b[field]);
const minus = (a, b) => each(field => Math.max(0, a[field] - b[field]));
const common = (a, b) => each(field => Math.min(a[field], b[field]));
const total = list => list.reduce(plus, none);
const some = values => amounts.some(field => values[field] > 1e-9);
const same = (a, b, fields = amounts) => fields.every(field => Math.abs(a[field] - b[field]) < 1e-6);
const usage = (row, values) => metrics({ ...row, ...values, totalTokens: TOKEN_FIELDS.reduce((n, field) => n + values[field], values.extraTokens) });

// A report as one cell per day and model. Extra usage such as reasoning is often known
// only for the whole day, so every day keeps it in a cell without a model.
const cell = (date, model = '') => JSON.stringify([date, model]);
const dayOf = key => key.slice(2, 12);
const cells = ({ daily, models }, part = row => row) => new Map([
  ...models.map(row => [cell(row.date, row.model), { ...amount(part(row)), extraTokens: 0 }]),
  ...daily.map(row => [cell(row.date), { ...none, extraTokens: amount(part(row)).extraTokens }]),
]);

// The other agents report only what is still on disk. Clearing old logs, deleting a session and
// undoing part of one all remove usage that did happen. Saved history is therefore the new report
// plus everything that has vanished from it. Rows carry that part as `kept`, and a session that is
// gone altogether is `cleared`. Days before `through`, the day of the last collection, were complete.
export function keepVanished(previous, current, through = '', timezone) {
  const { redates, byStart } = agentInfo(current.agent) ?? {};
  const before = cells(previous), kept = cells(previous, row => row.kept), now = cells(current);
  const keys = [...new Set([...before.keys(), ...now.keys()])].sort();
  const at = (map, key) => map.get(key) ?? none;
  const keep = (key, values) => kept.set(key, plus(at(kept, key), values));
  const expected = new Map(keys.map(key => [key, minus(at(before, key), at(kept, key))])); // The last report.
  const growth = key => minus(at(now, key), expected.get(key));

  const reported = index(current.sessions, idOf), sessions = new Map(reported), lost = [];
  const hold = (recent, row, values) => some(values) && sessions.set(row.id, { ...recent, ...sum([recent, usage(row, values)]),
    models: [...new Set([...recent.models, ...row.models])].sort(), pricingParts: undefined, kept: values });
  let returned = none, unsettled = byStart || redates; // Whether a day before `through` can still have changed.
  for (const row of previous.sessions) {
    const recent = reported.get(row.id), all = amount(row), undone = amount(row.kept), last = minus(all, undone);
    if (!recent && row.cleared) sessions.set(row.id, row);
    else if (!recent) lost.push({ row, held: undone, values: last });
    else {
      const held = same(all, amount(recent)) ? none : undone;
      // A lower price for the same tokens is not missing usage.
      const values = counts.some(field => last[field] > recent[field]) ? minus(last, amount(recent)) : none;
      // While a session is cleared, all of it is kept, so anything it lost meanwhile is too.
      returned = plus(returned, row.cleared ? minus(all, plus(held, values)) : minus(undone, held));
      unsettled ||= row.cleared && counts.some(field => recent[field] > last[field]);
      if (row.cleared || !some(values)) hold(recent, row, plus(held, values));
      else lost.push({ row, recent, held, values });
    }
  }
  // Stop keeping what the report contains again: first in cells that grew, then on days that grew.
  // Any rest came back under another day, or a loss in the same cell hid it and belongs there now.
  const perDay = map => { const days = new Map(); for (const key of keys) days.set(dayOf(key), plus(at(days, dayOf(key)), at(map, key))); return days; };
  const was = perDay(expected), is = perDay(now), released = new Map();
  for (const level of ['cell', 'day', 'other']) for (const key of level === 'other' ? keys.toReversed() : keys) {
    if (!some(returned)) break;
    const day = dayOf(key), limit = level === 'cell' ? growth(key) : level === 'day' ? minus(is.get(day), was.get(day)) : returned;
    const part = common(common(returned, at(kept, key)), limit);
    if (!some(part)) continue;
    returned = minus(returned, part);
    kept.set(key, minus(at(kept, key), part));
    if (level === 'other') released.set(key, part); else was.set(day, plus(was.get(day), part));
    if (level === 'cell') expected.set(key, plus(expected.get(key), part));
  }

  // Records carry their own dates, so a day that shrank proves a loss, even where the same session
  // grew since. A model that shrank does not, because a session can change its model. If usage can
  // have moved to another day, keep no more than the sessions have lost.
  const gaps = new Map(keys.map(key => [key, minus(expected.get(key), at(now, key))]).filter(([, gap]) => some(gap)));
  const gapsOn = Map.groupBy(gaps.keys(), dayOf), gone = total(lost.map(item => item.values));
  const days = [...was].map(([date, values]) => ({ date, net: minus(values, is.get(date)), grew: some({ ...minus(is.get(date), values), totalCost: 0 }) }));
  const late = days.some(day => day.date < through && day.grew), spare = minus(total(days.map(day => day.net)), gone);
  const moved = redates || late || previous.sessions.some(row => reported.has(row.id) && same(minus(amount(row), amount(row.kept)), spare, counts));
  const take = (key, limit) => {
    const part = common(gaps.get(key), limit);
    gaps.set(key, minus(gaps.get(key), part));
    keep(key, part);
    return part;
  };
  // Start with days that lost exactly what one session had, then the most recent.
  for (const day of days) day.whole = lost.some(item => same(item.values, day.net, counts));
  days.sort((a, b) => b.whole - a.whole || b.date.localeCompare(a.date));
  let unseen = gone;
  for (let { date, net } of days) for (const key of gapsOn.get(date) ?? []) {
    const lower = !some({ ...common(gaps.get(key), net), totalCost: 0 }); // A lower price alone is no loss.
    const part = take(key, moved || lower ? common(net, unseen) : net);
    net = minus(net, part);
    unseen = minus(unseen, part);
  }

  // The rest was hidden by usage that came back, or by new usage on a day that was still growing.
  // Otherwise it is counted under another session now, such as a copy of the deleted one.
  for (const [key, values] of released) {
    const part = common(unseen, values);
    unseen = minus(unseen, part);
    keep(key, part);
  }
  if (some(unseen)) {
    // The same usage under a new ID is the same session.
    const known = new Set(previous.sessions.map(idOf)), mark = values => amounts.map(field => values[field].toFixed(6)).join();
    const renamed = Map.groupBy(current.sessions.filter(row => !known.has(row.id)), row => mark(amount(row)));
    for (const item of lost) if (!item.recent && same(common(item.values, unseen), item.values) && renamed.get(mark(item.values))?.pop()) {
      unseen = minus(unseen, item.values);
      item.values = none;
    }
    const saved = previous.daily.map(dateOf).sort().reverse();
    unsettled ||= late;
    for (const item of lost) item.open = unsettled || (item.row.lastActivity ? dateIn(timezone, new Date(item.row.lastActivity)) : saved[0]) >= through;
    const open = lost.filter(item => item.open), names = new Set(open.flatMap(item => item.row.models));
    const recent = list => list.sort().reverse(), dates = test => recent(days.filter(test).map(dateOf));
    const places = unsettled ? [...recent([...released.keys()].map(dayOf)), ...dates(day => some(day.net)), ...dates(day => day.grew), ...recent([...gapsOn.keys()])]
      : saved.filter(date => through && date >= through);
    let hidden = common(unseen, total(open.map(item => item.values)));
    for (const date of new Set([...places, saved[0]])) {
      if (!some(hidden)) break;
      const left = hidden;
      for (const key of gapsOn.get(date) ?? []) hidden = minus(hidden, take(key, hidden));
      // No more than that day had.
      const part = common(hidden, total(keys.filter(key => dayOf(key) === date).map(key => common(expected.get(key), at(now, key)))));
      keep(cell(date, names.size === 1 ? [...names][0] : clearedModel), { ...part, extraTokens: 0 });
      keep(cell(date), { ...none, extraTokens: part.extraTokens });
      hidden = minus(hidden, part);
      unseen = minus(unseen, minus(left, hidden));
    }
    for (const item of lost.sort((a, b) => a.open - b.open)) {
      const part = common(unseen, item.values);
      unseen = minus(unseen, part);
      item.values = minus(item.values, part);
    }
  }
  for (const { row, recent, held, values } of lost) {
    const rest = plus(held, values);
    if (recent) hold(recent, row, rest);
    else if (some(rest)) sessions.set(row.id, { ...row, ...usage(row, rest), kept: some(held) ? held : undefined, cleared: true });
  }
  const held = Map.groupBy([...kept.keys()].filter(key => some(kept.get(key))), dayOf);
  return held.size ? { ...addKept(previous, current, now, kept, held, lost), sessions: [...sessions.values()], keptDays: held.size } : current;
}

function addKept(previous, current, now, kept, held, lost) {
  const daily = current.daily.filter(row => !held.has(row.date)), models = current.models.filter(row => !held.has(row.date));
  const reported = index(current.models, modelKey), saved = index(previous.models, modelKey);
  for (const [date, keys] of held) {
    const namesOn = rows => rows.filter(row => row.date === date).map(row => row.model);
    const names = new Set([...namesOn(current.models), ...keys.map(key => JSON.parse(key)[1]).filter(Boolean)]);
    if (!names.size) for (const name of namesOn(previous.models)) names.add(name);
    const keptExtra = kept.get(cell(date))?.extraTokens ?? 0, extraTokens = keptExtra + (now.get(cell(date))?.extraTokens ?? 0);
    const rows = [...names].map(model => {
      const key = cell(date, model), part = kept.get(key) ?? none, holds = some(part);
      const known = [reported.get(key), ...(holds ? saved.has(key) ? [saved.get(key)] : lost.map(item => item.row) : [])].filter(Boolean);
      const row = { ...usage({ unpricedModels: known.flatMap(row => row.unpricedModels), pricingUncertain: known.some(row => row.pricingUncertain),
        isFallback: known.some(row => row.isFallback) }, { ...plus(now.get(key) ?? none, part), extraTokens: names.size === 1 ? extraTokens : 0 }) };
      return { agent: current.agent, date, model, ...(names.size > 1 && extraTokens ? metrics({ ...row, totalTokens: null }) : row), ...(holds && { kept: part }) };
    });
    models.push(...rows);
    daily.push({ date, agent: current.agent, ...usage({ ...sum(rows) }, { ...total(rows.map(amount)), extraTokens }), ...(keptExtra && { kept: { extraTokens: keptExtra } }) });
  }
  return { daily, models };
}

// A partial import still requires internally consistent, full-history source reports.
export function recoverIncompleteHistory(previous, current, timezone) {
  const reportedSessions = index(current.sessions, idOf);
  const missing = previous.sessions.filter(row => !reportedSessions.has(row.id));
  const availableSessions = [...current.sessions, ...missing];
  try {
    const previousIds = index(previous.sessions, idOf);
    const newSessions = current.sessions.filter(row => !previousIds.has(row.id));
    const reduced = previous.sessions.filter(row => reportedSessions.has(row.id) && !keepsTokens(row, reportedSessions.get(row.id)));
    if (reduced.length && (current.agent !== 'claude' || previous.underReview || !canHoldClaudeSessions(reduced, newSessions, reportedSessions, timezone))) return null;
    const missingFingerprints = new Set(missing.map(fingerprint));
    const possibleCopies = newSessions.filter(row => missingFingerprints.has(fingerprint(row)));
    for (const snapshot of [previous, current]) {
      assertEqual(sum(snapshot.sessions), sum(snapshot.daily), 'History reconciliation');
      assertGroups(groupedMetrics(snapshot.models, dateOf), snapshot.daily, dateOf, 'History model reconciliation');
    }
    let recovered;
    if (current.agent === 'codex') recovered = recoverCodex(previous, current, missing, newSessions, timezone);
    else if (current.agent === 'hermes') recovered = recoverHermes(previous, current, missing, reportedSessions, newSessions, possibleCopies);
    else if (current.agent === 'claude') recovered = recoverClosedDays(previous, current, missing, possibleCopies, timezone);
    if (!recovered || !covers(previous.daily, recovered.daily, dateOf) || !covers(previous.models, recovered.models, modelKey)) return null;
    const sessions = recovered.sessions ?? availableSessions;
    assertEqual(sum(sessions), sum(recovered.daily), 'Recovered session/day reconciliation');
    assertGroups(groupedMetrics(recovered.models, dateOf), recovered.daily, dateOf, 'Recovered model reconciliation');
    const sessionHold = !covers(previous.protectedSessions ?? previous.sessions, sessions, idOf);
    if (sessionHold && current.agent !== 'claude') return null;
    if (current.agent === 'hermes' && !recovered.dates.size) {
      return { daily: recovered.daily, models: recovered.models, sessions };
    }
    return { daily: recovered.daily, models: recovered.models, sessions,
      historyGaps: { days: [...recovered.dates].sort(), sessions: missing.length,
        // All missing Codex sessions were retained exactly once. Do not infer this
        // from daily differences: new usage can hide a loss on the same day.
        ...(current.agent === 'codex' && { retainedTokens: sum(missing).totalTokens }),
        ...(sessionHold && { sessionHold }), ...(recovered.modelChanges && { modelChanges: recovered.modelChanges }) } };
  } catch {
    return null;
  }
}
