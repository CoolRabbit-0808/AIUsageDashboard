import test from 'node:test';
import assert from 'node:assert/strict';
import placement from '../desktop/placement.cjs';

const { PANEL_SIZE, initialBounds, fit } = placement;
const display = { id: 88, workArea: { x: -1600, y: -60, width: 1600, height: 900 } };
const centered = { x: -1036, y: 31, ...PANEL_SIZE };
const saved = { displayId: 88, bounds: { x: -1524, y: 40, width: 920, height: 660 } };

test('new windows and legacy edge preferences open centred on the target display', () => {
  assert.deepEqual(initialBounds({}, display), centered);
  for (const edge of ['left', 'right', 'top', 'bottom']) {
    assert.deepEqual(initialBounds({ ...saved, edge }, display), centered);
  }
});
test('a manually placed monitor restores without snapping to the nearest edge', () => {
  const bounds = { x: -1593, y: -52, ...PANEL_SIZE };
  assert.deepEqual(initialBounds({ ...saved, bounds }, display), bounds);
  assert.deepEqual(initialBounds(saved, display), { x: -1524, y: 40, ...PANEL_SIZE });
});
test('monitor changes and invalid coordinates cannot strand the window offscreen', () => {
  assert.deepEqual(initialBounds({ ...saved, displayId: 19 }, display), centered);
  assert.deepEqual(initialBounds({ ...saved, bounds: { x: NaN, y: 44 } }, display), centered);
  assert.deepEqual(fit({ x: -2000, y: 2000, ...PANEL_SIZE }, { x: 0, y: 0, width: 320, height: 480 }),
    { x: 0, y: 0, width: 320, height: 480 });
});
test('the old right-edge coordinates do not turn into a docking rule', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1080 };
  const atRight = { x: area.width - PANEL_SIZE.width - 1, y: 100, ...PANEL_SIZE };
  assert.deepEqual(fit(atRight, area), atRight);
  assert.deepEqual(fit({ ...atRight, x: 3000 }, area), { ...atRight, x: area.width - PANEL_SIZE.width });
});
