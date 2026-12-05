import { terminalView } from './vendor/terminal-view.js';

export function terminalPanel({ $, node, dock, rpc, project, ensureProject, esc }) {
  const views = new Map();
  let count = 0;
  return {
    async open() {
      if (!project() && !(await ensureProject())) return;
      const projectId = project().id, id = crypto.randomUUID();
      const host = node('div', 'terminal-host');
      let view;
      const title = ++count === 1 ? '终端' : '终端 ' + count;
      dock.open('terminal', id, title, () => {
        $('#terminal-panel').replaceChildren(host);
        if (!view) {
          view = terminalView(host, esc(data => rpc('terminal/input', { id, data })),
            esc(({ cols, rows }) => rpc('terminal/resize', { id, cols, rows })));
          views.set(id, view);
        }
        view.focus();
      }, () => {
        views.delete(id);
        view.dispose();
        void esc(() => rpc('terminal/close', { id }))();
      });
      try { await rpc('terminal/start', { projectId, id }); }
      catch (error) { view.write('\r\n' + error.message); throw error; }
    },
    event(method, params) {
      if (method === 'terminal/data') views.get(params.id)?.write(params.data);
      if (method === 'terminal/exit') views.get(params.id)?.write('\r\n[终端已退出 · ' + params.exitCode + ']\r\n');
    },
  };
}
