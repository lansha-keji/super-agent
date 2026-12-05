import { renderPatch } from './changed-files.js';
import { sourceViewer } from './vendor/file-viewer.js';

export function filePanel({ $, node, rpc, project, dock, showMenu, toast, ensureProject }) {
  const panel = $('#file-panel');
  const body = $('#file-body');
  const diff = $('#file-diff');
  const tabs = new Map();
  let active;
  let viewer;
  let revision = 0;
  let diffRevision = 0;

  function sourceMode() {
    diffRevision++;
    diff.hidden = true;
    body.hidden = false;
    $('#file-changes').setAttribute('aria-pressed', 'false');
  }
  function reset() {
    revision++;
    if (viewer) active.scroll = viewer.scroller.scrollTop;
    viewer?.destroy();
    viewer = active = null;
    body.replaceChildren();
    diff.replaceChildren();
    sourceMode();
  }
  function display(tab, line) {
    if (viewer) active.scroll = viewer.scroller.scrollTop;
    viewer?.destroy();
    active = tab;
    sourceMode();
    const crumb = $('#file-path');
    const owner = project(tab.projectId);
    crumb.title = [owner.name, tab.path].join('/');
    const parts = [owner.name, ...tab.path.split('/')];
    const label = node('bdi');
    label.append(node('span', '', parts.slice(0, -1).join(' / ') + ' / '), node('strong', '', parts.at(-1)));
    crumb.replaceChildren(label);
    viewer = sourceViewer(body, tab.text, tab.path);
    if (line) viewer.jump(line);
    else viewer.scroller.scrollTop = tab.scroll;
  }
  async function open(path, line, ownerId) {
    const id = ownerId ?? project()?.id;
    if (!id) throw new Error('请先打开项目文件夹');
    const owner = project(id);
    if (!owner) throw new Error('文件所属项目已不在当前项目列表中');
    const relativePath = path === owner.cwd ? '.' : path.startsWith(owner.cwd + '/') ? path.slice(owner.cwd.length + 1) : path;
    const version = ++revision;
    const file = await rpc('file/read', { id, path:relativePath });
    if (version !== revision || project(id)?.id !== id) return;
    const key = id + ':' + file.relative;
    const tab = tabs.get(key) ?? { path: file.relative, projectId:id, scroll: 0 };
    tab.text = file.text;
    tabs.set(key, tab);
    let firstDisplay = true;
    await dock.open('file', key, file.relative.split('/').pop(), async () => {
      if (!firstDisplay) {
        const version = ++revision;
        const fresh = await rpc('file/read', { id: tab.projectId, path: tab.path });
        if (revision !== version || project(id)?.id !== id) return;
        tab.text = fresh.text;
      }
      display(tab, line);
      firstDisplay = false;
      line = undefined;
    }, () => tabs.delete(key));
  }
  async function pick() {
    if (!project() && !(await ensureProject())) return;
    const id = project().id;
    const path = await window.agent.files.pick(id);
    if (path && project()?.id === id) await open(path);
  }
  async function changes() {
    if (!diff.hidden) { sourceMode(); return; }
    const tab = active;
    const version = ++diffRevision;
    const result = await rpc('file/changes', { id: tab.projectId, path: tab.path });
    if (active !== tab || version !== diffRevision || panel.hidden) return;
    diff.replaceChildren(renderPatch(node,result.text));
    diff.hidden = false;
    body.hidden = true;
    $('#file-changes').setAttribute('aria-pressed', 'true');
  }
  const fileAction = action => window.agent.files.action(active.projectId, active.path, action);
  return {
    open, reset, cancelPending() { revision++; },
    async refresh(path, cwd, ownerId) {
      const owner = active && project(active.projectId);
      if (!panel.hidden && active && (!ownerId || ownerId === active.projectId) &&
          (path === active.path || path === cwd + '/' + active.path || path === owner?.cwd + '/' + active.path)) {
        const inDiff = !diff.hidden;
        await open(active.path, undefined, active.projectId);
        if (inDiff && !panel.hidden && active?.path && diff.hidden) await changes();
      }
    },
    actions: {
      'file-pick': pick,
      'file-changes': changes, 'file-find': () => { sourceMode(); viewer.search(); },
      'file-copy': async () => { await fileAction('copy'); toast('已复制文件路径'); },
      'file-open': () => fileAction('vscode'),
      'file-menu': el => showMenu(el, [
        ['用 VS Code 打开', () => fileAction('vscode')],
        ['用文本编辑打开', () => fileAction('textedit')],
        ['在访达中显示', () => fileAction('reveal')],
      ]),
    },
  };
}
