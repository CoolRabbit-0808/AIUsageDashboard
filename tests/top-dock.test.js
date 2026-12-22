import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import placement from '../desktop/placement.cjs';
import dock from '../desktop/top-dock.cjs';
import menu from '../desktop/context-menu.cjs';

const { restorePlacement, afterDrag, dockShape, hitTest } = placement;
const left = { id: 2, scaleFactor: 1.5, workArea: { x: -1280, y: -160, width: 1280, height: 900 } };
const primary = { id: 1, scaleFactor: 1, workArea: { x: 0, y: 40, width: 1920, height: 1000 } };
const point = (display, dy) => ({ x: display.workArea.x + 33, y: display.workArea.y + dy, width: 444, height: 612 });
const floating = restorePlacement({}, [left, primary], primary);
const snapped = afterDrag(floating, point(left, 12), left);

test('only a drop at the top snaps, with separate arrival and departure thresholds in DIPs', () => {
  for (const display of [primary, left]) {
    const drop = (dy, state = floating) => afterDrag(state, point(display, dy), display);
    assert.equal(drop(13).docked, false);
    assert.equal(drop(12).docked, true);
    assert.equal(drop(-200).docked, false);
    assert.equal(drop(-13).docked, false);
    assert.equal(afterDrag(floating, point(display, -26), display, { y: display.workArea.y }).docked, true);
    assert.equal(afterDrag(floating, point(display, -200), display, { y: display.workArea.y }).docked, false);
    assert.deepEqual(drop(12).bounds, point(display, 0));
    assert.equal(drop(0).dockPinned, false);
    assert.deepEqual(drop(5).normalBounds, floating.bounds);
    const fixed = { ...drop(5), dockPinned: true };
    assert.equal(drop(24, fixed).dockPinned, true);
    assert.equal(drop(25, fixed).docked, false);
    assert.deepEqual(drop(25, fixed).normalBounds, point(display, 25));
    for (const x of [display.workArea.x, display.workArea.x + display.workArea.width - 444]) {
      assert.equal(afterDrag(floating, { ...point(display, 300), x }, display).docked, false);
    }
    const atTop = { bounds: point(display, 0), displayId: display.id, pinned: true };
    assert.equal(restorePlacement(atTop, [display], display).docked, false);
  }
});

test('saved docking, independent pin and normal dimensions survive restart, work area changes and display removal', () => {
  const settings = JSON.parse(JSON.stringify({ ...snapped, dockPinned: true }));
  assert.deepEqual(restorePlacement(settings, [left, primary], primary), settings);
  const smaller = { ...left, workArea: { x: -800, y: -100, width: 800, height: 550 } };
  assert.deepEqual(restorePlacement(settings, [smaller, primary], primary).bounds,
    { x: -800, y: -100, width: 444, height: 550 });
  const limited = restorePlacement(settings, [smaller, primary], primary);
  const back = restorePlacement(JSON.parse(JSON.stringify(limited)), [left, primary], primary);
  assert.equal(back.bounds.height, 612);
  assert.equal(back.bounds.width, 444);
  const recovered = restorePlacement(settings, [primary], primary);
  assert.equal(recovered.displayId, primary.id);
  assert.equal(recovered.bounds.y, 40);
  assert.ok(recovered.bounds.x >= 0 && recovered.bounds.x + recovered.bounds.width <= 1920);
  const free = afterDrag(settings, point(left, 25), left);
  assert.deepEqual(restorePlacement(free, [left, primary], primary), free);
  const smallFree = restorePlacement(free, [smaller, primary], primary);
  assert.equal(smallFree.bounds.height, 550);
  assert.equal(restorePlacement(smallFree, [left, primary], primary).bounds.height, 612);
  assert.equal(restorePlacement({ docked: true, bounds: { x: null } }, [left], left).docked, false);
  assert.equal(restorePlacement({ ...settings, edge: 'top' }, [left], left).docked, false);
  assert.equal(menu.floatingMenuTemplate({ ...settings, pinned: false }, {}).find(x => x.id === 'pin').checked, true);
  assert.equal(menu.floatingMenuTemplate({ ...snapped, pinned: true }, {}).find(x => x.id === 'pin').checked, false);
});

test('native shape and hit test agree on the centered tab, a partial frame and the original window', () => {
  const b = snapped.bounds;
  assert.deepEqual(dockShape(b, 0), [{ x: 162, y: 0, width: 120, height: 24 }]);
  const hit = (x, y, progress = 0) => hitTest(b, progress, { x: b.x + x, y: b.y + y });
  assert.ok(hit(162, 0) && hit(281, 23));
  assert.ok(!hit(161, 0) && !hit(282, 23) && !hit(200, 24));
  assert.ok(hit(0, 305, .5) && !hit(0, 306, .5) && hit(162, 306, .5));
  assert.deepEqual(dockShape(b, 1), []);
  assert.ok(hit(443, 611, 1) && !hit(444, 611, 1));
});

const preload = readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');

function harness(reduced = false, interval = 16) {
  let now = 0, over = false, pending, refresh;
  const frames = [], messages = [];
  let slide;
  // Exercise the real sandboxed preload with a deterministic display clock.
  const ipcRenderer = {
    on(name, callback) { if (name === 'desktop:slide') slide = callback; },
    send(name, id, value) {
      assert.equal(name, 'desktop:dock-frame');
      messages.push({ id, value });
      if (controller.frame(id, value)) frames.push(value);
    },
  };
  runInNewContext(preload, {
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld() {} } }),
    window: { addEventListener() {} },
    document: { getElementById: () => ({ style: {} }), querySelector: () => ({}),
      documentElement: { toggleAttribute() {} } },
    performance: { now: () => now },
    requestAnimationFrame(fn) { return refresh = { at: now + interval, fn: () => fn(now) }; },
    cancelAnimationFrame(id) { if (id === refresh) refresh = undefined; },
  });
  const controller = dock.createTopDock({
    inside: () => over, reducedMotion: () => reduced,
    timers: {
      setTimeout(fn, ms) {
        assert.equal(pending, undefined, 'overlapping timers');
        return pending = { at: now + ms, fn };
      },
      clearTimeout(timer) { if (timer === pending) pending = undefined; },
    },
    paint(fraction, motion) {
      frames.push(fraction);
      slide(null, 718, fraction, motion);
    },
  });
  const tick = ms => {
    const end = now + ms;
    while (pending && Math.min(pending.at, refresh?.at ?? Infinity) <= end) {
      const event = refresh && refresh.at < pending.at ? refresh : pending;
      now = event.at;
      if (event === pending) pending = undefined;
      else refresh = undefined;
      event.fn();
    }
    now = end;
  };
  const hover = (value, emit = true) => { over = value; if (emit) controller.check(); };
  controller.reset(snapped);
  return { controller, frames, messages, hover, tick, pending: () => pending, refresh: () => refresh };
}

test('400 ms leave, 280 ms smooth hide, 100 ms continuous dwell, 250 ms cubic reveal and pointer hold', () => {
  const { controller: c, hover, tick, pending } = harness();
  tick(399);
  assert.equal(c.phase, 'DOCKED_EXPANDED');
  tick(1);
  assert.equal(c.phase, 'HIDING');
  tick(80);
  const t = 80 / 280;
  assert.equal(c.fraction, 1 - t * t * (3 - 2 * t));
  tick(200);
  assert.equal(c.phase, 'DOCKED_HIDDEN');
  assert.equal(pending(), undefined);
  hover(true);
  tick(99);
  hover(false);
  tick(200);
  assert.equal(c.phase, 'DOCKED_HIDDEN');
  hover(true);
  tick(70);
  hover(true);
  tick(30);
  assert.equal(c.phase, 'EXPANDING');
  tick(80);
  assert.equal(c.fraction, 1 - (1 - 80 / 250) ** 3);
  tick(170);
  assert.equal(c.phase, 'DOCKED_EXPANDED');
  tick(10000);
  assert.equal(pending(), undefined);
  assert.equal(c.fraction, 1);
});

test('hide follows display cadence, slows at both ends and has a fixed deadline', () => {
  for (const hz of [60, 120, 240]) {
    const { controller, frames, tick, refresh } = harness(false, 1000 / hz);
    tick(400);
    frames.length = 0;
    tick(279);
    assert.equal(controller.phase, 'HIDING');
    assert.equal(frames.length, Math.floor(279 * hz / 1000));
    tick(1);
    const steps = frames.map((v, i) => (i ? frames[i - 1] : 1) - v);
    assert.ok(steps.every(step => step > 0 && step <= 1.5 * 1000 / hz / 280));
    assert.ok(steps[0] < Math.max(...steps) / 4 && steps.at(-1) < Math.max(...steps) / 4);
    assert.equal(controller.phase, 'DOCKED_HIDDEN');
    assert.equal(refresh(), undefined);
  }
});

test('missing, invalid and stale frame messages cannot overwrite a slide', () => {
  const { controller: c, messages, tick, hover } = harness(false, 100);
  tick(500);
  const { id, value } = messages[0];
  for (const v of [value, 1, 1.1, -1, NaN, null, '0']) assert.equal(c.frame(id, v), false);
  assert.equal(c.fraction, value);
  hover(true);
  assert.equal(c.frame(id, 0), false);
  tick(100);
  assert.equal(c.phase, 'DOCKED_EXPANDED');
  assert.equal(c.fraction, 1);
  const stalled = harness(false, Infinity);
  stalled.tick(680);
  assert.equal(stalled.controller.phase, 'DOCKED_HIDDEN');
  assert.equal(stalled.controller.fraction, 0);
  assert.equal(stalled.refresh(), undefined);
});

test('rapid crossings reverse the current position without queuing, stale events or jumping', () => {
  const { controller: c, hover, tick, pending } = harness();
  const stale = pending();
  hover(true);
  stale.fn();
  assert.equal(c.phase, 'DOCKED_EXPANDED');
  for (let i = 0; i < 25; i++) {
    hover(false);
    tick(544);
    const partial = c.fraction;
    assert.ok(partial > 0 && partial < 1);
    hover(true);
    assert.equal(c.phase, 'EXPANDING');
    assert.equal(c.fraction, partial);
    hover(false);
    tick(12);
    hover(true);
    tick(250);
    assert.equal(c.phase, 'DOCKED_EXPANDED');
    assert.equal(pending(), undefined);
  }
});

test('overlapping drag, page and menu holds, pin and unpin always rearm from a fresh leave delay', () => {
  const { controller: c, tick, pending } = harness();
  tick(390);
  for (const reason of ['drag', 'menu', 'page']) c.hold(reason, true);
  for (const reason of ['drag', 'menu', 'page']) {
    tick(1000);
    assert.equal(c.phase, 'DOCKED_EXPANDED');
    c.hold(reason, false);
  }
  tick(399);
  assert.equal(c.fraction, 1);
  c.pin(true);
  tick(2000);
  assert.equal(c.phase, 'DOCKED_PINNED');
  assert.equal(pending(), undefined);
  c.pin(false);
  tick(500);
  assert.equal(c.phase, 'HIDING');
  c.pin(true);
  tick(250);
  assert.equal(c.phase, 'DOCKED_PINNED');
  assert.equal(c.fraction, 1);
});

test('reduced motion keeps dwell delays, deadlines recheck position and hidden tab click expands', () => {
  const { controller: c, tick, hover } = harness(true);
  hover(true, false);
  tick(400);
  assert.equal(c.phase, 'DOCKED_EXPANDED');
  hover(false);
  tick(399);
  assert.equal(c.fraction, 1);
  tick(1);
  assert.equal(c.phase, 'DOCKED_HIDDEN');
  hover(true);
  hover(false, false);
  tick(100);
  assert.equal(c.fraction, 0);
  c.reveal();
  assert.equal(c.fraction, 1);
});

test('explicit minimize, undock and disposal invalidate dwell and animation callbacks', () => {
  const { controller: c, tick, hover, frames, pending } = harness();
  tick(680);
  hover(true);
  c.reset(snapped, true);
  hover(false);
  tick(5000);
  assert.equal(pending(), undefined);
  c.reset(snapped);
  tick(490);
  assert.equal(c.phase, 'HIDING');
  c.reset(floating);
  tick(5000);
  assert.equal(c.phase, 'FLOATING');
  assert.equal(c.fraction, 1);
  assert.equal(pending(), undefined);
  c.reset(snapped);
  const stale = pending(), size = frames.length;
  c.dispose();
  stale.fn();
  c.reset(snapped);
  c.check();
  tick(5000);
  assert.equal(frames.length, size);
  assert.equal(pending(), undefined);
});
