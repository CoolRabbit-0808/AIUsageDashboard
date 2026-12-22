'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const actions = new Set(['show-dashboard', 'minimize', 'toggle-pin']);

// Move the panel and tab together without waiting for a main-process round trip.
let animation;
ipcRenderer.on('desktop:slide', (_event, height, from, motion) => {
  cancelAnimationFrame(animation);
  const root = document.getElementById('root');
  const panel = document.querySelector('.floating-app');
  function render(fraction) {
    const offset = height - Math.round(height * fraction);
    if (root) root.style.transform = offset ? 'translate3d(0,' + -offset + 'px,0)' : '';
    document.documentElement.toggleAttribute('data-slide', offset > 0);
    if (panel && panel.inert !== (fraction === 0)) panel.inert = fraction === 0;
  }
  render(from);
  if (!motion) return;
  const { id, to, duration } = motion;
  const start = performance.now();
  function frame(time) {
    const t = Math.min(1, Math.max(0, (time - start) / duration));
    // Smoothstep slows the panel at both ends of retraction.
    const eased = to ? 1 - (1 - t) ** 3 : t * t * (3 - 2 * t);
    const fraction = t === 1 ? to : from + (to - from) * eased;
    render(fraction);
    ipcRenderer.send('desktop:dock-frame', id, fraction);
    if (t < 1) animation = requestAnimationFrame(frame);
  }
  animation = requestAnimationFrame(frame);
});
window.addEventListener('DOMContentLoaded', () => {
  const send = (type, active) => ipcRenderer.send('desktop:dock-input', type, active);
  const pointer = () => send('pointer', true);
  document.documentElement.addEventListener('pointerenter', pointer);
  document.documentElement.addEventListener('pointerleave', pointer);
  document.addEventListener('click', event => {
    if (event.target.closest('.dock-tab')) send('reveal', true);
  }, true);
  let pressed = false, held = false;
  function sync() {
    const editing = document.hasFocus() && document.activeElement?.matches('input, textarea, select, [contenteditable=true]');
    const active = Boolean(pressed || editing || document.querySelector('dialog[open], [popover]:popover-open, select:open, input:open'));
    if (held !== active) send('interaction', held = active);
  }
  function release() { pressed = false; sync(); }
  window.addEventListener('pointerdown', () => { pressed = true; sync(); }, true);
  for (const type of ['pointerup', 'pointercancel', 'dragend', 'blur']) window.addEventListener(type, release);
  for (const type of ['focusin', 'focusout', 'change', 'toggle', 'close', 'focus']) window.addEventListener(type, sync, true);
  const observer = new MutationObserver(sync);
  observer.observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });
  window.addEventListener('pagehide', () => observer.disconnect(), { once: true });
});

contextBridge.exposeInMainWorld('desktop', {
  getState: () => ipcRenderer.invoke('desktop:state'),
  command: action => actions.has(action) ? ipcRenderer.invoke('desktop:command', action) : Promise.reject(new Error('Unsupported action')),
  openAgentDashboard: filters => ipcRenderer.invoke('desktop:open-agent-dashboard', filters),
  copySourceSummary: (agent, summaryId) => ipcRenderer.invoke('desktop:copy-source-summary', agent, summaryId),
  onState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('desktop:state-changed', listener);
    return () => ipcRenderer.removeListener('desktop:state-changed', listener);
  },
});
