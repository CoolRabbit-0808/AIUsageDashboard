// Every agent the pinned ccusage releases can read, in display order. Shared with
// the interface, so keep this file free of Node imports.
// `env` is the official variable that moves an agent's data folder:
// https://github.com/ccusage/ccusage/blob/v20.0.50/docs/guide/environment-variables.md
// `byStart` marks those that file all usage of a session under the day it began. Codebuff itself
// writes only the time of day: https://github.com/CodebuffAI/codebuff/blob/main/cli/src/utils/helpers.ts
// `redates` marks the adapters that can report the same usage under another day than before.
// Copilot dates an open session by its checkpoint and then by its shutdown, Antigravity can use
// the start of a conversation until a request has its own time, and Droid can fall back to the
// time its settings file changed.
// `newer` marks those read by the second pinned release. Moving every agent to 20.1 would also change
// how Hermes reasoning, forked Codex sessions and prices are counted, and shrink saved history.
// `folder` is their data folder in the home directory.
export const NEWER_CCUSAGE_VERSION = '20.1.3';
export const AGENTS = [
  { id: 'claude', name: 'Claude Code', mark: 'Cc', env: 'CLAUDE_CONFIG_DIR' },
  { id: 'codex', name: 'Codex', env: 'CODEX_HOME', note: '输出已含推理量。' },
  { id: 'hermes', name: 'Hermes', env: 'HERMES_HOME', byStart: true, note: '按会话开始日统计，原始总量另含推理。' },
  { id: 'gemini', name: 'Gemini CLI', mark: 'Ge', env: 'GEMINI_DATA_DIR' },
  { id: 'antigravity', name: 'Antigravity', mark: 'An', env: 'ANTIGRAVITY_DATA_DIR', redates: true },
  { id: 'copilot', name: 'Copilot CLI', mark: 'Co', env: 'COPILOT_HOME', redates: true, note: '默认在会话结束时才写入 Token 并计入当天，未结束的会话可能先只有费用。' },
  { id: 'opencode', name: 'OpenCode', mark: 'Oc', env: 'OPENCODE_DATA_DIR' },
  { id: 'cline', name: 'Cline', mark: 'Cl', env: 'CLINE_DATA_DIR' },
  { id: 'kilo', name: 'Kilo', mark: 'Kl', env: 'KILO_DATA_DIR' },
  { id: 'openclaw', name: 'OpenClaw', mark: 'Ow', env: 'OPENCLAW_DIR' },
  { id: 'goose', name: 'Goose', mark: 'Go', env: 'GOOSE_PATH_ROOT', byStart: true, note: '按会话创建日统计，来源不提供缓存用量。' },
  // Fixed upstream in 20.1.0. The report has no field from which to undo it here.
  { id: 'qwen', name: 'Qwen Code', mark: 'Qw', env: 'QWEN_DATA_DIR', overcounted: true,
    note: '当前采集器把缓存读取同时计入输入，推理量也可能重复，总量和费用偏高。' },
  { id: 'kimi', name: 'Kimi Code', mark: 'Km', env: 'KIMI_DATA_DIR' },
  { id: 'grok', name: 'Grok Build', mark: 'Gr', env: 'GROK_HOME' },
  { id: 'zcode', name: 'ZCode', mark: 'Zc', env: 'ZCODE_HOME' },
  { id: 'droid', name: 'Droid', mark: 'Dr', env: 'DROID_SESSIONS_DIR', redates: true, note: '来源只提供会话累计量，整个会话计入同一天。' },
  { id: 'amp', name: 'Amp', mark: 'Am', env: 'AMP_DATA_DIR' },
  { id: 'codebuff', name: 'Codebuff', mark: 'Cb', env: 'CODEBUFF_DATA_DIR', byStart: true, note: '按会话开始日统计，来源不记录每次用量的日期。' },
  { id: 'pi', name: 'Pi', mark: 'Pi', env: 'PI_AGENT_DIR' },
  // Each request carries its own time, and a fork reports only what follows the copied part:
  // https://github.com/ccusage/ccusage/blob/v20.1.3/rust/adapters/dsh/README.md
  { id: 'dsh', name: 'DeepSeek Harness', mark: 'Ds', env: 'DSH_HOME', folder: '.dsh', newer: true, note: '来源不记录生成会话标题的用量，因此未计入。' },
];

const byId = new Map(AGENTS.map((agent, order) => [agent.id, { ...agent, order }]));
export const agentInfo = id => byId.get(id);
// Stands in for the sources while none is known, so a failed or empty scan is still explained.
export const COLLECTOR = 'ccusage';
export const agentName = id => id === COLLECTOR ? '本机采集' : byId.get(id)?.name ?? id;
export const sortAgents = ids => [...new Set(ids)].sort((a, b) =>
  (byId.get(a)?.order ?? AGENTS.length) - (byId.get(b)?.order ?? AGENTS.length) || a.localeCompare(b));

// These have their own verified history rules and stay strict when they disappear.
export const hasOwnHistoryRules = id => id === 'claude' || id === 'codex' || id === 'hermes';
