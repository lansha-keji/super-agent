import { rmdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';

function nextRun(cron, timezone, now) {
  return CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(now), strict: false }).next().getTime();
}

export class Automations {
  constructor(store, { session, config, project, prepareDirectory, changed }) {
    Object.assign(this, { store, session, config, project, prepareDirectory, changed });
    const now = Date.now();
    for (const job of store.state.automations) {
      if (job.enabled && job.nextAt < now) job.nextAt = nextRun(job.cron, job.timezone, now);
    }
    for (const run of store.state.runs) {
      if (run.status !== 'running') continue;
      run.status = 'interrupted';
      run.error = '应用退出时任务仍在运行';
      run.finishedAt = now;
    }
    store.save();
    this.arm();
  }

  list() {
    return { automations: this.store.state.automations, runs: this.store.state.runs };
  }

  get(id) {
    const job = this.store.state.automations.find(job => job.id === id);
    if (!job) throw new Error('自动化不存在');
    return job;
  }

  save({ id, name, prompt, projectId, cron, timezone, mode, team }) {
    this.project(projectId);
    if (typeof name !== 'string' || !name.trim() || name.length > 100 ||
        typeof prompt !== 'string' || !prompt.trim() || prompt.length > 64_000 ||
        typeof cron !== 'string' || cron.trim().split(/\s+/).length !== 5 || cron.length > 120 ||
        typeof timezone !== 'string' || !['readOnly', 'workspace'].includes(mode)) throw new Error('请填写名称、任务、五段式 Cron、时区和权限');
    let nextAt;
    try {
      timezone = new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone;
      nextAt = nextRun(cron.trim(), timezone, Date.now());
    } catch { throw new Error('Cron 表达式或 IANA 时区无效'); }
    const jobs = this.store.state.automations;
    const job = id ? this.get(id) : { id: randomUUID(), enabled: true };
    if (!id && jobs.length >= 100) throw new Error('最多可创建 100 个自动化');
    Object.assign(job, { name: name.trim(), prompt: prompt.trim(), projectId, cron: cron.trim(), timezone, mode, team: team === true, nextAt: job.enabled ? nextAt : null });
    if (!id) jobs.push(job);
    this.changed();
    this.arm();
    return this.list();
  }

  toggle(id, enabled) {
    const job = this.get(id);
    job.nextAt = enabled === true ? nextRun(job.cron, job.timezone, Date.now()) : null;
    job.enabled = enabled === true;
    this.changed();
    this.arm();
    return this.list();
  }

  remove(id) {
    this.get(id);
    if (this.store.state.runs.some(run => run.automationId === id && run.status === 'running')) throw new Error('请先停止正在运行的任务');
    this.store.state.automations = this.store.state.automations.filter(job => job.id !== id);
    this.changed();
    this.arm();
    return this.list();
  }

  start(job, scheduledAt = null) {
    const { runs, threads } = this.store.state;
    if (runs.some(run => run.automationId === job.id && run.status === 'running')) {
      if (scheduledAt) return;
      throw new Error('此自动化正在运行');
    }
    const entry = this.project(job.projectId);
    const thread = { id: randomUUID(), title: job.name, projectId: entry.id, cwd: entry.cwd, mode: job.mode,
      turns: [], updatedAt: Date.now(), automationId: job.id, archived: false };
    const run = { id: randomUUID(), automationId: job.id, name: job.name, startedAt: Date.now(), scheduledAt,
      status: 'running', threadId: thread.id };
    runs.unshift(run);
    threads[thread.id] = thread;
    let created;
    try {
      created = this.prepareDirectory(thread, entry);
      this.session.start(thread, job.prompt, null, this.config(), { unattended: true, team: job.team });
    } catch (error) {
      if (created) rmdirSync(created);
      delete threads[thread.id];
      delete run.threadId;
      Object.assign(run, { status: 'failed', error: error.message, finishedAt: Date.now() });
    }
    this.store.state.runs = runs.filter((entry, index) => index < 200 || entry.status === 'running');
    this.changed();
    return run;
  }

  cancel(id) {
    const run = this.store.state.runs.find(run => run.id === id && run.status === 'running');
    if (!run) throw new Error('运行记录已结束或不存在');
    this.session.stop(run.threadId);
  }

  complete({ threadId, status, error }) {
    const run = this.store.state.runs.find(run => run.threadId === threadId && run.status === 'running');
    if (!run) return;
    Object.assign(run, { status, error, finishedAt: Date.now() });
    this.changed();
  }

  arm() {
    clearTimeout(this.timer);
    const next = Math.min(...this.store.state.automations.filter(job => job.enabled).map(job => job.nextAt));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => {
      try {
        const now = Date.now();
        for (const job of this.store.state.automations) {
          if (!job.enabled || job.nextAt > now) continue;
          const due = job.nextAt;
          job.nextAt = nextRun(job.cron, job.timezone, now);
          if (now - due < 60_000) this.start(job, due);
        }
        this.changed();
      } catch (error) {
        console.error('自动化调度失败', error.message);
      } finally { this.arm(); }
    }, Math.min(60_000, Math.max(0, next - Date.now())));
    this.timer.unref();
  }

  stop() { clearTimeout(this.timer); }
}
