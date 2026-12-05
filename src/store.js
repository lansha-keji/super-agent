import {runTitle,runProgress} from './project-activity.js';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const defaults = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4', effort: 'medium' };

export class Store {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, 'state.json');
    try {
      this.state = JSON.parse(readFileSync(this.file, 'utf8'));
      if (this.state.version !== 1) throw new Error('不支持此版本的本地会话数据');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.state = { version: 1, projects: [], threads: {}, settings: defaults };
    }
    this.state.mcp ??= [];
    this.state.plugins ??= [];
    this.state.automations ??= [];
    this.state.runs ??= [];
    this.state.cloud ??= { url: '' };
    this.state.cloudJobs ??= {};
    this.recover();
  }

  recover() {
    let changed = false;
    const threads = Object.values(this.state.threads);
    for (const thread of [...threads, ...(this.state.threads['super-agent']?.backgroundReviews ?? [])]) {
      for (const turn of thread.turns) {
        if (turn.status !== 'running') continue;
        turn.status = 'interrupted';
        if (turn.acceptance) turn.acceptance.phase='interrupted';
        turn.error = '应用关闭时任务仍在运行';
        for (const item of turn.items) {
          if (item.agentGraph?.status === 'running') item.agentGraph.status = 'interrupted';
          for (const agent of item.agents ?? []) {
            if (agent.status === 'running' || agent.status === 'queued') agent.status = 'interrupted';
            for (const entry of agent.entries ?? []) if (entry.status === 'running') entry.status = 'interrupted';
          }
          if (item.status === 'running' || item.status === 'waiting') {
            item.status = 'interrupted';
            delete item.request;
          }
        }
        changed = true;
      }
    }
    if (changed) this.save();
  }

  save() {
    const previous = this.file + '.tmp';
    writeFileSync(previous, JSON.stringify(this.state), { mode: 0o600, flush: true });
    renameSync(previous, this.file);
  }

  thread(id) {
    if (!Object.hasOwn(this.state.threads, id)) throw new Error('会话不存在');
    return this.state.threads[id];
  }

  summaries() {
    return Object.values(this.state.threads).filter(thread => thread.kind !== 'coordinator')
      .map(({ turns, parentContext, compaction, ...thread }) => {
        const last=turns.at(-1);
        const running=last?.status==='running';
        const status=running && last.items.some(i=>i.status==='waiting') ? 'waiting' : last?.status;
        return {...thread,running,lastStatus:status,stepTitle:runTitle(last),progress:runProgress(last),lastTurnId:last?.id,lastModel:last?.modelSource?.[3]};
      })
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }
}
