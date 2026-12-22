import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { localTimezone, validDate } from './metrics.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const CCUSAGE_VERSION = '20.0.50';
const require = createRequire(import.meta.url);

// Some tools set TZ to forms that only they read, such as CST-8. That hides the time zone Windows is set to from this
// process and its windows, while a new process without the setting still finds it.
export function restoreTimezone() {
  if (localTimezone() || !process.env.TZ) return;
  // Windows does not care how the name is written, but a copy of the variables does.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'TZ'));
  try {
    process.env.TZ = execFileSync(process.execPath, ['-p', 'new Intl.DateTimeFormat().resolvedOptions().timeZone'],
      { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 10_000 }).trim();
  } catch { /* The time zone stays unknown, and the interface says so. */ }
}

export function resolveBinary(newer = false) {
  const variable = newer ? 'CCUSAGE_NEWER_BINARY' : 'CCUSAGE_BINARY';
  if (process.env[variable]) {
    const path = resolve(process.env[variable]);
    if (!existsSync(path) || (process.platform === 'win32' && !path.endsWith('.exe'))) throw new Error(`${variable} must be an existing native executable`);
    return path;
  }
  const name = `@ccusage/ccusage-${process.platform}-${process.arch}/bin/ccusage${process.platform === 'win32' ? '.exe' : ''}`;
  const roots = newer ? [join(ROOT, 'node_modules/ccusage-newer')] : [ROOT, join(dirname(process.execPath), 'node_modules/ccusage')];
  for (const path of roots) {
    try { return require.resolve(name, { paths: [path] }); } catch { /* Try next verified package location. */ }
  }
  throw new Error('ccusage executable not found. Run npm ci in the project directory.');
}

// ccusage only checks Unix-style folders for these two. Explicit settings and the
// folders it already reads win. Goose documents its Windows folder at
// https://github.com/block/goose/blob/main/documentation/docs/guides/logs.md
export function windowsLocations(env, platform = process.platform) {
  const home = env.HOME || env.USERPROFILE;
  if (platform !== 'win32' || !home) return {};
  const found = {};
  const use = (name, root, file, standard) => {
    if (!env[name] && root && existsSync(join(root, file)) && !existsSync(join(home, standard))) found[name] = root;
  };
  use('HERMES_HOME', env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'hermes'), 'state.db', '.hermes/state.db');
  use('GOOSE_PATH_ROOT', env.APPDATA && join(env.APPDATA, 'Block', 'goose'), 'data/sessions/sessions.db', '.local/share/goose/sessions/sessions.db');
  return found;
}

// How many logs hold content that cannot be read, or 0 when there is any other warning. Damaged content
// stays damaged, unlike a file that is locked or still being written. The names of both categories are in
// https://github.com/ccusage/ccusage/blob/v20.1.3/rust/crates/ccusage-core/src/diagnostics.rs
function damagedLogs(lines) {
  const counts = lines.map(line => Number(/^WARN {2}[a-z]+: skipped (?:[a-z\d ]+ in )?(\d+) inputs? \(invalid (?:data|timestamp)\)$/.exec(line)?.[1] ?? 0));
  return counts.every(Boolean) ? Math.max(...counts) : 0;
}
// With --debug ccusage also says what was wrong, for at most five logs. An unfinished last write is what
// a crash leaves behind. The tool that wrote it drops that part as well.
function onlyUnfinished(lines) {
  const reasons = lines.filter(line => /^[a-z]+: invalid (?:data|timestamp): /.test(line));
  return reasons.length > 0 && reasons.every(line => /: (?:zstd stream ends inside (?:a frame; earlier records were kept|its first frame)|last line is truncated at column \d+)$/.test(line));
}

// How Windows reports a program that needs a DLL this computer lacks. Both releases need VCRUNTIME140.dll,
// which comes with the Microsoft Visual C++ runtime and not with Windows itself.
const DLL_NOT_FOUND = 0xC0000135;

export function execute(args, { timeout = 120_000, binary, newer = false, maxBuffer = 64 * 1024 * 1024, env = {}, signal } = {}) {
  return new Promise((resolvePromise, reject) => {
    let executable;
    try { executable = binary ?? resolveBinary(newer); } catch (error) { reject(error); return; }
    // 20.1 sends usage statistics unless told not to. `--offline` stops that too, but only where it applies.
    // LOG_LEVEL=0 would hide the warnings that tell a partial report from a complete one.
    const inherited = { ...process.env, ...env, CCUSAGE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1', LOG_LEVEL: '' };
    execFile(executable, args, { cwd: ROOT, windowsHide: true, timeout, maxBuffer, encoding: 'utf8', shell: false, signal,
      env: { ...inherited, ...windowsLocations(inherited), NO_COLOR: '1' } }, (error, stdout, stderr) => {
      // Never include raw process output, which can contain private source paths, in HTTP errors/logs.
      if (error) {
        const failure = new Error(error.killed ? 'ccusage command timed out' : error.code === DLL_NOT_FOUND ? 'Microsoft Visual C++ runtime missing'
          : `ccusage process failed (${error.code ?? 'unknown'})`);
        // ccusage ran and gave up on something it read, unlike a timeout or a missing executable.
        failure.unreadable = !error.killed && Number.isInteger(error.code) && error.code !== DLL_NOT_FOUND;
        failure.aborted = error.name === 'AbortError'; // The application is closing.
        reject(failure);
        return;
      }
      const lines = stderr.trim().split(/\r?\n/);
      resolvePromise({ stdout, hasDiagnostics: lines[0] !== '', damagedLogs: damagedLogs(lines), onlyUnfinished: onlyUnfinished(lines) });
    });
  });
}

export async function runJson(args, range = {}, { timezone, ...options } = {}) {
  // Falling back to the computer's zone would file usage under the wrong days without any sign of it.
  if (!timezone) throw new Error('Time zone missing');
  const flags = ['--json', '--offline', '--timezone', timezone, '--config', join(ROOT, 'ccusage.config.json')];
  for (const key of ['since', 'until']) {
    if (range[key]) {
      if (!validDate(range[key])) throw new Error(`Invalid ${key} date`);
      flags.push(`--${key}`, range[key].replaceAll('-', ''));
    }
  }
  const { stdout, ...diagnostics } = await execute([...args, ...flags], options);
  let json;
  try { json = JSON.parse(stdout.replace(/^\uFEFF/, '')); } catch { throw new Error('ccusage returned malformed JSON'); }
  if (!json || Array.isArray(json) || typeof json !== 'object') throw new Error('ccusage JSON root changed');
  return { json, ...diagnostics };
}

export async function version(options = {}) {
  return (await execute(['--version'], options)).stdout.trim().replace(/^ccusage\s+/, '');
}
