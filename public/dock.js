import { icon } from './icons.js';

export function createDock({ $, node, button, changed, syncBounds }) {
  const dock = $('#dock'), bar = $('#dock-tabs'), split = $('#dock-split');
  const scopes = new Map();
  let scope, tabs = new Map();
  let active, last;
  const symbols = { home: 'plus', side: 'chat', terminal: 'terminal', file: 'edit', folder: 'folder', agent: 'team', preview: 'browser', diff: 'diff' };
  function paint() {
    dock.hidden = !active;
    split.hidden = !active || dock.classList.contains('expanded');
    for (const type of Object.keys(symbols)) $('#' + type + '-panel').hidden = active?.type !== type;
    for (const tab of tabs.values()) {
      const selected = active === tab;
      tab.row.classList.toggle('selected', selected);
      tab.select.setAttribute('aria-pressed', String(selected));
    }
    changed(active?.type);
    active?.row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function select(tab) {
    active = tab;
    if (tab) last = tab;
    paint();
    return tab?.show();
  }
  function expand(value) {
    dock.classList.toggle('expanded', value);
    const control = $('[data-action="file-expand"]');
    control.title = value ? '还原面板大小' : '放大面板';
    control.setAttribute('aria-label', control.title);
    control.setAttribute('aria-pressed', String(value));
    split.hidden = !active || value;
  }
  function close(tab = active) {
    if (!tab) return;
    const peers = [...tabs.values()];
    const neighbor = peers[peers.indexOf(tab) + 1] ?? peers[peers.indexOf(tab) - 1];
    tabs.delete(tab.key);
    tab.row.remove();
    tab.dispose?.();
    if (active === tab) {
      if (!neighbor) expand(false);
      return select(neighbor);
    }
  }
  function open(type, id, title, show, dispose) {
    if (active?.type === 'home' && type !== 'home') {
      tabs.delete(active.key);
      active.row.remove();
      active = undefined;
    }
    const key = type + ':' + id;
    let tab = tabs.get(key);
    if (!tab) {
      const row = node('div', 'file-tab');
      const selectButton = button('', () => select(tab), 'file-select');
      selectButton.innerHTML = icon(symbols[type]);
      selectButton.append(node('span', '', title));
      selectButton.title = ['home', 'side', 'terminal', 'preview'].includes(type) ? title : id;
      const remove = button('×', () => close(tab), 'file-x');
      remove.setAttribute('aria-label', '关闭 ' + title);
      row.append(selectButton, remove);
      bar.append(row);
      tab = { key, type, row, select: selectButton };
      tabs.set(key, tab);
    }
    Object.assign(tab, { show, dispose });
    return select(tab);
  }
  const workbench = $('.workbench');
  const stored = Number(localStorage.getItem('dockWidth'));
  let wanted = stored > 0 ? stored : 0;
  function resize() {
    const total = workbench.clientWidth;
    const max = Math.max(250, total - 320);
    const width = Math.min(max, Math.max(250, wanted || total * 0.66));
    dock.style.width = width + 'px';
    split.setAttribute('aria-valuemin', '250');
    split.setAttribute('aria-valuemax', String(max));
    split.setAttribute('aria-valuenow', String(Math.round(width)));
  }
  new ResizeObserver(resize).observe(workbench);
  split.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    split.setPointerCapture(e.pointerId);
    document.body.classList.add('dock-dragging');
    syncBounds();
  });
  split.addEventListener('pointermove', e => {
    if (!split.hasPointerCapture(e.pointerId)) return;
    wanted = workbench.getBoundingClientRect().right - e.clientX;
    resize();
  });
  split.addEventListener('lostpointercapture', () => {
    document.body.classList.remove('dock-dragging');
    wanted = dock.offsetWidth;
    localStorage.setItem('dockWidth', String(wanted));
    syncBounds();
  });
  split.addEventListener('keydown', e => {
    if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    wanted = dock.offsetWidth + (e.key === 'ArrowLeft' ? 24 : -24);
    resize();
    localStorage.setItem('dockWidth', String(dock.offsetWidth));
  });
  return {
    open, close: () => close(), toggleExpand: () => expand(!dock.classList.contains('expanded')),
    hide() { expand(false); select(undefined); },
    restore() { return select(last && tabs.has(last.key) ? last : [...tabs.values()].at(-1)); },
    get size() { return tabs.size; },
    forget(id) {
      const removed = scope === id ? tabs : scopes.get(id)?.tabs;
      if (removed) for (const tab of removed.values()) tab.dispose?.();
      removed?.clear();
      scopes.delete(id);
    },
    switchTo(id) {
      if (scope === id) return;
      if (scope && tabs.size) scopes.set(scope, { tabs, active, last, expanded: dock.classList.contains('expanded') });
      else scopes.delete(scope);
      scope = id;
      const saved = scopes.get(id);
      tabs = saved?.tabs ?? new Map();
      last = saved?.last;
      bar.replaceChildren(...Array.from(tabs.values(), tab => tab.row));
      expand(saved?.expanded === true);
      return select(saved?.active);
    },
  };
}
