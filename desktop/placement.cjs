'use strict';

const PANEL_SIZE = { width: 472, height: 718 };
function fit(bounds, area) {
  const clamp = (value, min, max) => Math.round(Math.max(min, Math.min(value, max)));
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    x: clamp(bounds.x, area.x, area.x + area.width - width),
    y: clamp(bounds.y, area.y, area.y + area.height - height),
    width, height,
  };
}

function initialBounds(saved, display) {
  const area = display.workArea;
  // An old dock position belongs to a different layout. Start free of the edge.
  const restore = saved.displayId === display.id && !saved.edge
    && Number.isFinite(saved.bounds?.x) && Number.isFinite(saved.bounds?.y);
  return fit({
    x: restore ? saved.bounds.x : area.x + (area.width - PANEL_SIZE.width) / 2,
    y: restore ? saved.bounds.y : area.y + (area.height - PANEL_SIZE.height) / 2,
    ...PANEL_SIZE,
  }, area);
}

// All rectangles are in Electron screen DIPs. Only a completed user drag can
// enter docking mode. Restoring a window at y=0 by itself never docks it.
function afterDrag(previous, bounds, display, pointer) {
  const { id: displayId, workArea } = display;
  const staying = previous.docked && previous.displayId === displayId;
  const gap = bounds.y - workArea.y;
  // A grab halfway down the 53 DIP title bar may overshoot the top when the
  // pointer hits the edge. Do not snap a window spanning two stacked screens.
  const atEdge = gap < 0 && gap >= -53 && pointer && Math.abs(pointer.y - workArea.y) <= 12;
  const docked = Math.abs(gap) <= (staying ? 24 : 12) || Boolean(atEdge);
  const next = fit(docked ? { ...bounds, y: workArea.y } : bounds, workArea);
  return { bounds: next, displayId, docked, dockPinned: docked && staying && previous.dockPinned,
    preferredSize: { width: bounds.width, height: bounds.height },
    normalBounds: docked ? previous.normalBounds : next,
    normalDisplayId: docked ? previous.normalDisplayId : displayId };
}

function restorePlacement(saved, displays, fallback) {
  const display = displays.find(d => d.id === saved.displayId) ?? fallback;
  const normal = displays.find(d => d.id === saved.normalDisplayId) ?? display;
  const validSize = b => Number.isInteger(b?.width) && b.width >= 320 && b.width <= PANEL_SIZE.width
    && Number.isInteger(b.height) && b.height >= 320 && b.height <= PANEL_SIZE.height;
  const valid = b => Number.isFinite(b?.x) && Number.isFinite(b?.y)
    && Number.isInteger(b.width) && b.width > 0 && Number.isInteger(b.height) && b.height > 0;
  const preferredSize = validSize(saved.preferredSize)
    ? { width: saved.preferredSize.width, height: saved.preferredSize.height } : PANEL_SIZE;
  const hasNormal = valid(saved.normalBounds) && normal.id === saved.normalDisplayId;
  const docked = saved.docked === true && !saved.edge && valid(saved.bounds);
  // Keep the last undocked rectangle independent of a smaller docked display.
  const normalBounds = hasNormal
    ? fit(docked ? saved.normalBounds : { ...saved.normalBounds, ...preferredSize }, normal.workArea)
    : initialBounds(saved, normal);
  const bounds = docked ? fit({
    ...preferredSize, y: display.workArea.y,
    x: display.id === saved.displayId ? saved.bounds.x : display.workArea.x + (display.workArea.width - preferredSize.width) / 2,
  }, display.workArea) : normalBounds;
  return { bounds, preferredSize, displayId: docked ? display.id : normal.id, docked,
    dockPinned: docked && saved.dockPinned === true, normalBounds, normalDisplayId: normal.id };
}

function dockShape({ width, height }, fraction) {
  // Keep the window stationary. A native region clips both drawing and hit
  // testing so the sliding content can never spill onto a display above it.
  if (fraction === 1) return [];
  const visible = Math.round(height * fraction);
  const tabWidth = Math.min(120, width);
  const rects = [];
  if (visible) rects.push({ x: 0, y: 0, width, height: visible });
  if (visible < height) rects.push({ x: Math.floor((width - tabWidth) / 2), y: visible,
    width: tabWidth, height: Math.min(24, height - visible) });
  return rects;
}

function hitTest(bounds, fraction, point) {
  const x = point.x - bounds.x, y = point.y - bounds.y;
  if (x < 0 || y < 0 || x >= bounds.width || y >= bounds.height) return false;
  const shape = dockShape(bounds, fraction);
  return !shape.length || shape.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
}

module.exports = { PANEL_SIZE, fit, initialBounds, afterDrag, restorePlacement, dockShape, hitTest };
