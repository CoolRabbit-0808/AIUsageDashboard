// Synthetic local usage for every agent the pinned ccusage releases can read.
// Record shapes follow the adapters' own tests in the matching upstream tag:
// https://github.com/ccusage/ccusage/tree/v20.0.50/rust/adapters
// Nothing here comes from real logs.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

const first = { iso: '2026-11-10T02:00:00.000Z', date: '2026-11-10', id: 'a' };
const second = { iso: '2026-11-12T02:00:00.000Z', date: '2026-11-12', id: 'b' };
export const FIXTURE_DAYS = [first.date, second.date];

function put(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
}
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
function database(path, fill) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try { fill(db); } finally { db.close(); }
}

// Just enough protobuf to write one Antigravity generation record.
function varint(value) {
  const bytes = [];
  let rest = BigInt(value);
  while (rest >= 0x80n) { bytes.push(Number(rest & 0x7fn) | 0x80); rest >>= 7n; }
  return Buffer.from([...bytes, Number(rest)]);
}
const number = (field, value) => Buffer.concat([varint(field << 3), varint(value)]);
const bytes = (field, value) => Buffer.concat([varint(field << 3 | 2), varint(value.length), value]);
function antigravityRecord({ iso, id }) {
  const usage = Buffer.concat([number(2, 100), number(3, 25), number(4, 10), number(5, 30), number(9, 5), number(10, 20),
    bytes(11, Buffer.from('response-' + id))]);
  const time = Buffer.concat([number(1, Date.parse(iso) / 1000), number(2, 0)]);
  return bytes(1, Buffer.concat([bytes(4, usage), bytes(9, bytes(4, time)), bytes(19, Buffer.from('Gemini 3 Pro'))]));
}

const messageTable = 'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER NOT NULL DEFAULT 0, data TEXT)';
const insertMessage = (db, { iso, id }) => db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('message-' + id, 'session-' + id, Date.parse(iso),
  JSON.stringify({ id: 'message-' + id, role: 'assistant', providerID: 'anthropic', modelID: 'claude-sonnet-4-20250514',
    time: { created: Date.parse(iso) }, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } }, cost: 0.02 }));

// DeepSeek Harness appends one zstd frame per write. Shapes follow the fixtures of its adapter:
// https://github.com/ccusage/ccusage/tree/v20.1.3/rust/adapters/dsh/tests/fixtures
export const dshFrame = (...rows) => zstdCompressSync(Buffer.from(lines(rows)));
export const dshHeader = (id, iso, extra) => ({ type: 'session', version: 4, id, createdAt: Date.parse(iso), cwd: '/project', isSeeded: false, ...extra });
export const dshRoute = (iso, model = 'deepseek-flash', provider = 'deepseek-official') => ({ type: 'request/header', seq: 1, time: Date.parse(iso),
  data: { header: { config: { provider, model } }, reason: 'initial' } });
export const dshUsage = (seq, iso, usage = {}) => ({ type: 'assistant/message', seq, time: Date.parse(iso), data: { turn: 1, step: 1, stream: [],
  usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, totalTokens: 160, ...usage } } });
export const dshLog = (home, id, name = 'session.v4.jsonl.zstd') => join(home, '.dsh/sessions/project', id, name);

// Every writer adds one 100/20/30/10 request per entry, in a session of its own.
// `extra` is what that format reports beyond the four components.
export const writers = {
  claude: { extra: 0, write: (home, entry) => put(join(home, '.claude/projects/project/claude-' + entry.id + '.jsonl'), lines([{
    type: 'assistant', timestamp: entry.iso, sessionId: 'claude-' + entry.id, version: '2.0.0', requestId: 'request-' + entry.id,
    message: { id: 'message-' + entry.id, model: 'claude-sonnet-4-20250514', usage: { input_tokens: 100, output_tokens: 20,
      cache_creation_input_tokens: 10, cache_read_input_tokens: 30 } } }])) },
  codex: { extra: 0, write: (home, entry) => put(join(home, '.codex/sessions/codex-' + entry.id + '.jsonl'), lines([{
    timestamp: entry.iso, type: 'event_msg', payload: { type: 'token_count', info: { model: 'gpt-5.6-sol', last_token_usage: {
      input_tokens: 140, cached_input_tokens: 30, cache_creation_input_tokens: 10, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 160 } } } }])) },
  opencode: { extra: 5, database: '.local/share/opencode/opencode.db', create: messageTable, insert: insertMessage },
  amp: { extra: 0, write: (home, entry) => put(join(home, '.local/share/amp/threads/T-' + entry.id + '.json'), { id: 'T-' + entry.id, messages: [
    { role: 'assistant', usage: { model: 'claude-sonnet-4-20250514', inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 10,
      cacheReadInputTokens: 30, timestamp: entry.iso } }] }) },
  droid: { extra: 5, write: (home, entry) => put(join(home, '.factory/sessions/project/' + entry.id + '.settings.json'), {
    model: 'claude-sonnet-4-20250514', providerLock: 'anthropic', providerLockTimestamp: entry.iso,
    tokenUsage: { inputTokens: 100, outputTokens: 20, cacheCreationTokens: 10, cacheReadTokens: 30, thinkingTokens: 5 } }) },
  codebuff: { extra: 0, write: (home, entry) => put(join(home, '.config/manicode/projects/project/chats', entry.iso.replaceAll(':', '-'), 'chat-messages.json'), [
    { id: 'message-' + entry.id, role: 'assistant', timestamp: entry.iso, metadata: { model: 'claude-sonnet-4-20250514',
      usage: { inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 10, cacheReadInputTokens: 30 } } }]) },
  hermes: { extra: 5, database: '.hermes/state.db',
    create: `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, model TEXT, started_at REAL NOT NULL, message_count INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
      billing_provider TEXT, estimated_cost_usd REAL, actual_cost_usd REAL)`,
    insert: (db, entry) => db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run('hermes-' + entry.id, 'cli',
      'claude-sonnet-4-20250514', Date.parse(entry.iso) / 1000, 1, 100, 20, 30, 10, 5, 'anthropic', 0.01, 0.02) },
  pi: { extra: 0, write: (home, entry) => put(join(home, '.pi/agent/sessions/project/2026_pi-' + entry.id + '.jsonl'), lines([
    { type: 'session', id: 'pi-' + entry.id, timestamp: entry.iso },
    { type: 'message', timestamp: entry.iso, message: { role: 'assistant', model: 'claude-sonnet-4-20250514',
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: 160 } } }])) },
  // Goose keeps no cache split. Its Windows folder is outside ccusage's default search.
  goose: { extra: 5, components: [100, 20, 0, 0],
    database: process.platform === 'win32' ? 'AppData/Roaming/Block/goose/data/sessions/sessions.db' : '.local/share/goose/sessions/sessions.db',
    create: `CREATE TABLE sessions (id TEXT PRIMARY KEY, model_config_json TEXT, provider_name TEXT, created_at TEXT, total_tokens INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER)`,
    insert: (db, entry) => db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?)').run('goose-' + entry.id,
      '{"model_name":"claude-sonnet-4-20250514"}', 'anthropic', entry.iso.slice(0, 19).replace('T', ' '), 125, 100, 20, 125, 100, 20) },
  openclaw: { extra: 0, write: (home, entry) => put(join(home, '.openclaw/agents/main/sessions/openclaw-' + entry.id + '.jsonl'), lines([
    { type: 'message', timestamp: entry.iso, message: { role: 'assistant', model: 'claude-sonnet-4-20250514', provider: 'anthropic', timestamp: entry.iso,
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: 160 } } }])) },
  kilo: { extra: 5, database: '.local/share/kilo/kilo.db', create: messageTable, insert: insertMessage },
  copilot: { extra: 0, write: (home, entry) => put(join(home, '.copilot/session-state/copilot-' + entry.id + '/events.jsonl'), lines([
    { type: 'session.shutdown', id: 'shutdown-' + entry.id, timestamp: entry.iso, data: { modelMetrics: { 'claude-sonnet-4': {
      usage: { inputTokens: 140, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 5 }, requests: { count: 1 } } } } }])) },
  gemini: { extra: 5, components: [100, 20, 30, 0], write: (home, entry) => put(join(home, '.gemini/tmp/project/chats/session-' + entry.id + '.jsonl'), lines([
    { sessionId: 'gemini-' + entry.id, projectHash: 'project', startTime: entry.iso },
    { id: 'message-' + entry.id, timestamp: entry.iso, type: 'gemini', model: 'gemini-3-pro-preview',
      tokens: { input: 130, output: 20, cached: 30, thoughts: 5, tool: 0, total: 155 } }])) },
  antigravity: { extra: 5, write: (home, entry) => database(join(home, '.gemini/antigravity/conversations/antigravity-' + entry.id + '.db'), db => {
    db.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB NOT NULL); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      CREATE TABLE trajectory_metadata_blob (data BLOB)`);
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(antigravityRecord(entry));
  }) },
  kimi: { extra: 0, write: (home, entry) => put(join(home, '.kimi/sessions/group/kimi-' + entry.id + '/wire.jsonl'), lines([
    { timestamp: Date.parse(entry.iso) / 1000, message: { type: 'StatusUpdate', payload: { message_id: 'message-' + entry.id,
      token_usage: { input_other: 100, output: 20, input_cache_read: 30, input_cache_creation: 10 } } } }])) },
  qwen: { extra: 5, components: [100, 20, 30, 0], write: (home, entry) => put(join(home, '.qwen/projects/project/chats/qwen-' + entry.id + '.jsonl'), lines([
    { type: 'assistant', uuid: 'message-' + entry.id, timestamp: entry.iso, sessionId: 'qwen-' + entry.id, model: 'qwen3-coder-plus',
      usageMetadata: { promptTokenCount: 130, candidatesTokenCount: 20, thoughtsTokenCount: 5, cachedContentTokenCount: 30, totalTokenCount: 155 } }])) },
  grok: { extra: 0, components: [100, 20, 30, 0], write: (home, entry) => put(join(home, '.grok/sessions/project/grok-' + entry.id + '/updates.jsonl'), lines([
    { timestamp: Date.parse(entry.iso) / 1000, method: '_x.ai/session/update', params: { sessionId: 'grok-' + entry.id,
      update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 130, outputTokens: 20, cachedReadTokens: 30, reasoningTokens: 5, totalTokens: 150,
        modelUsage: { 'grok-4.5-build': { inputTokens: 130, outputTokens: 20, cachedReadTokens: 30, reasoningTokens: 5 } } } },
      _meta: { eventId: 'event-' + entry.id, agentTimestampMs: Date.parse(entry.iso) } } }])) },
  zcode: { extra: 0, database: '.zcode/cli/db/db.sqlite',
    create: `CREATE TABLE model_usage (id TEXT PRIMARY KEY, session_id TEXT, started_at INTEGER, model_id TEXT, provider_id TEXT, status TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, version TEXT)`,
    insert: (db, entry) => {
      db.prepare('INSERT INTO session VALUES (?,?,?)').run('zcode-' + entry.id, '/project', '1.0.0');
      db.prepare('INSERT INTO model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('usage-' + entry.id, 'zcode-' + entry.id, Date.parse(entry.iso), 'GLM-5.3',
        'builtin:zai-coding-plan', 'completed', 140, 20, 10, 30, 160);
    } },
  dsh: { extra: 0, write: (home, entry) => put(dshLog(home, 'dsh-' + entry.id), Buffer.concat([
    dshFrame(dshHeader('dsh-' + entry.id, entry.iso)), dshFrame(dshRoute(entry.iso), dshUsage(2, entry.iso))])) },
  cline: { extra: 0, write: (home, entry) => put(join(home, 'AppData/Roaming/Code/User/globalStorage/saoudrizwan.claude-dev/tasks', 'cline-' + entry.id, 'ui_messages.json'), [
    { ts: Date.parse(entry.iso), type: 'say', say: 'api_req_started', modelInfo: { modelId: 'claude-sonnet-4-20250514', providerId: 'anthropic', mode: 'act' },
      text: JSON.stringify({ tokensIn: 100, tokensOut: 20, cacheReads: 30, cacheWrites: 10, cost: 0.02 }) }]) },
};

export function expectedDay(agent) {
  const { components = [100, 20, 30, 10], extra } = writers[agent];
  const [inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens] = components;
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens,
    totalTokens: components.reduce((sum, value) => sum + value, extra) };
}

// Variables inherited from this machine must not point a synthetic run at real logs.
const inherited = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_DATA_DIR', 'AMP_DATA_DIR', 'DROID_SESSIONS_DIR', 'CODEBUFF_DATA_DIR', 'CLINE_DATA_DIR',
  'HERMES_HOME', 'PI_AGENT_DIR', 'GOOSE_PATH_ROOT', 'OPENCLAW_DIR', 'KILO_DATA_DIR', 'KIMI_DATA_DIR', 'QWEN_DATA_DIR', 'COPILOT_HOME',
  'COPILOT_OTEL_FILE_EXPORTER_PATH', 'GEMINI_DATA_DIR', 'ANTIGRAVITY_DATA_DIR', 'GROK_HOME', 'ZCODE_HOME', 'DSH_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'HOMEDRIVE', 'HOMEPATH'];

export function agentHome() {
  const home = mkdtempSync(join(tmpdir(), 'ai-usage-synthetic-'));
  const env = { ...Object.fromEntries(inherited.map(name => [name, undefined])), HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') };
  return {
    home, env,
    write(agents = Object.keys(writers), entries = [first, second]) {
      for (const agent of agents) {
        const { database: file, create, insert, write } = writers[agent];
        if (file) database(join(home, file), db => {
          if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) db.exec(create);
          for (const entry of entries) insert(db, entry);
        });
        else for (const entry of entries) write(home, entry);
      }
    },
    remove() {
      const absolute = resolve(home), allowed = resolve(tmpdir());
      if (!absolute.startsWith(allowed + sep) || !absolute.slice(allowed.length + 1).startsWith('ai-usage-synthetic-')) throw new Error('Unsafe synthetic cleanup path');
      rmSync(absolute, { recursive: true, force: true });
    },
  };
}
