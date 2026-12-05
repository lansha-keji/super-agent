import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { endpoint } from './extensions.js';
import { Session } from './session.js';
import { maxRequest, materialize, makePatch, validateFiles } from './snapshot.js';
import { githubEvent } from './incoming-events.js';
import { hostedEvents } from './hosted-events.js';
import { Store, defaults } from './store.js';

const env = process.env;
const token = env.SUPER_AGENT_WORKER_TOKEN;
const provider = env.SUPER_AGENT_WORKER_PROVIDER || 'openai';
const config = {
  provider, model: env.SUPER_AGENT_WORKER_MODEL || defaults.model,
  baseUrl: endpoint(env.SUPER_AGENT_WORKER_API_URL || defaults.baseUrl).href.replace(/\/+$/, ''),
  key: env.SUPER_AGENT_WORKER_API_KEY || '', effort: '',
};
if (!token || token.length < 24 || !['openai', 'anthropic', 'compatible'].includes(provider) ||
    (provider !== 'compatible' && !config.key)) throw new Error('请配置 Worker 令牌、模型服务和 API Key');

const digest = value => createHash('sha256').update(value).digest();
const authorized = digest('Bearer ' + token);
const directory = resolve(env.SUPER_AGENT_WORKER_DATA || '.super-agent-worker');
const store = new Store(directory);
const workspaceRoot = await realpath(directory);
const events = hostedEvents(directory, config, { ...config, model: env.SUPER_AGENT_ROUTER_MODEL || config.model });
const jobs = store.state.cloudJobs;
for (const entry of await readdir(workspaceRoot, { withFileTypes: true })) {
  if (entry.isDirectory() && /^job-[A-Za-z0-9]{6}$/.test(entry.name)) {
    await rm(join(workspaceRoot, entry.name), { recursive: true, force: true });
  }
}
for (const job of Object.values(jobs)) {
  if (job.status !== 'running') continue;
  job.status = 'interrupted';
  job.error = 'Worker 重启时任务仍在运行';
  job.updatedAt = Date.now();
  delete job.files;
}
store.save();

const session = new Session({ save() {} }, (event, params) => {
  if (event === 'turn/completed') finished?.resolve(params);
});
let finished;
let active;
let stopping = false;

function update(job, fields) {
  Object.assign(job, fields, { updatedAt: Date.now() });
  store.save();
}

async function pump() {
  if (active || stopping) return;
  const job = Object.values(jobs).find(entry => entry.status === 'queued');
  if (!job) return;
  active = job;
  let temp;
  try {
    update(job, { status: 'running' });
    temp = await mkdtemp(join(workspaceRoot, 'job-'));
    const cwd = join(temp, 'workspace');
    await materialize(cwd, job.files);
    if (job.cancelRequested || stopping) throw new Error('任务已取消');
    const thread = { id: job.id, cwd, mode: 'workspace', turns: [] };
    finished = Promise.withResolvers();
    session.start(thread, job.prompt, null, config, { team: job.team, unattended: true, snapshot: true });
    const { status, error } = await finished.promise;
    const turn = thread.turns[0];
    const result = status === 'completed' && !job.cancelRequested ? await makePatch(cwd, job.files) : {};
    delete job.files;
    update(job, {
      ...(job.cancelRequested ? {} : result),
      reply: turn.items.filter(item => item.type === 'assistant').at(-1)?.text?.slice(0, 60_000),
      agents: turn.items.flatMap(item => item.agents ?? []).map(({ role, status, text }) => ({ role, status, text })),
      status: job.cancelRequested ? 'interrupted' : status,
      error: job.cancelRequested ? '任务已取消' : cleanError(error),
    });
  } catch (error) {
    delete job.files;
    update(job, {
      status: job.cancelRequested || stopping ? 'interrupted' : 'failed',
      error: cleanError(error.message),
    });
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {});
    finished = null;
    active = null;
    schedule();
  }
}

function cleanError(message) {
  if (!message) return message;
  return [config.key, token].filter(Boolean).reduce((text, secret) => text.replaceAll(secret, '[已隐藏]'), String(message)).slice(0, 1_000);
}

function schedule() {
  setImmediate(() => void pump().catch(error => {
    console.error('Worker 无法保存任务状态 · ' + cleanError(error.message));
    process.exit(1);
  }));
}

async function readBytes(req, limit=maxRequest) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      req.destroy();
      throw new Error('任务请求超出大小限制');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) { return JSON.parse((await readBytes(req)).toString('utf8')); }

function publicJob(job, detail = false) {
  const { id, prompt, team, status, error, createdAt, updatedAt, project, fileCount, reply, patch, changes, agents } = job;
  return { id, title: prompt.split('\n')[0].slice(0, 80), team, status, error, createdAt, updatedAt, project, fileCount,
    ...(detail ? { prompt, reply, patch, changes, agents } : {}) };
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const server = createServer(async (req, res) => {
  const send = (status, object) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(object));
  };
  if (req.method==='POST' && ['/hooks/github','/hooks/message'].includes(req.url)) {
    const projectId = env.SUPER_AGENT_INGRESS_PROJECT;
    if (!projectId) return send(404,{error:'未配置事件入口'});
    try {
      let event;
      if(req.url==='/hooks/github') {
        event=githubEvent(req.headers,await readBytes(req,400000),env.SUPER_AGENT_GITHUB_SECRET,projectId);
      } else {
        const ingress=env.SUPER_AGENT_INGRESS_TOKEN;
        if(!ingress || !timingSafeEqual(digest('Bearer '+ingress),digest(req.headers.authorization||''))) return send(401,{error:'事件令牌无效'});
        const body=JSON.parse(await readBytes(req,64000));
        event={projectId,id:body.id,source:body.source,topic:body.topic,text:body.text,type:body.type};
      }
      return send(200,event ? await events.request('/events','POST',event) : {ignored:true});
    } catch(error) { return send(400,{error:cleanError(error.message)}); }
  }
  if (!timingSafeEqual(authorized, digest(req.headers.authorization || ''))) return send(401, { error: 'Worker 令牌无效' });
  if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, protocol: 1 });
  if (req.url === '/events' || req.url.startsWith('/events/')) {
    try { return send(200, await events.request(req.url, req.method, req.method === 'POST' ? await readJson(req) : undefined)); }
    catch(error) { return send(400,{error:cleanError(error.message)}); }
  }
  if (req.method === 'GET' && req.url === '/jobs') {
    return send(200, Object.values(jobs).sort((a, b) => b.createdAt - a.createdAt).map(job => publicJob(job)));
  }
  if (req.method === 'POST' && req.url === '/jobs') {
    if (stopping) return send(503, { error: 'Worker 正在关闭' });
    try {
      const { id, prompt, team, project, files } = await readJson(req);
      if (typeof id !== 'string' || !uuid.test(id) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 64_000 ||
          typeof project !== 'string' || project.length > 200) throw new Error('任务参数无效');
      validateFiles(files);
      const fingerprint = digest(JSON.stringify({ prompt, team: team === true, project, files })).toString('hex');
      if (Object.hasOwn(jobs, id)) {
        if (jobs[id].fingerprint !== fingerprint) return send(409, { error: '任务标识已用于其他输入' });
        return send(200, publicJob(jobs[id], true));
      }
      if (Object.values(jobs).filter(job => ['queued', 'running'].includes(job.status)).length >= 10) return send(429, { error: 'Worker 队列已满' });
      if (Object.keys(jobs).length >= 50) {
        const oldest = Object.values(jobs).find(job => !['queued', 'running'].includes(job.status));
        if (oldest) delete jobs[oldest.id];
      }
      const job = { id, prompt, team: team === true, project, files, fileCount: files.length, fingerprint, createdAt: Date.now() };
      jobs[id] = job;
      update(job, { status: 'queued' });
      schedule();
      return send(202, publicJob(job));
    } catch (error) {
      return send(400, { error: cleanError(error.message) });
    }
  }
  const match = /^\/jobs\/([0-9a-f-]{36})(\/cancel)?$/.exec(req.url);
  const job = match && Object.hasOwn(jobs, match[1]) && jobs[match[1]];
  if (job && !match[2] && req.method === 'GET') return send(200, publicJob(job, true));
  if (job && match[2] && req.method === 'POST') {
    if (job.status === 'queued') {
      delete job.files;
      update(job, { status: 'interrupted', error: '任务已取消' });
    } else if (job.status === 'running') {
      update(job, { cancelRequested: true });
      session.stop(job.id);
    }
    return send(200, publicJob(job, true));
  }
  return send(404, { error: '任务或接口不存在' });
});

server.requestTimeout = 30_000;
server.listen(Number(env.SUPER_AGENT_WORKER_PORT || '8787'), '127.0.0.1', () => {
  console.log('Super Agent Worker listening on ' + server.address().port);
  schedule();
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stopping = true;
  events.stop();
  if (active) active.cancelRequested = true;
  server.close();
  session.stopAll();
});
