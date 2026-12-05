import { randomUUID } from 'node:crypto';
import { endpoint } from './extensions.js';
import { snapshotFiles } from './snapshot.js';

export class Cloud {
  constructor(store, { readSecret, writeSecret, changed, project }) {
    Object.assign(this, { store, readSecret, writeSecret, changed, project });
  }

  settings() {
    return { ...this.store.state.cloud, hasToken: Boolean(this.readSecret('worker')) };
  }

  save({ url, token = '' }) {
    if (typeof url !== 'string' || typeof token !== 'string' || token.length > 4_000 || /[\r\n]/.test(token)) throw new Error('Worker 配置无效');
    const address = url.trim() ? endpoint(url.trim()).href.replace(/\/+$/, '') : '';
    if (token.trim() && !address) throw new Error('请输入 Worker 地址');
    if (token.trim() || address !== this.store.state.cloud.url) this.writeSecret('worker', token.trim());
    this.store.state.cloud = { url: address };
    this.changed();
    return this.settings();
  }

  async call(path, method = 'GET', data) {
    const { url } = this.store.state.cloud;
    const token = this.readSecret('worker');
    if (!url || !token) throw new Error('请配置 Worker 地址和令牌');
    let response;
    try {
      response = await fetch(url + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
    } catch { throw new Error('无法连接 Worker，请检查地址与服务状态'); }
    const result = await response.json().catch(() => null);
    if (!response.ok || result === null) throw new Error(String(result?.error || ('Worker 请求失败 · ' + response.status)).replaceAll(token, '[已隐藏]'));
    return result;
  }

  async submit({ projectId, paths, prompt, team }) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 64_000) throw new Error('请输入云任务，最多 64,000 字符');
    const entry = this.project(projectId);
    const url = this.store.state.cloud.url;
    const files = await snapshotFiles(entry.cwd, paths);
    if (this.store.state.cloud.url !== url) throw new Error('Worker 地址已更改，请重新提交');
    return this.call('/jobs', 'POST', { id: randomUUID(), project: entry.name.slice(0, 200), prompt: prompt.trim(), team: team === true, files });
  }

  job(id, cancel = false) {
    if (typeof id !== 'string' || !/^[\da-f-]{36}$/.test(id)) throw new Error('任务标识无效');
    return this.call('/jobs/' + id + (cancel ? '/cancel' : ''), cancel ? 'POST' : 'GET');
  }
}
