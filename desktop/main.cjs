'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, dialog, session, powerMonitor, shell, clipboard, systemPreferences } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { initialBounds, afterDrag, restorePlacement, dockShape, hitTest } = require('./placement.cjs');
const { createTopDock } = require('./top-dock.cjs');
const { floatingMenuTemplate, bindFloatingContextMenu } = require('./context-menu.cjs');


const root = path.resolve(__dirname, '..');
const smoke = process.argv.includes('--desktop-smoke-test');
const smokeRestore = smoke && process.argv.includes('--restore-dock');
let smokePointer;
const portableRoot = app.isPackaged ? path.dirname(process.execPath) : root;
const dataRoot = path.join(portableRoot, 'data', ...(smoke ? ['desktop-smoke'] : []));
const profileRoot = path.join(dataRoot, smoke ? 'test-profile' : 'desktop-profile');
try { fs.mkdirSync(profileRoot, { recursive: true }); }
catch { dialog.showErrorBox('AI Usage Dashboard', '无法创建本地数据目录。请将整个程序文件夹放在当前用户可写的位置再启动。'); app.exit(1); }
app.setName('AI Usage Dashboard');
app.setPath('userData', profileRoot);
app.setPath('sessionData', profileRoot);
app.setAppUserModelId('local.ai-usage-dashboard');
// The windows only ever load this computer's own server. The browser engine has background requests of its own,
// such as dictionary downloads, that the request filter below never sees. This leaves them no address to reach.
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
app.commandLine.appendSwitch('no-proxy-server');

let widget, dashboard, tray, store, server, baseUrl, collectTimer, dock, disposeWindowEvents;
let dashboardNavigation = 0;
let dashboardNeedsLoad = true;
let stopping = false, stopped = false, state, userMoving = false;
const shutdown = new AbortController();
let activeContextMenu;
const settingsPath = path.join(dataRoot, 'desktop-settings.json');
const diagnostic = process.env.AI_USAGE_DESKTOP_DIAGNOSTICS === '1' || smoke;
const diagnosticsPath = path.join(dataRoot, smoke ? 'smoke-result.json' : 'desktop-status.json');
function readSettings() {
  try {
    if (fs.statSync(settingsPath).size > 65536) return {};
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}
function publicState() {
  return { docked: state.docked, pinned: state.docked ? state.dockPinned : state.pinned, toTray: state.toTray };
}
function saveSettings() {
  try {
    fs.writeFileSync(settingsPath + '.tmp', JSON.stringify(state));
    fs.renameSync(settingsPath + '.tmp', settingsPath);
  } catch { /* A read-only portable folder must not cause a crash. */ }
}
function describe() {
  return { pid: process.pid, version: app.getVersion(), electron: process.versions.electron, node: process.versions.node,
    url: baseUrl, ...publicState(), bounds: state.bounds, displayId: state.displayId,
    ...(smoke && widget && !widget.isDestroyed() ? {
      hwnd: widget.getNativeWindowHandle().readBigUInt64LE().toString(),
      scale: screen.getDisplayMatching(state.bounds).scaleFactor,
    } : {}),
    widgetVisible: widget?.isVisible(), minimized: widget?.isMinimized(),
    rendererSandbox: widget?.webContents.getLastWebPreferences().sandbox === true };
}
function publish() {
  if (stopping || !widget || widget.isDestroyed()) return;
  widget.webContents.send('desktop:state-changed', publicState());
  if (!smoke) saveSettings();
  if (diagnostic) fs.writeFileSync(diagnosticsPath, JSON.stringify(describe(), null, 2));
}
function placement(saved) {
  return restorePlacement(saved, screen.getAllDisplays(), screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
}
function arranged() {
  return widget.isMaximized() || widget.isFullScreen() || widget.isSnapped();
}
function place() {
  if (widget.isMinimized() || arranged() || userMoving) return;
  Object.assign(state, placement(state));
  widget.setBounds(state.bounds);
  const top = state.docked ? state.dockTop : state.pinned;
  // Use the ordinary floating level below the taskbar. Never raise on hover.
  if (widget.isAlwaysOnTop() !== top) widget.setAlwaysOnTop(top, 'floating');
}
function togglePin() {
  if (state.docked) {
    state.dockPinned = !state.dockPinned;
    dock.pin(state.dockPinned);
  } else {
    widget.setAlwaysOnTop(!state.pinned);
    state.pinned = widget.isAlwaysOnTop();
  }
  publish();
}
function minimize() {
  if (state.toTray) widget.hide();
  else widget.minimize();
  publish();
}
function makeFloatingMenu() {
  return Menu.buildFromTemplate(floatingMenuTemplate(state, {
    minimize, togglePin,
    toggleDockTop: () => {
      if (!state.docked) return;
      state.dockTop = !state.dockTop;
      widget.setAlwaysOnTop(state.dockTop, 'floating');
      publish();
    },
    toggleTray: () => { state.toTray = !state.toTray; publish(); },
    dashboard: showDashboard, quit: () => app.quit(),
  }));
}
function showFloatingMenu(win) {
  if (activeContextMenu || stopping) return;
  activeContextMenu = makeFloatingMenu();
  dock.hold('menu', true);
  const close = () => { activeContextMenu = null; dock.hold('menu', false); };
  try { activeContextMenu.popup({ window: win, callback: close }); }
  catch (error) { close(); throw error; }
}
function reveal() {
  if (!widget || widget.isDestroyed() || stopping) return;
  if (widget.isMinimized()) widget.restore();
  place();
  dock.reset(state);
  widget.show();
  widget.focus();
  publish();
}
function findWidget() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  Object.assign(state, restorePlacement({}, [display], display));
  reveal();
}

function installDock(win, refresh) {
  let clipped = false;
  function clip(fraction) {
    win.setShape(dockShape(state.bounds, fraction));
  }
  function paint(fraction, motion) {
    if (stopping || win.isDestroyed() || (!clipped && fraction === 1 && !motion)) return;
    clipped = Boolean(motion) || fraction !== 1;
    clip(fraction);
    win.webContents.send('desktop:slide', state.bounds.height, fraction, motion);
  }
  const controller = createTopDock({
    paint, inside: fraction => hitTest(state.bounds, fraction, smokePointer ?? screen.getCursorScreenPoint()),
    reducedMotion: () => {
      const settings = systemPreferences.getAnimationSettings();
      return settings.prefersReducedMotion || !settings.shouldRenderRichAnimation;
    },
  });
  const pause = () => {
    if (stopping) return;
    userMoving = false;
    controller.reset(state, true);
    controller.hold('drag', false);
    publish();
  };
  const resume = () => {
    if (stopping) return;
    place();
    controller.reset(state);
    publish();
  };
  win.on('hide', pause);
  win.on('minimize', pause);
  win.on('restore', resume);
  win.on('focus', controller.reveal);
  // Windows emits moved at WM_EXITSIZEMOVE. A pause mid-drag is not a drop.
  win.on('will-move', () => {
    if (userMoving || stopping || win.isMinimized()) return;
    userMoving = true;
    controller.hold('drag', true);
  });
  win.on('moved', () => {
    if (!userMoving || stopping) return;
    userMoving = false;
    if (win.isMinimized()) return pause();
    if (arranged()) {
      state.docked = state.dockPinned = false;
      if (win.isAlwaysOnTop() !== state.pinned) win.setAlwaysOnTop(state.pinned);
    } else {
      const bounds = win.getBounds();
      // Windows rounds outer rectangles outwards at fractional scale factors.
      // Never feed that extra DIP back into this fixed-size monitor.
      const pointer = screen.getCursorScreenPoint();
      const inCaption = pointer.x >= bounds.x && pointer.x < bounds.x + bounds.width
        && pointer.y >= bounds.y && pointer.y < bounds.y + 53;
      const display = screen.getDisplayNearestPoint(inCaption ? pointer : {
        x: bounds.x + Math.floor(bounds.width / 2), y: bounds.y + 12,
      });
      Object.assign(state, afterDrag(state, { ...bounds, ...state.preferredSize }, display, inCaption ? pointer : null));
      place();
    }
    controller.reset(state);
    controller.hold('drag', false);
    publish();
  });
  const repairDisplay = () => {
    if (stopping || userMoving || win.isMinimized() || arranged()) return;
    place();
    controller.repaint();
    controller.check();
    publish();
  };
  const wake = () => { if (!stopping) { repairDisplay(); void refresh(); } };
  const displayEvents = ['display-added', 'display-removed', 'display-metrics-changed'];
  for (const name of displayEvents) screen.on(name, repairDisplay);
  powerMonitor.on('resume', wake);

  // Draggable title bars are non-client areas and do not get DOM pointer events.
  // WM_NCMOUSEMOVE / WM_NCMOUSELEAVE / WM_MOUSELEAVE complement the page events.
  const messages = [0x00a0, 0x02a2, 0x02a3];
  for (const msg of messages) win.hookWindowMessage(msg, controller.check);
  const input = (event, type, on) => {
    if (stopping || !trusted(event) || typeof on !== 'boolean') return;
    if (type === 'pointer') controller.check();
    if (type === 'interaction') controller.hold('page', on);
    if (type === 'reveal') controller.reveal();
  };
  const frame = (event, id, value) => {
    if (!stopping && trusted(event) && controller.frame(id, value)) clip(value);
  };
  ipcMain.on('desktop:dock-frame', frame);
  ipcMain.on('desktop:dock-input', input);
  win.webContents.on('did-finish-load', () => {
    controller.hold('page', false);
    controller.repaint();
  });
  disposeWindowEvents = () => {
    controller.dispose();
    for (const name of displayEvents) screen.off(name, repairDisplay);
    powerMonitor.off('resume', wake);
    ipcMain.off('desktop:dock-frame', frame);
    ipcMain.off('desktop:dock-input', input);
    for (const msg of messages) win.unhookWindowMessage(msg);
  };
  return { controller, repairDisplay };
}
function secureWindow(win) {
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!baseUrl || ![`${baseUrl}/`, `${baseUrl}/floating.html`].includes(url)) event.preventDefault();
  });
  win.webContents.on('will-attach-webview', event => event.preventDefault());
}
async function openDashboard(params) {
  if (!dashboard || dashboard.isDestroyed()) {
    const area = screen.getPrimaryDisplay().workArea;
    dashboard = new BrowserWindow({ width: Math.min(1360, area.width), height: Math.min(950, area.height), minWidth: 650, minHeight: 480,
      title: 'AI Usage Dashboard', backgroundColor: '#0c1422', autoHideMenuBar: true,
      icon: path.join(__dirname, 'icon.png'), webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false } });
    secureWindow(dashboard);
    dashboardNeedsLoad = true;
  }
  const win = dashboard;
  if (dashboardNeedsLoad || params) {
    const url = new URL('/', baseUrl);
    if (params) url.search = params.toString();
    const navigation = ++dashboardNavigation;
    dashboardNeedsLoad = false;
    try { await win.loadURL(url.href); }
    catch (error) {
      if (win.isDestroyed() || navigation !== dashboardNavigation) return;
      dashboardNeedsLoad = true;
      throw error;
    }
    if (win.isDestroyed() || navigation !== dashboardNavigation) return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
}
function showDashboard() {
  void openDashboard().catch(() => {
    if (!stopping) dialog.showErrorBox('AI Usage Dashboard', '无法打开完整看板，请重试。');
  });
}
async function command(action) {
  if (action === 'show-dashboard') return openDashboard();
  else if (action === 'minimize') minimize();
  else if (action === 'toggle-pin') togglePin();
}
function trusted(event) {
  return event.sender === widget.webContents && event.senderFrame === widget.webContents.mainFrame
    && event.senderFrame.url === `${baseUrl}/floating.html`;
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', reveal);
  app.on('window-all-closed', () => { /* Tray owns application lifetime. */ });
  app.on('activate', reveal);
  app.whenReady().then(async () => {
    session.defaultSession.setSpellCheckerEnabled(false);
    // Bundled executable is a build allowlist asset, never discovered from private logs.
    if (app.isPackaged) {
      process.env.CCUSAGE_BINARY = path.join(root, 'runtime', 'ccusage.exe');
      process.env.CCUSAGE_NEWER_BINARY = path.join(root, 'runtime', 'ccusage-newer.exe');
    }
    const { Store, filtersFrom } = await import(pathToFileURL(path.join(root, 'backend/app/db.js')).href);
    const { createApp, listenLocally } = await import(pathToFileURL(path.join(root, 'backend/app/main.js')).href);
    const { collect } = await import(pathToFileURL(path.join(root, 'backend/app/collector.js')).href);
    const { confirmSourceSummary } = await import(pathToFileURL(path.join(root, 'backend/app/source-details.js')).href);
    const { restoreTimezone, runJson, version } = await import(pathToFileURL(path.join(root, 'backend/app/ccusage_client.js')).href);
    const { agentInfo, NEWER_CCUSAGE_VERSION, sortAgents } = await import(pathToFileURL(path.join(root, 'backend/app/agents.js')).href);
    const { dateIn } = await import(pathToFileURL(path.join(root, 'backend/app/metrics.js')).href);
    // Local file shortcut, using the native Electron API; no PowerShell policy changes.
    if (app.isPackaged && !smoke) {
      const shortcut = path.join(portableRoot, 'AI Usage Dashboard.lnk');
      if (!fs.existsSync(shortcut)) {
        shell.writeShortcutLink(shortcut, 'create', { target: process.execPath, cwd: portableRoot,
          icon: path.join(__dirname, 'icon.ico'), iconIndex: 0, description: 'AI Usage Dashboard' });
      }
    }
    const refresh = () => collect(store, { query: (args, range, extra) => runJson(args, range, { ...extra, signal: shutdown.signal }), getVersion: extra => version({ ...extra, signal: shutdown.signal }) });
    restoreTimezone(); // Before the first window starts, which takes the setting over.
    store = new Store(smoke ? ':memory:' : path.join(dataRoot, 'usage.sqlite'));
    server = createApp(store, { refresh });
    baseUrl = await listenLocally(server);
    // Session-level allowlist blocks accidental external subresources as well as navigations.
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith(baseUrl + '/') }));
    const saved = smoke && !smokeRestore ? {} : readSettings();
    state = { pinned: saved.pinned === true, toTray: saved.toTray === true, dockTop: saved.dockTop !== false,
      ...placement(saved) };
    // The invisible Windows resize border offsets setShape from the client area.
    widget = new BrowserWindow({ ...state.bounds, frame: false, thickFrame: false, show: false, resizable: false, skipTaskbar: false,
      alwaysOnTop: state.docked ? state.dockTop : state.pinned, maximizable: false, minimizable: true, fullscreenable: false,
      // setShape limits input, but the entire backing can still be composited on Windows.
      transparent: true, backgroundColor: '#00000000', title: 'AI Usage Dashboard · 用量监视器',
      icon: path.join(__dirname, 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false } });
    secureWindow(widget);
    bindFloatingContextMenu(widget, showFloatingMenu);
    widget.on('close', event => { if (!stopping) { event.preventDefault(); app.quit(); } });
    const { controller, repairDisplay } = installDock(widget, refresh);
    dock = controller;
    ipcMain.handle('desktop:state', event => { if (!trusted(event)) throw new Error('Untrusted desktop sender'); return publicState(); });
    ipcMain.handle('desktop:command', (event, action) => {
      if (!trusted(event) || typeof action !== 'string' || !['show-dashboard','minimize','toggle-pin'].includes(action)) throw new Error('Unsupported desktop command');
      return command(action);
    });
    ipcMain.handle('desktop:copy-source-summary', (event, agent, summaryId) => {
      if (!trusted(event) || typeof summaryId !== 'string' || !/^[a-f0-9]{64}$/.test(summaryId)) {
        throw new Error('Unsupported source diagnostic request');
      }
      return clipboard.writeText(confirmSourceSummary(store.health(), agent, summaryId));
    });
    ipcMain.handle('desktop:open-agent-dashboard', (event, filters) => {
      if (!trusted(event)) throw new Error('Untrusted desktop sender');
      const { agent, since, until } = filters ?? {};
      if (typeof agent !== 'string' || !agentInfo(agent) || typeof since !== 'string' || typeof until !== 'string'
        || since.length !== 10 || until.length !== 10 || since.startsWith('0000-') || until.startsWith('0000-')) {
        throw new Error('Invalid agent dashboard filters');
      }
      const params = new URLSearchParams({ agent, since, until });
      filtersFrom(params);
      return openDashboard(params);
    });
    const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    tray = new Tray(icon);
    tray.setToolTip('AI Usage Dashboard · 点击恢复用量监视器');
    tray.setContextMenu(Menu.buildFromTemplate([
      { id: 'restore', label: '显示用量监视器', click: reveal },
      { label: '打开完整看板', click: showDashboard },
      { label: '找回到鼠标所在屏幕', click: findWidget },
      { type: 'separator' }, { label: '退出应用', click: () => app.quit() },
    ]));
    tray.on('click', reveal);
    await widget.loadURL(`${baseUrl}/floating.html`);
    const startMonitor = () => {
      if (!state.docked) return reveal();
      place();
      widget.showInactive();
      dock.reset(state);
      publish();
    };
    startMonitor();
    // A launcher can suppress the first ShowWindow on Windows. Retry only on
    // initial launch, never when the user has chosen to minimize or use the tray.
    if (!widget.isVisible() && !widget.isMinimized()) startMonitor();
    if (smokeRestore) {
      const assert = require('node:assert/strict');
      assert.equal(dock.phase, 'DOCKED_PINNED');
      assert.equal(state.pinned, false);
      assert.equal(widget.isAlwaysOnTop(), true);
      assert.deepEqual(state.bounds, saved.bounds);
      assert.deepEqual(state.normalBounds, saved.normalBounds);
      assert.equal(state.displayId, saved.displayId);
      assert.equal(widget.getBounds().y, state.bounds.y);
      assert.deepEqual(await widget.webContents.executeJavaScript('[innerWidth,innerHeight]'),
        [state.bounds.width, state.bounds.height]);
      fs.writeFileSync(diagnosticsPath, JSON.stringify({ passed: true,
        assertions: ['saved dock, size, display and independent pins restored after restart'], runtime: describe() }));
      app.quit();
      return;
    }
    if (smoke && process.argv.includes('--dock-motion-test')) {
      // Sample the actual page on refresh callbacks without reading content
      // or moving the system cursor. No collection runs in this mode.
      const runs = [];
      const display = screen.getDisplayMatching(state.bounds);
      smokePointer = { x: state.bounds.x - 20, y: display.workArea.y };
      state.docked = true;
      place();
      publish();
      for (let i = 0; i < 6; i++) {
        dock.reset(state);
        const samples = await widget.webContents.executeJavaScript(`new Promise((resolve, reject) => {
          const start = performance.now(), samples = [];
          function frame(time) {
            const panel = document.querySelector('.floating-app');
            if (panel) {
              samples.push([time, -panel.getBoundingClientRect().top]);
              if (panel.inert && samples.length > 1) return resolve(samples);
            }
            if (time - start > 3000) return reject(new Error('Dock motion timed out'));
            requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        })`);
        const first = samples.findIndex(([, y]) => y > 0);
        runs.push(samples.slice(Math.max(0, first - 1)));
      }
      const result = { version: app.getVersion(), height: state.bounds.height, refreshHz: display.displayFrequency, runs };
      fs.writeFileSync(path.join(dataRoot, 'motion-' + process.pid + '.json'), JSON.stringify(result));
      app.quit();
      return;
    }
    void refresh();
    collectTimer = setInterval(() => { void refresh(); }, 300_000);
    if (smoke) {
      const assert = require('node:assert/strict');
      const assertions = [];
      async function captureReady(win) {
        for (let attempt = 0; ; attempt++) {
          try { return await win.webContents.capturePage(); }
          catch (error) {
            if (error.message !== 'UnknownVizError' || attempt >= 3) throw error;
            await new Promise(resolve => setTimeout(resolve, 300));
          }
        }
      }
      assert.ok(widget.isVisible(), 'Monitor did not become visible');
      assert.ok(widget.isMinimizable(), 'Windows minimization is disabled');
      assert.ok(!widget.isMinimized(), 'Monitor started minimized');
      assert.equal(BrowserWindow.getAllWindows().length, 1);
      assertions.push('one visible, minimizable monitor starts without an edge window');
      assert.equal(widget.webContents.getLastWebPreferences().nodeIntegration, false); assertions.push('sandboxed renderer without Node');
      assert.equal((await fetch(baseUrl + '/api/health')).status, 200); assertions.push('embedded loopback server and SQLite work');
      const contextMenu = makeFloatingMenu();
      assert.equal(contextMenu.getMenuItemById('close-app').label, '关闭应用');
      assert.ok(contextMenu.getMenuItemById('tray-mode') && contextMenu.getMenuItemById('minimize'));
      assertions.push('native menu separates minimizing, tray preference and quitting');
      const targetDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      state.displayId = -1; state.bounds.x = -10000; state.bounds.y = -10000;
      findWidget();
      assert.equal(state.displayId, targetDisplay.id);
      assert.deepEqual(state.bounds, initialBounds({}, targetDisplay));
      assertions.push('find monitor recentres the window on the pointer display');
      const initial = { ...state.bounds };
      repairDisplay();
      assert.deepEqual(state.bounds, initial);
      await command('toggle-pin');
      assert.ok(state.pinned && widget.isAlwaysOnTop());
      await command('toggle-pin');
      assert.ok(!state.pinned && !widget.isAlwaysOnTop());
      assertions.push('pin toggles native topmost independently from display repair');
      await store.collecting;
      assert.equal(store.health().status, 'ok'); assertions.push('bundled ccusage collection succeeds');
      assert.equal(await version({ newer: true }), NEWER_CCUSAGE_VERSION); assertions.push('second bundled ccusage release runs');
      const totals = store.dashboard({}).summary;
      assert.ok(totals.totalTokens > 0); assertions.push('real totals available to desktop');

      // Exercise the visible controls in the actual sandboxed renderer.
      const runInWindow = (win, fn, arg) => win.webContents.executeJavaScript(`(${fn})(${JSON.stringify(arg)})`);
      async function waitFor(check, label, limit = 10_000) {
        const deadline = Date.now() + limit;
        do {
          const result = await check();
          if (result) return result;
          await new Promise(resolve => setTimeout(resolve, 50));
        } while (Date.now() < deadline);
        assert.fail(label);
      }
      await waitFor(() => runInWindow(widget, () => {
        const control = document.querySelector('[aria-label="最小化到任务栏"]');
        if (!control || control.disabled) return false;
        control.click();
        return true;
      }), 'Monitor minimize control missing');
      await waitFor(() => widget.isMinimized(), 'Native minimize did not occur');
      repairDisplay();
      assert.ok(widget.isMinimized());
      assert.deepEqual(state.bounds, initial);
      assert.equal(BrowserWindow.getAllWindows().length, 1);
      widget.restore();
      await waitFor(() => !widget.isMinimized() && widget.isVisible(), 'Native restore did not return to monitor');
      assert.deepEqual(state.bounds, initial);
      assertions.push('minus button minimizes to Windows and restore preserves position without a strip');
      contextMenu.getMenuItemById('tray-mode').click();
      assert.ok(state.toTray);
      await command('minimize');
      assert.ok(!widget.isVisible() && !widget.isMinimized());
      tray.emit('click');
      await waitFor(() => widget.isVisible(), 'Tray click did not reveal the monitor');
      contextMenu.getMenuItemById('tray-mode').click();
      assert.ok(!state.toTray);
      assertions.push('optional tray mode hides the monitor and the tray click restores it');
      async function preview(win, name) {
        if (process.env.AI_USAGE_SMOKE_PREVIEW !== '1') return;
        win.show();
        win.focus();
        await runInWindow(win, () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
        fs.writeFileSync(path.join(dataRoot, name + '.png'), (await captureReady(win)).toPNG());
      }
      const today = dateIn(store.timezone);
      const customDate = '2024-02-29';
      let fullWindow;
      const detected = sortAgents(store.sources().map(source => source.agent));
      const ledgerAgent = store.dashboard({ until: today }).daily.at(-1)?.agents[0].agent;
      assert.ok(ledgerAgent, 'The native ledger check requires usage for one detected source');
      await waitFor(() => runInWindow(widget, agents => document.querySelectorAll('.agent-card').length === agents.length
        && agents.every(agent => document.querySelector('.agent-card.' + agent)), detected), 'The monitor must show one card per detected source');
      const pick = i => detected[i % detected.length];
      for (const [index, agent, length] of [[0, pick(0), 1], [1, pick(1), 3], [2, pick(2), 7], [3, ledgerAgent, 30], [4, pick(0), 1]]) {
        await runInWindow(widget, index => { document.querySelectorAll('.presets button')[index].click(); }, index);
        if (index === 4) {
          await waitFor(() => runInWindow(widget, () => Boolean(document.querySelector('.custom-date input'))), 'Custom date entry did not open');
          await runInWindow(widget, date => {
            const input = document.querySelector('.custom-date input');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, date);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }, customDate);
        }
        const end = index === 4 ? customDate : today;
        const start = new Date(`${end}T12:00:00Z`);
        start.setUTCDate(start.getUTCDate() - length + 1);
        const expected = { agent, since: start.toISOString().slice(0, 10), until: end };
        await waitFor(() => runInWindow(widget, ({ index, expected, length, count }) => {
          const button = document.querySelectorAll('.presets button')[index];
          const link = document.querySelector(`.agent-card.${expected.agent} .agent-card-link`);
          if (button.getAttribute('aria-pressed') !== 'true' || !link) return false;
          const params = new URL(link.href).searchParams;
          return Object.entries(expected).every(([key, value]) => params.get(key) === value)
            && document.querySelectorAll('.card-trend').length === (length === 1 ? 0 : count);
        }, { index, expected, length, count: detected.length }), 'Floating date range, trend count or card link was incorrect');
        if (index === 2) {
          await waitFor(() => runInWindow(widget, () => {
            const panel = document.querySelector('.widget-content'), cards = [...document.querySelectorAll('.agent-card')];
            if (panel.querySelector('.range-line small, .failure') || !panel.querySelector('.card-trend canvas')) return false;
            // Three sources fit the default panel. More of them scroll.
            return panel.scrollWidth <= panel.clientWidth
              && (cards.length > 3 || innerHeight < 718 || innerWidth < 472 || panel.scrollHeight <= panel.clientHeight + 1)
              && cards.every(card => card.scrollWidth <= card.clientWidth + 1);
          }), 'Floating cards did not fit inside the default panel');
          const snapshot = store.dashboard({ since: expected.since, until: expected.until });
          const included = row => detected.includes(row.agent);
          const total = snapshot.agents.filter(included).reduce((n, row) => n + row.totalTokens, 0);
          const modelCount = snapshot.models.filter(included).length;
          assert.equal(await runInWindow(widget, () => document.querySelector('.total-value').textContent), total.toLocaleString('en-US'));
          await preview(widget, 'cards');
          await runInWindow(widget, agent => document.querySelector(`.agent-card.${agent} summary`).click(), agent);
          await waitFor(() => runInWindow(widget, agent => document.querySelector(`.${agent} .usage-detail`).open, agent), 'Agent detail did not expand');
          await runInWindow(widget, () => document.querySelector('.view-switch button:last-child').click());
          await waitFor(() => runInWindow(widget, count => document.querySelectorAll('.model-list details').length === count, modelCount),
            'Models did not reflect the selected seven days');
          await command('minimize');
          await waitFor(() => widget.isMinimized(), 'Repeated minimize failed');
          reveal();
          await waitFor(() => runInWindow(widget, () => document.querySelector('.model-list')
            && document.querySelectorAll('.presets button')[2].getAttribute('aria-pressed') === 'true'), 'Minimizing reset the period or view');
          await runInWindow(widget, () => document.querySelector('.view-switch button').click());
          await waitFor(() => runInWindow(widget, agent => !!document.querySelector(`.agent-card.${agent} .agent-card-link`), agent), 'Returning to tools failed');
          assertions.push('exact seven-day total, expandable rows and the model view survive native minimize and restore');
        }
        await runInWindow(widget, agent => { document.querySelector(`.agent-card.${agent} .agent-card-link`).click(); }, agent);
        await waitFor(async () => {
          if (!dashboard || dashboard.isDestroyed() || !dashboard.isVisible() || dashboard.webContents.isLoadingMainFrame()) return false;
          if (!dashboard.webContents.getURL().endsWith(`/?${new URLSearchParams(expected)}`)) return false;
          return runInWindow(dashboard, ({ agent, since, until }) => {
            const dates = document.querySelectorAll('.filters input[type=date]');
            return document.querySelector('.filter-controls select')?.value === agent && dates[0]?.value === since && dates[1]?.value === until;
          }, expected);
        }, `Full dashboard did not apply the ${agent} card’s date filters (${expected.since} to ${expected.until})`);
        if (index === 3) {
          const latestDay = store.dashboard(expected).daily.at(-1);
          assert.ok(latestDay, 'No recent source data for the ledger fixture');
          await waitFor(() => runInWindow(dashboard, ({ date, tokens }) => {
            const first = document.querySelector('#ledger tbody tr');
            return first?.querySelector('time')?.dateTime === date
              && first.querySelector('td:nth-child(3) .number')?.title === tokens;
          }, { date: latestDay.date, tokens: latestDay.totalTokens.toLocaleString('en-US') }), 'Daily ledger differs from filtered usage');
          assertions.push('filtered daily ledger shows the latest recorded date and exact raw tokens');
        }
        if (fullWindow) assert.equal(dashboard, fullWindow);
        else fullWindow = dashboard;
      }
      assertions.push('one card and trend per detected source for 3/7/30 days and no trends for a single day');
      assertions.push('source links open and reuse the native dashboard with the selected agent and dates');

      const loadURL = dashboard.loadURL;
      try {
        dashboard.loadURL = async () => { throw new Error('Synthetic dashboard load failure'); };
        await assert.rejects(openDashboard(new URLSearchParams({ agent: pick(0), since: today, until: today })), /Synthetic dashboard load failure/);
      } finally { dashboard.loadURL = loadURL; }
      await command('show-dashboard');
      assert.equal(dashboard.webContents.getURL(), `${baseUrl}/`);
      assertions.push('the ordinary dashboard entry recovers after a failed card navigation');
      const comparisonResponse = await fetch(baseUrl + '/api/period-comparison');
      assert.equal(comparisonResponse.status, 200);
      const comparison = await comparisonResponse.json();
      assert.equal(comparison.timezone, store.timezone);
      assert.ok(comparison.agents.length > 0 && comparison.current.until < comparison.today);
      assert.ok(JSON.stringify(comparison) === JSON.stringify(store.periodComparison()), 'Comparison did not match the local SQLite snapshot');
      assertions.push('the embedded API reads the two closed weeks from SQLite');
      const agentCount = comparison.agents.length;
      const periods = [comparison.current, comparison.previous].map(({ since, until }) => `${since} 至 ${until}`);
      await waitFor(() => runInWindow(dashboard, ({ agentCount, periods }) => {
        const panel = document.querySelector('.comparison');
        const ranges = [...(panel?.querySelectorAll('.comparison-ranges dd') ?? [])];
        return ranges.length === 2 && ranges.every((item, i) => item.textContent === periods[i])
          && panel.querySelectorAll('tbody tr').length === agentCount
          && panel.querySelectorAll('tbody .comparison-delta').length === agentCount * 3;
      }, { agentCount, periods }), 'The packaged dashboard did not render both periods and all three metric comparisons');
      assertions.push('the packaged renderer shows both comparison periods and three metrics per agent');
      await waitFor(() => runInWindow(dashboard, () => document.querySelectorAll('.kpi').length === 8
        && document.querySelector('.trend svg.recharts-surface') && document.querySelector('.check-button')
        && document.querySelector('#trend').getBoundingClientRect().top < document.querySelector('#comparison').getBoundingClientRect().top),
      'Dashboard metrics, trend and repair control did not load');
      await waitFor(() => runInWindow(dashboard, () => !!document.querySelector('.trend .recharts-bar-rectangle')
        && document.querySelectorAll('.ledger tbody tr').length > 0), 'Stacked daily usage and ledger failed to load');
      await preview(dashboard, 'overview');
      await runInWindow(dashboard, () => document.querySelector('.chart-controls .segmented button:nth-child(2)').click());
      await waitFor(() => runInWindow(dashboard, () => !!document.querySelector('.trend .recharts-area-curve')), 'Line chart did not load');
      await runInWindow(dashboard, () => document.querySelector('.chart-controls .segmented:nth-child(2) button:nth-child(2)').click());
      await waitFor(() => runInWindow(dashboard, () => document.querySelectorAll('.trend .recharts-area-curve').length === 1
        && document.querySelector('.chart-key').textContent.includes('合计')), 'Combined series did not load');
      assertions.push('the trend view switches from source bars to lines and combined usage with a daily ledger');
      assertions.push('dashboard starts with metrics and chart and offers self-check');
      const wide = { ...state.bounds };
      widget.show();
      widget.focus();
      widget.setBounds({ ...wide, width: 390 });
      await waitFor(() => runInWindow(widget, count => {
        const cards = document.querySelectorAll('.agent-card');
        return innerWidth < 450 && cards.length === count && (count < 2 || cards[1].getBoundingClientRect().top >= cards[0].getBoundingClientRect().bottom)
          && [...document.querySelectorAll('.floating-app,.widget-content,.agent-card')].every(el => el.scrollWidth <= el.clientWidth + 1);
      }, detected.length), 'Narrow floating layout missing or overflowing');
      widget.setBounds(wide);
      await waitFor(() => runInWindow(widget, size => innerWidth === size.width && innerHeight === size.height, wide),
        'Narrow layout did not return to normal size, native bounds ' + JSON.stringify(widget.getBounds()));
      assertions.push('narrow cards stack without horizontal overflow');
      const sourceResponse = await fetch(baseUrl + '/api/source-details');
      assert.equal(sourceResponse.status, 200);
      const sources = await sourceResponse.json();
      assert.deepEqual(sources.map(source => source.agent), detected);
      assert.ok(sources.every(source => source.label && (source.status !== 'ok' || source.lastSuccess)));
      await waitFor(() => runInWindow(widget, sources => sources.every(source => {
        const card = document.querySelector(`.agent-card.${source.agent} .agent-source`);
        return card?.querySelector('strong')?.textContent === source.label
          && (card.querySelector('time')?.dateTime ?? null) === source.lastSuccess;
      }), sources), 'The packaged floating cards did not render their source labels and success times');
      assertions.push('the packaged source status route and floating cards show per-agent state and success time');
      await waitFor(() => runInWindow(widget, () => {
        const button = document.querySelector('button[aria-label="自检与修复"]');
        if (!button || button.disabled) return false;
        button.click();
        return true;
      }), 'The packaged floating self-check button is unavailable');
      await waitFor(() => runInWindow(widget, count => {
        const report = document.querySelector('section[aria-label="自检结果"]');
        return report?.querySelectorAll('li').length === count;
      }, detected.length), 'The floating self-check did not render a completed report', 90_000);
      const check = await (await fetch(baseUrl + '/api/self-check')).json();
      assert.equal(check.status, 'complete');
      assert.deepEqual(check.sources.map(source => source.agent), detected);
      assertions.push('the floating self-check button runs a checked collection and renders per-source results');
      assert.ok(check.id);
      assert.ok(await runInWindow(widget, count => {
        const dialog = document.querySelector('dialog');
        if (!dialog.open) return false;
        dialog.querySelector('.check-footer button').click();
        if (dialog.open) return false;
        document.querySelector('.report-link').click();
        return dialog.open && dialog.querySelectorAll('li').length === count;
      }, detected.length));
      const reopened = await (await fetch(baseUrl + '/api/self-check')).json();
      assert.equal(reopened.id, check.id);
      assert.equal(reopened.status, 'complete');
      assertions.push('a completed report can be reopened without launching a new check');
      await runInWindow(dashboard, () => document.querySelector('.check-button').click());
      await waitFor(() => runInWindow(dashboard, count => {
        const dialog = document.querySelector('dialog[open]');
        return dialog?.querySelectorAll('li').length === count;
      }, detected.length), 'Dashboard self-check did not complete', 90_000);
      const next = await (await fetch(baseUrl + '/api/self-check')).json();
      assert.equal(next.status, 'complete');
      assert.notEqual(next.id, check.id);
      assert.ok(await runInWindow(dashboard, sources => {
        const results = document.querySelectorAll('dialog[open] li');
        return sources.every((source, i) => results[i].querySelector('b').textContent === source.name
          && results[i].querySelector('strong').textContent.includes(source.label));
      }, next.sources.map(source => ({ ...source, name: agentInfo(source.agent).name }))));
      assertions.push('the dashboard starts a fresh check and displays every detected source');
      // Real HWND and renderer, with synthetic drag events and cursor coordinates.
      // Never move the user's system pointer or click outside the test instance.
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const drop = gap => {
        widget.emit('will-move');
        widget.setBounds({ ...initial, y: targetDisplay.workArea.y + gap });
        widget.emit('moved');
      };
      const outside = { x: initial.x - 10, y: targetDisplay.workArea.y };
      smokePointer = outside;
      drop(8);
      assert.ok(state.docked && !state.dockPinned && widget.isAlwaysOnTop());
      const dockedBounds = widget.getBounds();
      assert.equal(dockedBounds.y, targetDisplay.workArea.y);
      assert.equal(state.bounds.height, initial.height);
      assert.equal(state.bounds.width, initial.width);
      await delay(680);
      assert.deepEqual(await runInWindow(widget, () => [innerWidth, innerHeight]), [initial.width, initial.height]);
      assert.equal(dock.phase, 'DOCKED_EXPANDED', 'self-check dialog must hold the panel');
      widget.focus();
      await runInWindow(widget, () => {
        document.querySelector('dialog').close();
        document.querySelector('.custom-date input').focus();
      });
      await delay(680);
      assert.equal(dock.phase, 'DOCKED_EXPANDED', 'date editing must hold the panel');
      assertions.push('top drop preserves size, with dialog and date focus guarding auto-hide');
      await runInWindow(widget, () => document.activeElement.blur());
      dashboard.focus();
      await waitFor(() => dock.phase === 'DOCKED_HIDDEN', 'Monitor did not collapse');
      await waitFor(() => runInWindow(widget, () => {
        const main = document.querySelector('.floating-app');
        const tab = document.querySelector('.dock-tab').getBoundingClientRect();
        return main.inert && main.getBoundingClientRect().bottom === 0 && tab.width === 120 && tab.height === 24
          && tab.y === 0 && tab.x === (innerWidth - 120) / 2 && document.elementFromPoint(innerWidth / 2, 10).closest('.dock-tab') !== null;
      }), 'Hidden monitor did not render the centered tab');
      assert.ok(widget.isVisible() && !widget.isMinimized());
      assert.equal(BrowserWindow.getAllWindows().length, 2);
      assert.deepEqual(widget.getBounds(), dockedBounds);
      assertions.push('hidden monitor retains the same unminimized window and only the 120 by 24 tab in view');
      // A correct DOM rectangle and native input region can still leave an
      // opaque backing over the desktop. Check the rendered alpha separately.
      async function checkTabPixels() {
        const image = await captureReady(widget);
        const { width, height } = image.getSize();
        const pixels = image.toBitmap();
        assert.ok(width && height && pixels.length === width * height * 4);
        const tabWidth = 120 * width / state.bounds.width;
        const tabHeight = 24 * height / state.bounds.height;
        let visible = 0, outside = 0;
        for (let i = 3, p = 0; i < pixels.length; i += 4, p++) {
          if (!pixels[i]) continue;
          visible++;
          if (Math.abs(p % width + 0.5 - width / 2) > tabWidth / 2 + 1
            || Math.floor(p / width) >= Math.ceil(tabHeight) + 1) outside++;
        }
        assert.equal(outside, 0, 'Opaque pixels outside the collapsed tab: ' + outside);
        assert.ok(visible > tabWidth * tabHeight * 0.9, 'Collapsed tab disappeared');
      }
      await checkTabPixels();
      assertions.push('collapsed pixels are transparent outside the visible tab');
      const last = store.health().lastSuccess;
      const duringHide = refresh();
      assert.equal(store.collecting, duringHide);
      await duringHide;
      assert.equal(store.health().status, 'ok');
      assert.ok(store.health().lastSuccess > last && dock.phase === 'DOCKED_HIDDEN');
      assertions.push('the existing collector updates the memory database while the monitor remains collapsed');
      const hover = async point => {
        smokePointer = point;
        await runInWindow(widget, entering => document.documentElement.dispatchEvent(
          new PointerEvent(entering ? 'pointerenter' : 'pointerleave')), point !== outside);
      };
      const center = { x: dockedBounds.x + Math.floor(dockedBounds.width / 2), y: dockedBounds.y + 10 };
      assert.ok(dashboard.isFocused() && !widget.isFocused(), 'Focus baseline missing');
      await hover(center);
      await waitFor(() => dock.phase === 'DOCKED_EXPANDED', 'Hover did not expand the monitor');
      await delay(650);
      assert.equal(dock.phase, 'DOCKED_EXPANDED');
      assert.ok(dashboard.isFocused() && !widget.isFocused(), 'Hover stole dashboard focus');
      const expandedPixels = (await captureReady(widget)).toBitmap();
      assert.ok(expandedPixels.length && expandedPixels.every((value, i) => i % 4 !== 3 || value === 255),
        'Expanded monitor must paint the entire surface');
      assert.deepEqual(widget.getBounds(), dockedBounds);
      assert.equal(await runInWindow(widget, () => document.querySelector('.custom-date input').value), customDate);
      assert.equal(store.health().collecting, false);
      assertions.push('tab dwell reveals without focus transfer, size change, selection reset or another active collection');
      await runInWindow(widget, () => document.querySelector('.pin').click());
      await waitFor(() => dock.phase === 'DOCKED_PINNED', 'Pin button did not fix the monitor');
      await hover(outside);
      await delay(650);
      assert.equal(dock.phase, 'DOCKED_PINNED');
      assert.equal(state.pinned, false);
      const dockTop = makeFloatingMenu().getMenuItemById('dock-top');
      dockTop.click();
      assert.ok(!widget.isAlwaysOnTop() && state.dockPinned);
      dockTop.click();
      assert.ok(widget.isAlwaysOnTop() && state.dockPinned);
      assertions.push('docked topmost can be disabled independently of both pin preferences');
      saveSettings(); // Only the separate desktop-smoke directory is used here.
      await runInWindow(widget, () => document.querySelector('.pin').click());
      await waitFor(() => dock.phase === 'DOCKED_HIDDEN', 'Unpin did not rearm hiding');
      await command('minimize');
      await waitFor(() => widget.isMinimized(), 'Minimizing a collapsed monitor failed');
      reveal();
      await waitFor(() => widget.isVisible() && !widget.isMinimized(), 'Restoring dock failed');
      widget.emit('will-move');
      await delay(680);
      assert.equal(dock.phase, 'DOCKED_EXPANDED');
      widget.setBounds(initial);
      widget.emit('moved');
      if (initial.y - targetDisplay.workArea.y > 24) {
        assert.equal(dock.phase, 'FLOATING');
        assert.ok(!widget.isAlwaysOnTop());
        assertions.push('dragging clear restores the ordinary floating level');
      }
      for (const other of screen.getAllDisplays().filter(d => d.id !== targetDisplay.id)) {
        const start = initialBounds({}, other);
        widget.emit('will-move');
        widget.setBounds({ ...start, y: other.workArea.y + 6 });
        widget.emit('moved');
        await waitFor(() => dock.phase === 'DOCKED_HIDDEN', 'Monitor did not hide on a different display');
        const actual = widget.getBounds();
        assert.equal(screen.getDisplayMatching(actual).id, other.id);
        assert.equal(state.displayId, other.id);
        assert.equal(actual.y, other.workArea.y);
        assert.deepEqual([state.bounds.width, state.bounds.height], [start.width, start.height]);
        await waitFor(() => runInWindow(widget, () => document.querySelector('.floating-app').inert),
          'Second display did not finish hiding');
        await checkTabPixels();
        await hover({ x: state.bounds.x + Math.floor(start.width / 2), y: state.bounds.y + 10 });
        await waitFor(() => dock.phase === 'DOCKED_EXPANDED', 'Tab did not reveal on the other display');
        assert.deepEqual(widget.getBounds(), actual);
        await hover(outside);
        assertions.push('docking and hover on another display at scale ' + other.scaleFactor);
      }
      assertions.push('pin, unpin, native minimize, restore and a paused drag use the same monitor');
      fs.writeFileSync(diagnosticsPath, JSON.stringify({ passed: true, assertions, runtime: describe() }, null, 2));
      app.quit();
    }
  }).catch(error => {
    const message = `桌面应用启动失败：${error.message}`;
    if (smoke) { fs.writeFileSync(diagnosticsPath, JSON.stringify({ passed: false, error: message, runtime: state ? describe() : null })); app.exit(1); }
    else { dialog.showErrorBox('AI Usage Dashboard', message); app.quit(); }
  });
}
app.on('before-quit', event => {
  if (stopped) return;
  event.preventDefault();
  if (stopping) return;
  stopping = true; clearInterval(collectTimer);
  disposeWindowEvents?.();
  shutdown.abort();
  for (const win of [widget, dashboard]) if (win && !win.isDestroyed()) win.destroy();
  const exitDeadline = setTimeout(() => app.exit(0), 3000);
  void (async () => {
    if (store?.collecting) await store.collecting;
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    store?.close(); tray?.destroy(); clearTimeout(exitDeadline); stopped = true; app.quit();
  })();
});
