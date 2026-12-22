import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// The program folder and download never carry a version number. `--fresh` keeps each version's build apart in a parent folder.
export const PROGRAM = 'AI Usage Dashboard';
export const ARCHIVE = 'AIUsageDashboard.zip';
export const outputFolder = (root, version, fresh) => join(root, 'release', ...(fresh ? [version] : []));

// Electron's own LICENSE and LICENSES.chromium.html stay beside the program under their original names.
export const licenseFiles = { [`${PROGRAM}.txt`]: 'LICENSE', 'ccusage.txt': 'node_modules/ccusage/LICENSE', 'bundled-packages.md': 'dist/licenses.md' };

export const desktopCodeFiles = [
  ...['agents.js','ccusage_client.js','collector.js','db.js','history-recovery.js','main.js','metrics.js','normalize.js','official-pricing.js','source-details.js'].map(name => `backend/app/${name}`),
  ...['main.cjs','preload.cjs','placement.cjs','top-dock.cjs','context-menu.cjs','icon.png','icon.ico'].map(name => `desktop/${name}`),
];

export function listFiles(root, prefix = '') {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    if (entry.isSymbolicLink()) throw new Error('Symbolic links are not allowed in a portable archive');
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(root, relative);
    if (!entry.isFile()) throw new Error('Unexpected archive input');
    return [relative];
  });
}

export function publicArchivePath(relative) {
  if (!relative || relative.includes('\\') || /[\x00-\x1f:]/.test(relative) || relative.startsWith('/')) return false;
  return !relative.split('/').some(part => !part || part === '..' || part === '.' || /^(data|desktop-profile|desktop-smoke|\.git|\.env.*)$/i.test(part))
    && !/\.(sqlite(?:-.+)?|db|jsonl|log|lnk)$/i.test(relative);
}

export function archiveFiles(runtimeFiles, distFiles) {
  const result = [
    ...runtimeFiles.map(name => name === 'electron.exe' ? `${PROGRAM}.exe` : name),
    ...desktopCodeFiles.map(name => `resources/app/${name}`),
    ...distFiles.map(name => `resources/app/dist/${name}`),
    'resources/app/package.json', 'resources/app/ccusage.config.json', 'resources/app/runtime/ccusage.exe', 'resources/app/runtime/ccusage-newer.exe',
    'README.txt', ...Object.keys(licenseFiles).map(name => `licenses/${name}`),
  ];
  const seen = new Set();
  for (const file of result) {
    if (!publicArchivePath(file) || seen.has(file.toLowerCase())) throw new Error('Unsafe or duplicate portable archive entry');
    seen.add(file.toLowerCase());
  }
  return result.sort();
}
