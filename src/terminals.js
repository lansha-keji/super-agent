import { spawn } from 'node-pty';

export function terminalSessions(project, emit) {
  const sessions = new Map();
  function close(id) {
    const pty = sessions.get(id);
    if (pty) { sessions.delete(id); pty.kill(); }
  }
  return {
    handlers: {
      'terminal/start': ({ projectId, id }) => {
        const { cwd } = project(projectId);
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || sessions.has(id)) throw new Error('无效的终端会话');
        const pty = spawn(process.env.SHELL || '/bin/zsh', ['-l'], {
          cwd, name: 'xterm-256color', cols: 80, rows: 24, env: { ...process.env, TERM: 'xterm-256color' },
        });
        sessions.set(id, pty);
        pty.onData(data => emit('terminal/data', { id, data }));
        pty.onExit(({ exitCode }) => {
          sessions.delete(id);
          emit('terminal/exit', { id, exitCode });
        });
        return id;
      },
      'terminal/input': ({ id, data }) => {
        if (typeof data === 'string') sessions.get(id)?.write(data);
      },
      'terminal/resize': ({ id, cols, rows }) => {
        if ([cols, rows].every(n => Number.isInteger(n) && n > 0 && n <= 2000)) sessions.get(id)?.resize(cols, rows);
      },
      'terminal/close': ({ id }) => close(id),
    },
    stop() { for (const id of sessions.keys()) close(id); },
  };
}
