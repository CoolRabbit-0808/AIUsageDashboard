import { createRequire } from 'node:module';
import { cpSync, mkdirSync, writeFileSync, existsSync, renameSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CCUSAGE_VERSION, resolveBinary, version as collectorVersion } from '../backend/app/ccusage_client.js';
import { NEWER_CCUSAGE_VERSION } from '../backend/app/agents.js';
import { execFileSync } from 'node:child_process';
import { desktopCodeFiles as codeFiles, licenseFiles, outputFolder, PROGRAM } from './desktop-package-files.js';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This build targets Windows x64');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const fresh = process.argv.includes('--fresh');
const target = join(outputFolder(root, version, fresh), PROGRAM);
const appDir = join(target, 'resources', 'app');
// The second release is found beside the first, so a missing package would silently resolve to the wrong one.
if (await collectorVersion() !== CCUSAGE_VERSION || await collectorVersion({ newer: true }) !== NEWER_CCUSAGE_VERSION) throw new Error('Pinned ccusage releases are not installed. Run npm ci first');
if (!existsSync(join(root, 'dist', 'floating.html'))) throw new Error('Run npm run build first');
if (fresh) {
  if (existsSync(target)) throw new Error('Fresh package directory already exists; refusing to overwrite it');
} else {
  const running = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq AI Usage Dashboard.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  if (/"AI Usage Dashboard\.exe"/i.test(running)) throw new Error('Please exit AI Usage Dashboard from its tray before packaging. Application files and data have not been changed.');
}
for (const file of [...codeFiles, ...Object.values(licenseFiles)]) if (!existsSync(join(root, file))) throw new Error(`Build asset missing: ${file}`);
mkdirSync(target, { recursive: true });
// Official Electron manual distribution: only copy runtime and explicit application assets.
// Never traverse/copy project data/, logs, credentials, Git, tests, or arbitrary node_modules.
cpSync(dirname(require('electron')), target, { recursive: true, force: true });
mkdirSync(appDir, { recursive: true });
for (const file of codeFiles) { mkdirSync(dirname(join(appDir, file)), { recursive: true }); cpSync(join(root, file), join(appDir, file)); }
cpSync(join(root, 'dist'), join(appDir, 'dist'), { recursive: true });
cpSync(join(root, 'ccusage.config.json'), join(appDir, 'ccusage.config.json'));
writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'aiusagedashboard', productName: PROGRAM, version, type: 'module', main: 'desktop/main.cjs' }, null, 2));
mkdirSync(join(appDir, 'runtime'), { recursive: true });
cpSync(resolveBinary(), join(appDir, 'runtime', 'ccusage.exe'));
cpSync(resolveBinary(true), join(appDir, 'runtime', 'ccusage-newer.exe'));
mkdirSync(join(target, 'licenses'), { recursive: true });
for (const [name, source] of Object.entries(licenseFiles)) cpSync(join(root, source), join(target, 'licenses', name));
renameSync(join(target, 'electron.exe'), join(target, `${PROGRAM}.exe`));
writeFileSync(join(target, '使用说明.txt'), '双击 AI Usage Dashboard.exe 打开监视器。减号默认最小化到任务栏，右键可选收至系统托盘。再次双击程序或单击托盘图标可恢复。\r\n整个文件夹需要一起保留，不能只移动 exe。data 文件夹运行时自动生成，含私有用量和设置，请勿分享。没有设置开机启动。\r\n');
cpSync(join(root, 'desktop/README.txt'), join(target, 'README.txt'));
console.log(`Windows application: ${join(target, `${PROGRAM}.exe`)}`);
