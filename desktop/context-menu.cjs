'use strict';

function floatingMenuTemplate(state, actions) {
  return [
    { id: 'minimize', label: state.toTray ? '收至系统托盘' : '最小化到任务栏', click: actions.minimize },
    { id: 'tray-mode', label: '减号和 Esc 收至托盘', type: 'checkbox', checked: state.toTray, click: actions.toggleTray },
    { id: 'pin', label: state.docked ? '固定展开' : '窗口置顶', type: 'checkbox',
      checked: state.docked ? state.dockPinned : state.pinned, click: actions.togglePin },
    ...(state.docked ? [{ id: 'dock-top', label: '停靠时置顶', type: 'checkbox',
      checked: state.dockTop, click: actions.toggleDockTop }] : []),
    { id: 'dashboard', label: '打开完整看板', click: actions.dashboard },
    { type: 'separator' },
    { id: 'close-app', label: '关闭应用', click: actions.quit },
  ];
}
function bindFloatingContextMenu(win, openMenu) {
  // Drag regions use Windows' system menu; normal HTML uses Chromium's context menu.
  const show = event => { event.preventDefault(); openMenu(win); };
  win.on('system-context-menu', show);
  win.webContents.on('context-menu', show);
}
module.exports = { floatingMenuTemplate, bindFloatingContextMenu };
