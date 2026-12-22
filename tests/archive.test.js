import test from 'node:test';
import assert from 'node:assert/strict';
import { ARCHIVE, archiveFiles, licenseFiles, outputFolder, PROGRAM, publicArchivePath } from '../scripts/desktop-package-files.js';

test('portable archive only selects required program assets and never expands the running data directory', () => {
  const files = archiveFiles(['electron.exe','locales/en-US.pak','LICENSE'], ['index.html','floating.html','assets/app.js']);
  assert.ok(files.includes('AI Usage Dashboard.exe'));
  assert.ok(files.includes('resources/app/desktop/main.cjs'));
  assert.ok(files.includes('resources/app/desktop/placement.cjs'));
  assert.ok(files.includes('resources/app/desktop/top-dock.cjs'));
  assert.ok(!files.some(path => path.includes('/handle') || path.endsWith('/dock.cjs')));
  assert.ok(files.includes('resources/app/runtime/ccusage.exe'));
  assert.ok(files.includes('resources/app/runtime/ccusage-newer.exe'));
  assert.ok(!files.some(path => path.includes('/data/') || path.endsWith('.lnk')));
  for (const name of ['AI Usage Dashboard.txt', 'ccusage.txt', 'bundled-packages.md']) assert.ok(files.includes(`licenses/${name}`), name);
  assert.equal(licenseFiles['AI Usage Dashboard.txt'], 'LICENSE');
  assert.equal(files.length, new Set(files).size);
});
test('the download and the folder inside it carry no version, while builds of different versions stay apart', () => {
  assert.equal(PROGRAM, 'AI Usage Dashboard');
  assert.equal(ARCHIVE, 'AIUsageDashboard.zip');
  assert.notEqual(outputFolder('root', '1.2.3', true), outputFolder('root', '1.2.4', true));
  assert.equal(outputFolder('root', '1.2.3', false), outputFolder('root', '1.2.4', false));
});
test('archive safeguards reject private data, logs, traversal and ambiguous paths even if an input list is polluted', () => {
  for (const path of ['data/usage.sqlite','resources/app/data/test-profile/Cache','debug.log','.env','auth.jsonl','AI Usage Dashboard.lnk',
    '../secret.txt','/absolute.txt','C:/secret.txt','assets/../../secret.txt','assets\\secret.txt','assets/name\n--option']) {
    assert.equal(publicArchivePath(path), false, path);
    assert.throws(() => archiveFiles([path], []), /Unsafe/);
  }
  assert.throws(() => archiveFiles(['electron.exe','AI Usage Dashboard.exe'], []), /duplicate/);
});
