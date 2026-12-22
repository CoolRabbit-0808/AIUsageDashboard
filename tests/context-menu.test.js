import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import context from '../desktop/context-menu.cjs';

test('both Windows caption and HTML right-click suppress default menus and open the same application menu', () => {
  const window = new EventEmitter(); window.webContents = new EventEmitter();
  let prevented = 0, opened = 0;
  context.bindFloatingContextMenu(window, owner => { assert.equal(owner, window); opened++; });
  const event = { preventDefault() { prevented++; } };
  window.emit('system-context-menu', event, { x: 100, y: 100 });
  window.webContents.emit('context-menu', event, { x: 1, y: 1 });
  assert.equal(prevented, 2); assert.equal(opened, 2);
});
test('taskbar minimize, tray preference, pin and exit are independent actions', () => {
  const calls = [];
  const actions = Object.fromEntries(['quit','minimize','togglePin','dashboard','toggleTray'].map(key => [key, () => calls.push(key)]));
  const items = context.floatingMenuTemplate({ pinned: true, toTray: false }, actions);
  const get = id => items.find(item => item.id === id);
  assert.equal(get('minimize').label, '最小化到任务栏');
  assert.equal(get('pin').checked, true);
  assert.equal(get('tray-mode').checked, false);
  for (const id of ['minimize', 'tray-mode', 'pin', 'close-app']) get(id).click();
  assert.deepEqual(calls, ['minimize', 'toggleTray', 'togglePin', 'quit']);
  assert.equal(context.floatingMenuTemplate({ toTray: true }, actions)[0].label, '收至系统托盘');
  assert.ok(items.every(item => !item.label?.includes('边缘')));
});
