import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, filtersFrom } from './db.js';
import { collect } from './collector.js';
import { restoreTimezone, ROOT } from './ccusage_client.js';
import { checkSources, detailAgents, sourceDetail } from './source-details.js';

// Collection records its own failures. What is left is a history that cannot be written, for example on a full
// disk. The next round tries again, and the server keeps showing what it has.
const inBackground = task => { Promise.resolve(task).catch(() => console.error('The result of this collection could not be saved. The next one tries again.')); };

export function createApp(store, { refresh = () => collect(store) } = {}) {
  const dist = resolve(ROOT, 'dist');
  let selfCheck = { status: 'idle' };
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    const port = req.socket.localPort;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!hosts.has(req.headers.host)) { json(403, { error: 'Loopback host required' }); return; }
    const origin = req.headers.origin;
    if (origin && ![...hosts].some(host => origin === `http://${host}`)) { json(403, { error: 'Cross-origin access denied' }); return; }
    if (req.headers['sec-fetch-site'] === 'cross-site') { json(403, { error: 'Cross-site access denied' }); return; }
    let url;
    try { url = new URL(req.url, `http://${req.headers.host}`); } catch { json(400, { error: 'Invalid address' }); return; }
    try {
      const isSelfCheck = url.pathname === '/api/self-check';
      if (isSelfCheck && req.method === 'GET') { json(200, selfCheck); return; }
      if (isSelfCheck || url.pathname === '/api/refresh') {
        if (req.method !== 'POST') { json(405, { error: 'POST required' }); return; }
        if (req.headers['x-dashboard-request'] !== '1') { json(403, { error: 'Dashboard request header required' }); return; }
        if (isSelfCheck) {
          const requested = req.headers['x-check-id'];
          if (requested !== undefined && !/^[0-9a-f-]{36}$/.test(requested)) { json(400, { error: 'Invalid check ID' }); return; }
          if (selfCheck.status !== 'running' && (!requested || requested !== selfCheck.id)) {
            const id = requested || randomUUID();
            const progress = phase => { selfCheck = { status: 'running', id, phase }; };
            progress('database');
            void checkSources(store, refresh, progress).then(result => { selfCheck = { ...result, id }; }, () => { selfCheck = { status: 'failed', id }; });
          }
          json(202, selfCheck); return;
        }
        inBackground(refresh());
        json(202, { status: 'collecting' }); return;
      }
      if (req.method !== 'GET') { json(405, { error: 'GET required' }); return; }
      if (url.pathname === '/api/health') { json(200, store.health()); return; }
      if (url.pathname === '/api/source-details') {
        const health = store.health(), now = Date.now();
        json(200, detailAgents(health).map(agent => sourceDetail(health, agent, now)));
        return;
      }
      if (url.pathname === '/api/period-comparison') { json(200, store.periodComparison()); return; }
      const endpoint = url.pathname.replace('/api/', '');
      if (['dashboard', 'summary', 'daily', 'agents', 'models', 'sessions'].includes(endpoint)) {
        let filters;
        try { filters = filtersFrom(url.searchParams); } catch (error) { json(400, { error: error.message }); return; }
        const result = store.dashboard(filters);
        json(200, endpoint === 'dashboard' ? result : result[endpoint]); return;
      }
      if (url.pathname.startsWith('/api/')) { json(404, { error: 'Unknown endpoint' }); return; }
      const requested = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const path = resolve(dist, requested);
      if (!path.startsWith(dist + sep)) { json(403, { error: 'Invalid path' }); return; }
      try {
        const file = await readFile(path);
        const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
        res.writeHead(200, { 'Content-Type': `${types[extname(path)] ?? 'application/octet-stream'}; charset=utf-8` }); res.end(file);
      } catch { json(404, { error: 'Page not built or not found. Run npm run build.' }); }
    } catch { json(500, { error: 'Local dashboard request failed; previous data is retained' }); }
  });
}

// Chromium and fetch refuse these ports: https://fetch.spec.whatwg.org/#port-blocking
// Windows assigns them like any other where its range for programs starts as low as 1024.
export const refusedPorts = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

// Open a server for this computer only, on any free port that a browser will load. Returns its address.
export async function listenLocally(server) {
  for (let tries = 20; tries; tries--) {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    if (!refusedPorts.has(port)) return `http://127.0.0.1:${port}`;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error('No usable local port');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4387);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be an integer between 1024 and 65535');
  restoreTimezone();
  const store = new Store();
  const app = createApp(store);
  let timer;
  app.on('error', error => { console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Use the existing dashboard or set PORT.` : `Local server could not start (${error.code}). The port may be reserved by Windows; set PORT to another available port.`); store.close(); process.exitCode = 1; });
  app.listen(port, '127.0.0.1', () => {
    console.log(`AI Usage Dashboard: http://127.0.0.1:${port} (local only)`);
    inBackground(collect(store));
    timer = setInterval(() => inBackground(collect(store)), 5 * 60_000);
  });
  const stop = () => {
    clearInterval(timer);
    app.close(async () => { if (store.collecting) await store.collecting; store.close(); });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
