'use strict';

// One timer covers either dwell or the end of a slide. The renderer animates locally.
// The main process supplies hit testing so native caption and DOM events
// see the same region, even when the mouse crosses during a slide.
function createTopDock({ paint, inside, reducedMotion, timers = globalThis }) {
  let phase = 'FLOATING', fraction = 1, pinned = false, paused = false, disposed = false;
  let timer, generation = 0;
  const holds = new Set();
  const active = () => !disposed && !paused && phase !== 'FLOATING';
  const expanded = () => pinned ? 'DOCKED_PINNED' : 'DOCKED_EXPANDED';

  function cancel() {
    generation++;
    timers.clearTimeout(timer);
    timer = undefined;
  }
  function later(callback, ms) {
    const token = generation;
    timer = timers.setTimeout(() => {
      if (generation !== token || disposed) return;
      timer = undefined;
      callback();
    }, ms);
  }
  function slide(open) {
    cancel();
    const to = open ? 1 : 0;
    const duration = reducedMotion() ? 0 : (open ? 250 : 280) * Math.abs(to - fraction);
    phase = open ? 'EXPANDING' : 'HIDING';
    function finish() {
      fraction = to;
      phase = open ? expanded() : 'DOCKED_HIDDEN';
      paint(fraction);
      check();
    }
    if (!duration) return finish();
    // The main process always settles the dock, even if rendering is suspended.
    later(finish, Math.ceil(duration));
    paint(fraction, { id: generation, to, duration });
  }
  function check() {
    if (!active() || phase === 'EXPANDING') return;
    const over = inside(fraction);
    if (phase === 'HIDING') {
      if (over || holds.size || pinned) slide(true);
      return;
    }
    const hidden = phase === 'DOCKED_HIDDEN';
    if (pinned || holds.size || over !== hidden) {
      cancel();
      return;
    }
    // Additional move events inside the same region never extend a deadline.
    if (timer === undefined) later(() => {
      if (active() && !pinned && !holds.size && inside(fraction) === hidden) slide(hidden);
    }, hidden ? 100 : 400);
  }
  return {
    get phase() { return phase; },
    get fraction() { return fraction; },
    frame(id, value) {
      if (id !== generation || !Number.isFinite(value) || value < 0 || value > 1) return false;
      if (!(phase === 'HIDING' && value < fraction || phase === 'EXPANDING' && value > fraction)) return false;
      fraction = value;
      return true;
    },
    repaint() {
      if (phase === 'HIDING' || phase === 'EXPANDING') slide(phase === 'EXPANDING');
      else paint(fraction);
    },
    reset(state, suspend = false) {
      if (disposed) return;
      cancel();
      paused = suspend;
      pinned = state.docked && state.dockPinned;
      phase = state.docked ? expanded() : 'FLOATING';
      fraction = 1;
      paint(fraction);
      check();
    },
    pin(value) {
      if (disposed || phase === 'FLOATING') return;
      pinned = value;
      if (phase === 'EXPANDING') return;
      if (phase === 'HIDING' || phase === 'DOCKED_HIDDEN') {
        if (pinned) slide(true);
        return;
      }
      phase = expanded();
      check();
    },
    hold(reason, on) {
      if (disposed) return;
      if (on) holds.add(reason);
      else holds.delete(reason);
      check();
    },
    reveal() {
      if (active() && (phase === 'DOCKED_HIDDEN' || phase === 'HIDING')) slide(true);
    },
    check,
    dispose() {
      disposed = true;
      cancel();
      holds.clear();
    },
  };
}
module.exports = { createTopDock };
