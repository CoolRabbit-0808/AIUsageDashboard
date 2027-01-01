import { createHash } from 'node:crypto';
import { agentInfo, COLLECTOR, NEWER_CCUSAGE_VERSION, sortAgents } from './agents.js';
import { CCUSAGE_VERSION } from './ccusage_client.js';
import { sum, validDate } from './metrics.js';

export const detailAgents = health => health.sources.length ? sortAgents(health.sources.map(source => source.agent)) : [COLLECTOR];

const labels = {
  pending: '等待首次采集', collecting: '采集中', ok: '采集正常',
  missing: '未检测到来源', stale: '快照待更新', error: '采集异常', partial: '已同步 · 历史待核对', absent: '未再读到记录',
};
const reasons = {
  absent: '本次采集未找到以前检测到的本机来源，已有记录会保留。',
  'no-records': '本次没有读到任何记录。该工具可能已卸载或清空，也可能暂时无法读取。已有记录会保留。',
  decreased: '本次报告中的用量减少或记录消失。为防止历史数据丢失，应用保留上次成功快照。',
  'history-gap': '已保留旧记录并同步可核实的用量。',
  kept: '看板保留了该工具不再报告的用量，例如被清理、删除或撤销的会话。',
  unfinished: '有日志的末尾没有写完，通常是工具意外退出造成的。没写完的部分未计入，其余用量已更新。',
  damaged: '有日志含无法读取的内容，可能已损坏，也可能是采集器还不支持的新格式。其余用量已更新，合计可能偏少。',
  timeout: '本机采集超时，应用未采用这次结果。',
  process: '本机采集程序无法启动或运行失败。',
  runtime: '这台电脑缺少微软 Visual C++ 运行库，采集程序无法启动。请安装微软官方的 x64 版后重新启动本程序，下载地址 https://aka.ms/vc14/vc_redist.x64.exe 。',
  unreadable: '采集器无法读取该来源的文件，已有记录会保留，其他来源不受影响。',
  version: '本机采集器版本没有通过验证。',
  format: '采集报告格式不符合预期，应用未采用这次结果。',
  reported: '采集器报告了读取问题，应用未采用这次结果。',
  reconcile: '采集报告未通过用量一致性检查，已有记录会保留。',
  missing: '尚未检测到本机可采集的用量记录。',
  stale: '该来源超过 15 分钟没有成功采集，已有记录可能滞后。',
  clock: '保存的成功时间晚于当前时间，请核对系统时钟。',
  unknown: '本次采集没有产生可用结果，无法确认更具体的原因。',
};

function classify(message) {
  // Match only known categories. Never include the supplied message in a diagnostic.
  if (typeof message !== 'string') return 'unknown';
  if (message === 'Previously detected source absent; previous data retained') return 'absent';
  if (/^Source (?:usage|sessions) decreased or disappeared; previous snapshot retained\./.test(message)) return 'decreased';
  if (message === 'ccusage command timed out') return 'timeout';
  if (message === 'Source files could not be read') return 'unreadable';
  if (message === 'Microsoft Visual C++ runtime missing') return 'runtime';
  if (/^ccusage (?:process failed|executable not found)\b/.test(message) || /^CCUSAGE_(?:NEWER_)?BINARY must be /.test(message)) return 'process';
  if (/^Untested ccusage version;/.test(message)) return 'version';
  if (/^(?:ccusage returned malformed JSON|ccusage JSON root changed|(?:Unified ccusage|Focused (?:Codex daily|Hermes session|ccusage)) schema changed)$/.test(message)) return 'format';
  if (/^(?:ccusage|Codex|Hermes) reported diagnostics\b/.test(message)) return 'reported';
  if (/^Lifetime session\/day total:/.test(message) || /\bdo(?:es)? not reconcile$/.test(message)
    || /^(Calendar|Codex|Hermes) .*changed during collection$/.test(message)) return 'reconcile';
  if (/^(?:Duplicate|Missing|Invalid|Raw tokens below)\b/.test(message)) return 'format';
  return 'unknown';
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  const canonical = value.includes('.') ? value : value.replace('Z', '.000Z');
  return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? canonical : null;
}

export function sourceDetail(health, agent, now = Date.now()) {
  const source = health.sources.find(row => row.agent === agent);
  if (!source && !agentInfo(agent) && agent !== COLLECTOR) throw new Error('Unsupported source');
  const lastSuccess = timestamp(source?.lastSuccess);
  const lastAttempt = timestamp(health.lastAttempt);
  const savedGaps = source?.historyGaps;
  const gapDays = Array.isArray(savedGaps?.days) ? savedGaps.days.filter(validDate) : [];
  const gaps = Number.isSafeInteger(savedGaps?.sessions) && savedGaps.sessions > 0
    ? ` 来源未返回 ${savedGaps.sessions} 条已保存会话。` : '';
  const dates = gapDays.length ? `待核对日期共 ${gapDays.length} 天（${gapDays.slice(0, 4).join('、')}${gapDays.length > 4 ? '等' : ''}）。` : '';
  const keptDays = Number.isSafeInteger(source?.keptDays) && source.keptDays > 0 ? source.keptDays : 0;
  const damage = Number.isSafeInteger(source?.damaged?.logs) ? source.damaged.unfinished === true ? 'unfinished' : 'damaged' : null;
  let status = 'pending';
  let reasonCode = null;
  const failed = source && ['error', 'warning'].includes(source.status);
  const age = lastSuccess ? now - Date.parse(lastSuccess) : null;
  if (health.collecting) {
    status = 'collecting';
  } else if (failed || health.status === 'error') {
    status = 'error';
    const useGlobal = !source?.message || source.message === 'Collection failed; previous snapshot retained';
    reasonCode = classify(useGlobal ? health.message : source.message);
  } else if (source?.status === 'absent') {
    status = 'absent';
    reasonCode = 'no-records';
  } else if (age !== null && age < 0) {
    status = 'stale';
    reasonCode = 'clock';
  } else if (source?.status === 'stale' || (age !== null && age > 15 * 60_000 && ['ok', 'partial'].includes(source?.status))) {
    status = 'stale';
    reasonCode = 'stale';
  } else if (lastSuccess && source?.status === 'partial') {
    status = 'partial';
    reasonCode = damage && !savedGaps ? damage : 'history-gap';
  } else if (lastSuccess && source?.status === 'ok') {
    status = 'ok';
    reasonCode = keptDays ? 'kept' : damage;
  } else if (lastAttempt) {
    status = 'missing';
    reasonCode = 'missing';
  }

  const notes = [
    savedGaps?.sessionHold === true ? 'Claude 的部分会话累计量变小。日用量和模型合计已核对，会话列表单独显示本次核对结果，原记录保留。' : '',
    Number.isSafeInteger(savedGaps?.modelChanges) && savedGaps.modelChanges > 0 ? 'Hermes 会话的模型名称发生变化。保留原归属，新增量列入「未分配（模型变更）」。' : '',
  ].join('');
  const extras = { kept: `涉及 ${keptDays} 天。`, [damage]: `涉及 ${source?.damaged?.logs} 份日志${damage === 'damaged' && source.damaged.logs > 5 ? '，份数较多，无法逐一确认原因' : ''}。` };
  // A source can keep usage and have a damaged log at the same time.
  const causes = ['kept', 'unfinished', 'damaged'].includes(reasonCode) ? [keptDays && 'kept', damage].filter(Boolean) : [reasonCode];
  const reason = reasonCode ? causes.map(code => reasons[code] + (extras[code] ?? '')).join('')
    + (reasonCode === 'history-gap' ? notes + gaps + dates : savedGaps ? '上次保留的历史仍待核对。' : '') : null;
  const pinned = agentInfo(agent)?.newer ? NEWER_CCUSAGE_VERSION : CCUSAGE_VERSION;
  const summary = reason ? [
    'AI Usage Dashboard · 脱敏来源诊断',
    '来源: ' + agent,
    '状态: ' + labels[status],
    '原因: ' + causes.map(code => `${reasons[code]}${extras[code] ?? ''} [${code}]`).join(' '),
    (status === 'partial' ? '最近核对 (UTC): ' : '上次成功采集 (UTC): ') + (lastSuccess ?? '无'),
    '看板最近尝试 (UTC): ' + (lastAttempt ?? '无'),
    '看板时区: ' + health.timezone,
    '最近验证的 ccusage 版本: ' + (health.version === CCUSAGE_VERSION ? pinned : '无'),
  ].join('\n') : null;
  const summaryId = summary ? createHash('sha256').update(summary).digest('hex') : null;
  return { agent, status, label: labels[status], lastSuccess, reasonCode, reason, summary, summaryId };
}

export function confirmSourceSummary(health, agent, summaryId, now) {
  const detail = sourceDetail(health, agent, now);
  if (!detail.summary || detail.summaryId !== summaryId) throw new Error('Source diagnostic changed');
  return detail.summary;
}

const retryableReasons = new Set(['timeout', 'reported', 'reconcile']);
const codexBlocked = row => row.agent === 'codex' && row.status === 'error' && ['decreased', 'absent'].includes(row.reasonCode);
const codexGaps = health => health.sources.find(row => row.agent === 'codex')?.historyGaps;
const codexTotal = store => sum(store.saved('daily_agents', 'codex')).totalTokens;

// Compare the committed lifetime totals across the whole job, including its retry.
// A failed attempt can still carry an old gap in source_state. Never report that
// as a repair performed by this check or include usage in the clipboard summary.
function codexHistory(store, row, health, baseline, hadGap) {
  if (codexBlocked(row)) return { outcome: 'protected' };
  if (row.status !== 'ok' && row.status !== 'partial') return;
  const addedTokens = codexTotal(store) - baseline;
  if (!Number.isSafeInteger(addedTokens) || addedTokens < 0) return;
  if (row.status === 'ok') return { outcome: hadGap ? 'restored' : 'verified', addedTokens };
  const kept = codexGaps(health)?.retainedTokens;
  if (Number.isSafeInteger(kept) && kept >= 0) return { outcome: 'retained', retainedTokens: kept, addedTokens };
}

export async function checkSources(store, refresh, progress = () => {}) {
  let initial, baseline;
  try {
    if (store.db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') return { status: 'database-error' };
    initial = store.health();
    baseline = codexTotal(store);
  } catch {
    return { status: 'database-error' };
  }
  const details = health => detailAgents(health).map(agent => sourceDetail({ ...health, collecting: false }, agent));
  const before = details(initial);
  progress(codexGaps(initial) || before.some(codexBlocked) ? 'checking-history' : 'collecting');
  // Both windows use the normal full, guarded import. Re-read an unresolved
  // Codex loss once in case a rollout was moving. Never accept a decrease.
  let health = await refresh();
  const first = details(health);
  const hadGap = Boolean(codexGaps(initial) || codexGaps(health));
  const retryHistory = first.some(codexBlocked);
  const retried = retryHistory || first.some(source => retryableReasons.has(source.reasonCode));
  if (retried) {
    progress(retryHistory ? 'retrying-history' : 'retrying');
    health = await refresh();
  }
  const sources = details(health).map(row => {
    const { agent, status, label, reason, reasonCode, lastSuccess } = row;
    const history = agent === 'codex' && codexHistory(store, row, health, baseline, hadGap);
    const recovered = ['ok', 'partial'].includes(status) && [...before, ...first].some(source => [agent, COLLECTOR].includes(source.agent)
      && (['error', 'stale'].includes(source.status) || (status === 'ok' && source.status === 'partial')));
    return { agent, status, label, reason, reasonCode, lastSuccess, recovered, ...(history && { history }) };
  });
  return { status: 'complete', checkedAt: new Date().toISOString(), retried, sources };
}
