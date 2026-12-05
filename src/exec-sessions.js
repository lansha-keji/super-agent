import { randomUUID } from 'node:crypto';
import { codexProcess } from './codex-exec.js';
import { fileURLToPath } from 'node:url';

const askpass = fileURLToPath(new URL('../native/ssh-askpass', import.meta.url)).replace('/app.asar/', '/app.asar.unpacked/');

function waitTime(value = 1000) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 60000) throw Error('yield_time_ms 必须在 0 到 60000 之间');
  return value;
}

// A chat or delegated assignment owns its handles, including exits between polls.
export class ExecSessions {
  sessions = new Map();

  async start(executable, args, { cwd, env, tty, signal, yieldMs, system, cleanup, onStatus, onExit }) {
    waitTime(yieldMs);
    signal.throwIfAborted();
    if (this.sessions.size >= 32) throw Error('请先读取已结束的命令或关闭空闲会话');
    const id = randomUUID();
    const s = { id, tty, system, buffer: '', done: false, cleanup };
    const output = data => { s.buffer = (s.buffer + data).slice(-26000); };
    const finish = (code, sig, error) => {
      if (s.done) return;
      Object.assign(s, { done: true, code, sig, error });
      void onExit?.();
      onStatus?.(error || sig || code !== 0 ? 'failed' : 'completed');

      s.wake?.();
    };
    if (system) env = { ...env, SSH_ASKPASS: env.SSH_ASKPASS || askpass, SSH_ASKPASS_REQUIRE: env.SSH_ASKPASS_REQUIRE || 'force' };
    onStatus?.('running');
    const processHandle=await codexProcess({id,file:executable,args,cwd,env,tty:Boolean(tty),signal,output,finish});
    s.write=processHandle.write;
    s.kill=()=>{if (!s.done) processHandle.kill();};
    this.sessions.set(id,s);
    return this.read(s, yieldMs);
  }

  async interact({ session_id, chars = '', yield_time_ms }, context) {
    const s = this.sessions.get(session_id);
    if (!s) throw Error('终端会话已关闭或属于其他任务');
    waitTime(yield_time_ms);
    if (typeof chars !== 'string' || chars.length > 32000) throw Error('终端输入无效');
    if (chars && !s.done) {
      if (!s.tty) throw Error('此进程未开启 tty，不能输入');
      if (context.mode !== 'full' && !await context.approve({ type: 'command', executable: 'write_stdin', args: [chars], cwd: context.cwd, system: s.system })) throw Error('用户拒绝终端输入');
      context.signal.throwIfAborted();
      if (!s.done) { s.sshInputUsed=true; await s.write(chars); }
    }
    return this.read(s, yield_time_ms);
  }

  async read(s, ms) {
    if (!s.done) {
      const wake = Promise.withResolvers();
      s.wake = wake.resolve;
      const timer = setTimeout(wake.resolve, waitTime(ms));
      try { await wake.promise; } finally { clearTimeout(timer); s.wake = null; }
    }
    const output = s.buffer;
    s.buffer = '';
    if (!s.done) return JSON.stringify({ status: 'running', session_id: s.id, output });
    this.sessions.delete(s.id);
    await s.cleanup?.();
    if (s.error || s.sig || s.code !== 0) throw Error((s.error || output) + '\n退出状态 ' + (s.sig || s.code));
    return JSON.stringify({ status: 'exited', exit_code: s.code, output });
  }

  async close() {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of sessions) s.kill();
    await Promise.all(sessions.map(s => s.cleanup?.()));
  }
}
