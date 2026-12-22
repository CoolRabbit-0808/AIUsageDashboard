import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ARCHIVE as filename, archiveFiles, desktopCodeFiles, licenseFiles, listFiles, outputFolder, PROGRAM } from './desktop-package-files.js';
import { resolveBinary } from '../backend/app/ccusage_client.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const folder = outputFolder(root, version, process.argv.includes('--fresh'));
const target = join(folder, PROGRAM);
const appDir = join(target, 'resources/app');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 archive only');
if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error('Unexpected package version');
const destination = join(folder, filename);
const pending = join(folder, filename.replace('.zip', '.partial.zip'));
// The one Windows brings along. Git Bash finds GNU tar first, which cannot write a ZIP.
const tar = join(process.env.SystemRoot, 'System32', 'tar.exe');
// A checksum left from an earlier build must never end up beside a new archive.
const checksum = `${destination}.sha256`, manifest = `${destination}.manifest.json`;
if ([destination, pending, checksum, manifest].some(file => existsSync(file))) throw new Error('Archive files already exist. Move the ZIP, .sha256 and .manifest.json elsewhere before regenerating.');

async function hash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
async function equal(source, built) {
  if (await hash(source) !== await hash(built)) throw new Error(`Portable application is stale: ${built.slice(target.length + 1)}. Rebuild before archiving.`);
}

const runtime = dirname(require('electron'));
const runtimeFiles = listFiles(runtime), distFiles = listFiles(join(root, 'dist'));
for (const name of runtimeFiles) await equal(join(runtime, name), join(target, name === 'electron.exe' ? `${PROGRAM}.exe` : name));
for (const file of desktopCodeFiles) await equal(join(root, file), join(appDir, file));
for (const file of distFiles) await equal(join(root, 'dist', file), join(appDir, 'dist', file));
for (const [name, source] of Object.entries(licenseFiles)) await equal(join(root, source), join(target, 'licenses', name));
await equal(resolveBinary(), join(appDir, 'runtime/ccusage.exe'));
await equal(resolveBinary(true), join(appDir, 'runtime/ccusage-newer.exe'));
await equal(join(root, 'ccusage.config.json'), join(appDir, 'ccusage.config.json'));
const metadata = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
if (metadata.version !== version || metadata.main !== 'desktop/main.cjs' || metadata.type !== 'module') throw new Error('Packaged application metadata does not match this release');
const notes = join(target, 'README.txt');
if (!existsSync(notes)) writeFileSync(notes, readFileSync(join(root, 'desktop/README.txt')), { flag: 'wx' });
await equal(join(root, 'desktop/README.txt'), notes);
const files = archiveFiles(runtimeFiles, distFiles);
const absoluteRoot = realpathSync(target) + sep;
for (const file of files) {
  const absolute = realpathSync(join(target, file));
  if (!absolute.startsWith(absoluteRoot) || !statSync(absolute).isFile()) throw new Error('Archive file escaped the application directory');
}
const entries = files.map(file => `${basename(target)}/${file}`);
// Explicit files only: never archive the used application directory recursively.
execFileSync(tar, ['-a', '-cf', pending, '-C', folder, '--', ...entries], { stdio: 'inherit', windowsHide: true, timeout: 180000 });
const actual = execFileSync(tar, ['-tf', pending], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).sort();
if (JSON.stringify(actual) !== JSON.stringify(entries.slice().sort())) throw new Error('ZIP contents do not match the public file allowlist');
const recovered = execFileSync(tar, ['-xOf', pending, `${basename(target)}/resources/app/desktop/main.cjs`], { windowsHide: true });
if (!recovered.equals(readFileSync(join(root, 'desktop/main.cjs')))) throw new Error('ZIP application code verification failed');
renameSync(pending, destination);
const digest = await hash(destination);
writeFileSync(checksum, `${digest}  ${filename}\n`, { flag: 'wx' });
writeFileSync(manifest, JSON.stringify({ version, platform: 'win32-x64', sha256: digest, files: entries, excludesPrivateData: true }, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ archive: destination, fileCount: files.length, bytes: statSync(destination).size, sha256: digest, privateDataIncluded: false }, null, 2));
