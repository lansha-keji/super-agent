export function browserPanel({ $, dock, projectId, ensureProject, toast, esc }) {
  const api = window.agent.preview, tabs = new Map();
  let active;
  function sites(id) {
    try { return JSON.parse(localStorage.getItem('sites:' + id) || '[]'); }
    catch { return []; }
  }
  function remember(id, address) {
    if (!/^https?:\/\//i.test(address)) return;
    const history = sites(id);
    if (history[0] !== address) localStorage.setItem('sites:' + id,
      JSON.stringify([address, ...history.filter(url => url !== address)].slice(0, 30)));
  }
  function bounds() {
    const rect = $('#preview-viewport').getBoundingClientRect();
    api.bounds({ id: active?.id, x: rect.left, y: rect.top, width: rect.width, height: rect.height,
      visible: Boolean(active) && !$('#preview-panel').hidden && !document.querySelector('dialog[open], #popup:not([hidden])') && !document.body.classList.contains('dock-dragging') });
  }
  const overlays = new MutationObserver(bounds);
  for (const el of document.querySelectorAll('dialog, #popup')) overlays.observe(el, { attributes: true, attributeFilter: ['open', 'hidden'] });
  function toolbar() {
    $('#preview-address').value = active.address;
    $('#preview-back').disabled = !active.canGoBack;
    $('#preview-forward').disabled = !active.canGoForward;
  }
  function open(address, ownerId = projectId(), existingId) {
    const key = existingId ?? JSON.stringify([ownerId, address]);
    let tab = tabs.get(key);
    let fresh = !tab && !existingId;
    if (!tab) {
      tab = { id: existingId ?? crypto.randomUUID(), address, initial: address, projectId: ownerId };
      tabs.set(key, tab);
    }
    const title = /^https?:\/\//i.test(address) ? new URL(address).host : address.split('/').pop();
    return dock.open('preview', tab.id, title, async () => {
      active = tab;
      toolbar();
      bounds();
      if (fresh) {
        fresh = false;
        await api.navigate(tab.id, tab.projectId, address);
      }
    }, () => {
      tabs.delete(key);
      if (active === tab) active = [...tabs.values()].at(-1);
      void esc(() => api.close(tab.id))();
    });
  }
  async function pick() {
    if (!projectId() && !(await ensureProject())) return;
    const id = projectId();
    const path = await api.pick(id);
    if (path && projectId() === id) return open(path);
  }
  return {
    open, pick, bounds, sites,
    toggle() {
      if (!$('#preview-panel').hidden) return dock.close();
      const tab = [...tabs.values()].reverse().find(tab => tab.projectId === projectId());
      if (tab) return open(tab.initial,tab.projectId, tabs.has(tab.id) ? tab.id : undefined);
      return pick();
    },
    navigate: address => api.navigate(active.id, active.projectId, address),
    back: () => api.back(active.id), forward: () => api.forward(active.id), reload: () => api.reload(active.id),
    update(params) {
      for (const tab of tabs.values()) {
        if (tab.id !== params.id) continue;
        Object.assign(tab, params);
        if (!params.error) remember(tab.projectId, params.address);
        if (tab === active) {
          if (document.activeElement !== $('#preview-address')) toolbar();
          else {
            $('#preview-back').disabled = !tab.canGoBack;
            $('#preview-forward').disabled = !tab.canGoForward;
          }
          if (params.error) toast(params.error);
        }
        break;
      }
    },
    async refresh(path, cwd, owner) {
      for (const tab of tabs.values()) {
        if (tab.projectId === owner && tab.relative && (tab.relative === path || cwd + '/' + tab.relative === path)) await api.reload(tab.id);
      }
    },
  };
}
