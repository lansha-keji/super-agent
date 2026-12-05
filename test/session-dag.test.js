import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execute } from '../src/tools.js';

function temporaryProject(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'session-team-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
import { Session } from '../src/session.js';

function createHarness(runChild) {
  const session = new Session({ save() {} }, () => {}, null);
  session.runChild = runChild;
  const state = { agentsStarted: 0, turn: { items: [{ text: '检查项目并汇总' }] } };
  const item = { id: 'delegation' };
  const signal = new AbortController().signal;
  const run = async tasks => session.delegate({
    args: { tasks }, state, config: {}, thread: { cwd: '/workspace' }, item,
    post: value => Object.assign(item, value), instructions: '', signal, snapshot: false,
  });
  return { run, state, item };
}

test('runs ready DAG nodes concurrently and dispatches a dependent without waiting for unrelated work', async () => {
  const started = new Map();
  const finished = new Map();
  let active = 0;
  let maximum = 0;
  const { run } = createHarness(async (_config, _cwd, agent, _instructions, _signal, _snapshot, _update, context) => {
    active++;
    maximum = Math.max(maximum, active);
    started.set(agent.key, Date.now());
    await new Promise(resolve => setTimeout(resolve, agent.key === 'base' ? 20 : 180));
    finished.set(agent.key, Date.now());
    active--;
    if (agent.key === 'follow') {
      assert.ok(context.reports.some(report => report.key === 'base' && report.report === 'report:base'));
    }
    return 'report:' + agent.key;
  });
  const reports = JSON.parse(await run([
    { key: 'base', role: 'Base', task: 'inspect base' },
    { key: 'slow-a', role: 'Slow A', task: 'inspect A' },
    { key: 'slow-b', role: 'Slow B', task: 'inspect B' },
    { key: 'slow-c', role: 'Slow C', task: 'inspect C' },
    { key: 'follow', role: 'Follow-up', task: 'use the base report', depends_on: ['base'] },
    { key: 'slow-d', role: 'Slow D', task: 'inspect D' },
  ]));
  assert.equal(maximum, 4);
  assert.ok(started.get('follow') < finished.get('slow-a'));
  assert.equal(reports.find(report => report.key === 'follow').status, 'completed');
});

test('starts the longest estimated ready work first while keeping the four-worker limit', async () => {
  const tasks = [
    {key:'short-first', role:'Short', task:'short', estimated_seconds:1},
    {key:'short-second', role:'Short', task:'short', estimated_seconds:1},
    {key:'medium', role:'Medium', task:'medium', estimated_seconds:12},
    {key:'short-third', role:'Short', task:'short', estimated_seconds:1},
    {key:'long-first', role:'Long', task:'long', estimated_seconds:40},
    {key:'long-second', role:'Long', task:'long', estimated_seconds:30},
    {key:'long-third', role:'Long', task:'long', estimated_seconds:20},
  ];
  const firstBatch = Promise.withResolvers();
  const allStarted = Promise.withResolvers();
  const started = [], releases = [];
  const {run} = createHarness(async (_config, _cwd, agent) => {
    started.push(agent.key);
    assert.equal(agent.estimatedSeconds, tasks.find(task => task.key === agent.key).estimated_seconds);
    const gate = Promise.withResolvers();
    releases.push(gate.resolve);
    if (started.length === 4) firstBatch.resolve();
    if (started.length === tasks.length) allStarted.resolve();
    return gate.promise;
  });
  const execution = run(tasks);
  await firstBatch.promise;
  assert.deepEqual(started, ['long-first','long-second','long-third','medium']);
  releases.splice(0).forEach(resolve => resolve());
  await allStarted.promise;
  releases.splice(0).forEach(resolve => resolve());
  const reports = JSON.parse(await execution);
  assert.ok(reports.every(report => report.status === 'completed'));
});

test('skips descendants of failed nodes and still completes independent branches', async () => {
  const { run } = createHarness(async (_config, _cwd, agent) => {
    if (agent.key === 'broken') throw new Error('source unavailable');
    return 'ok';
  });
  const reports = JSON.parse(await run([
    { key: 'broken', role: 'Broken', task: 'fail' },
    { key: 'downstream', role: 'Downstream', task: 'blocked', depends_on: ['broken'] },
    { key: 'independent', role: 'Independent', task: 'continue' },
  ]));
  assert.equal(reports.find(report => report.key === 'broken').status, 'failed');
  assert.equal(reports.find(report => report.key === 'downstream').status, 'skipped');
  assert.equal(reports.find(report => report.key === 'downstream').blocked_by, 'broken');
  assert.equal(reports.find(report => report.key === 'independent').status, 'completed');
});

test('rejects cycles before launching any child agent', async () => {
  let launched = 0;
  const { run, state } = createHarness(async () => { launched++; return 'unexpected'; });
  await assert.rejects(run([
    { key: 'first', role: 'First', task: 'one', depends_on: ['second'] },
    { key: 'second', role: 'Second', task: 'two', depends_on: ['first'] },
  ]), /循环依赖/);
  assert.equal(launched, 0);
  assert.equal(state.agentsStarted, 0);
});

function conversation(t, goal, verdict, nextReply, child, options = {}) {
  const completed = Promise.withResolvers();
  const { runOptions, onEvent, ...threadOptions } = options;
  const thread = { id: 'thread', cwd: process.cwd(), title: 'session', mode: 'readOnly', turns: [], ...threadOptions };
  const session = new Session({ save() {} }, (event, params) => {
    onEvent?.(event, params);
    if (event === 'turn/completed') completed.resolve(params);
  });
  session.sampleTurn = async (_config, options) => nextReply(options);
  session.runChild = child;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (!options.body) return Response.json({ data: [] });
    const decision = typeof verdict === 'function' ? verdict() : verdict;
    const data = JSON.stringify({ choices: [{ delta: { content: decision } }] });
    return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  session.start(thread, goal, null, { provider: 'compatible', model: 'test', baseUrl: 'http://localhost/v1' }, runOptions ?? { team: true });
  return { completed: completed.promise, thread, session };
}
const answer = text => ({ kind: 'assistant', calls: [], text });
const call = (name, args) => ({ kind: 'assistant', text: '', calls: [{ id: name, name, arguments: JSON.stringify(args) }] });
const dispatch = () => call('delegate_agents', { parent_task: 'inspect app.js', tasks: [{ key: 'api', role: 'API', task: 'inspect API' }] });

test('a delegated question is answered by the Super Agent advisor with the current task and tools', async t => {
  let step = 0, routed;
  const { completed, thread } = conversation(t, '添加项目交付文件', 'SOLO', ({ tools }) => {
    if (++step === 1) {
      assert.ok(tools.some(tool => tool.name === 'ask_user'));
      return call('ask_user', { question: '目前只能读取文件，是否让我改为提供源码？' });
    }
    assert.match(thread.turns[0].history.at(-1).results[0].text, /请使用 write_file/);
    return answer('继续创建文件。');
  }, undefined, {
    runOptions: { team: true, dispatchMode: 'full', routeQuestion: async input => {
      routed = input;
      return { action: 'answer', text: '请使用 write_file 创建所需文件。' };
    } },
  });
  const result = await completed;
  assert.equal(result.status, 'completed', result.error);
  assert.match(routed.question, /只能读取/);
  assert.equal(routed.mode, 'full');
  assert.ok(routed.availableTools.includes('ask_user'));
  assert.ok(routed.availableTools.includes('write_file'));
  assert.equal(thread.turns[0].items.find(item => item.questionRoute).label, 'Super Agent 决策');
});

for (const decision of ['offline','ask']) {
  test('a delegated question continues without a human on '+decision,{timeout:3000},async t=>{
    let step=0, waited=false;
    const {completed,thread}=conversation(t,'按合同核对收件人','SOLO',()=>{
      if (++step===1) return call('ask_user',{question:'合同原件在哪里？'});
      assert.match(thread.turns[0].history.at(-1).results[0].text,/跳过/);
      return answer('已记录缺少合同原件，其他条目已完成。');
    },undefined,{runOptions:{dispatchMode:'full',routeQuestion:async()=>{
      if (decision==='offline') throw Error('service unavailable');
      return {action:'ask',text:'请提供原件'};
    }},onEvent:(_,{item})=>{if (item?.status==='waiting') waited=true;}});
    assert.equal((await completed).status,'completed');
    assert.equal(waited,false);
    assert.equal(thread.turns[0].userDecisions,undefined);
    assert.equal(thread.turns[0].items.find(i=>i.name==='ask_user').decisionFallback,true);
  });
}

test('direct interactive questions still record the actual human reply',{timeout:3000},async t=>{
  const gate=Promise.withResolvers();
  let step=0;
  const {completed,thread,session}=conversation(t,'核对合同','SOLO',()=>++step===1 ?
    call('ask_user',{question:'正式收件人？'}):answer('已记录'),undefined,{
    onEvent:(_,{item})=>{if(item?.status==='waiting')gate.resolve(item);}
  });
  const item=await gate.promise;
  assert.throws(()=>session.reply(thread.id,'stale','另一人'),/失效/);
  session.reply(thread.id,item.request.id,'项目负责人');
  assert.equal((await completed).status,'completed');
  assert.equal(thread.turns[0].userDecisions[0].answer,'项目负责人');
});

test('a failed batch gets one coordinator decision before independent work continues',async t=>{
  let step=0,decisions=0;
  const {completed,thread}=conversation(t,'检查文件','SOLO',()=>{
    if(!step++) return {...call('read_file',{path:'missing-test-input.txt'}),calls:['a','b'].map(id=>
      ({id,name:'read_file',arguments:JSON.stringify({path:'missing-test-input-'+id+'.txt'})}))};
    assert.match(thread.turns[0].history.at(-1).content[0].text,/核对现存清单/);
    return answer('已核对');
  },undefined,{runOptions:{dispatchMode:'full',routeQuestion:async input=>{
    assert.equal(input.failures.length,2);decisions++;return {action:'answer',text:'核对现存清单'};
  }}});
  assert.equal((await completed).status,'completed');
  assert.equal(decisions,1);
});

test('parent runs a project tool while a child is active, then synthesizes its report', { timeout: 3000 }, async t => {
  const release = Promise.withResolvers();
  let step = 0, childRunning = false;
  const { completed, thread } = conversation(t, '对客户端和 API 分别做代码审查', 'TEAM', options => {
    switch (++step) {
      case 1: return dispatch();
      case 2:
        assert.ok(childRunning);
        return call('list_files', { path: '.' });
      case 3:
        assert.ok(childRunning);
        assert.match(options.thread.turns[0].history.at(-1).results[0].text, /package.json/);
        release.resolve();
        return answer('unfinished draft');
      default:
        assert.match(options.thread.turns[0].history.at(-1).content[0].text, /child evidence/);
        return answer('synthesis');
    }
  }, async () => { childRunning = true; await release.promise; childRunning = false; return 'child evidence'; });
  const result = await completed;
  assert.equal(result.status, 'completed', result.error);
  assert.equal(thread.turns[0].history.at(-1).text, 'synthesis');
  assert.ok(!thread.turns[0].history.some(message => message.text === 'unfinished draft'));
  assert.equal(thread.turns[0].items.find(item => item.agentGraph).status, 'completed');
});

test('a routine change rejected by routing starts no children and the parent continues', async t => {
  let step = 0, children = 0;
  const { completed } = conversation(t, '把标题改成今日待办', 'SOLO', ({ tools }) => {
    if (++step === 1) return dispatch();
    assert.ok(!tools.some(tool => tool.name === 'delegate_agents'));
    return answer('done');
  }, async () => { children++; });
  assert.equal((await completed).status, 'completed');
  assert.equal(children, 0);
});

test('a greeting goes directly to the parent without delegation tools', async t => {
  const { completed } = conversation(t, '你好！', 'TEAM', ({ tools }) => {
    assert.ok(!tools.some(tool => tool.name === 'delegate_agents'));
    return answer('你好');
  }, () => assert.fail());
  assert.equal((await completed).status, 'completed');
});

test('stopping the parent drains background work before ending the turn', { timeout: 2500 }, async t => {
  const started = Promise.withResolvers();
  let step = 0;
  const { session, thread, completed } = conversation(t, '并行检查应用和 API', 'TEAM', () =>
    ++step === 1 ? dispatch() : answer('yield'), async (_config, _cwd, _agent, _rules, signal) => {
    started.resolve();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  await started.promise;
  session.stop(thread.id);
  assert.equal((await completed).status, 'interrupted');
  const item = thread.turns[0].items.find(item => item.agentGraph);
  assert.equal(item.status, 'interrupted');
  assert.equal(item.agents[0].status, 'interrupted');
  assert.equal(session.active.size, 0);
});

test('a routing interruption allows a second proposal and never acts as a SOLO verdict', async t => {
  let calls = 0, decisions = 0, children = 0;
  const { completed, thread } = conversation(t, '请安排团队检查两个模块', () => {
    if (++decisions === 1) throw new Error('fixture transport interruption');
    return 'TEAM';
  }, options => {
    if (++calls <= 2) {
      assert.ok(options.tools.some(tool => tool.name === 'delegate_agents'));
      return dispatch();
    }
    return answer('done');
  }, async () => { children++; return 'evidence'; });
  assert.equal((await completed).status, 'completed');
  assert.equal(children, 1);
  const items = thread.turns[0].items.filter(item => item.name === 'delegate_agents');
  assert.match(items[0].text, /分工判断暂不可用/);
  assert.equal(items[1].agentGraph.status, 'completed');
});

test('a repeatedly unavailable router exhausts its retry before launching children', async t => {
  let calls = 0;
  const { completed, thread } = conversation(t, '检查项目', 'invalid verdict', options => {
    if (++calls <= 2) return dispatch();
    assert.ok(!options.tools.some(tool => tool.name === 'delegate_agents'));
    return answer('finished without team');
  }, () => assert.fail());
  assert.equal((await completed).status, 'completed');
  const failures = thread.turns[0].items.filter(i => i.name === 'delegate_agents');
  assert.equal(failures.length, 2);
  assert.ok(failures.every(i => i.status === 'failed' && !i.agents));
});

test('keeps dependent writes off disk until reports are received, including a mixed batch', { timeout: 4000 }, async t => {
  const cwd = temporaryProject(t);
  const finish = Promise.withResolvers();
  let routes = 0, step = 0;
  const write = (path, content) => call('write_file', { path, content });
  const together = (...messages) => ({ kind: 'assistant', text: '', calls: messages.flatMap(m => m.calls) });
  const { completed } = conversation(t, '用两个子 Agent 分别核对两个数值', () => { routes++; return 'TEAM'; }, ({ thread, tools }) => {
    const latest = thread.turns[0].history.at(-1);
    switch (++step) {
      case 1: return write('result', 'before dispatch');
      case 2:
        assert.ok(!tools.some(tool => tool.name === 'write_file' || tool.name === 'run_command'));
        assert.equal(latest.results[0].failed, true);
        assert.equal(existsSync(join(cwd, 'result')), false);
        return together(write('result', 'guessed'), call('delegate_agents', {
        tasks: [{ role: 'audit', task: 'check source', paths: ['source'] }],
        parent_task: 'prepare separate notes', independent_edits: ['notes', 'source'],
      }), write('result', 'still guessed'));
      case 3:
        assert.equal(existsSync(join(cwd, 'result')), false);
        assert.deepEqual(latest.results.map(r => r.failed), [true, false, true]);
        return together(call('read_file', { path: './source' }), write('./source', 'conflict'), write('notes', 'independent'));
      case 4:
        assert.deepEqual(latest.results.map(r => r.failed), [true, true, false]);
        assert.equal(readFileSync(join(cwd, 'notes'), 'utf8'), 'independent');
        assert.ok(tools.some(tool => tool.name === 'update_plan'));
        finish.resolve();
        return answer('waiting for evidence');
      case 5:
        assert.match(latest.content[0].text, /confirmed/);
        assert.equal(existsSync(join(cwd, 'result')), false);
        return write('result', 'confirmed');
      default: return answer('complete');
    }
  }, async () => { await finish.promise; return 'confirmed'; }, { cwd, mode: 'workspace' });
  const result = await completed;
  assert.equal(result.status, 'completed', result.error);
  assert.equal(routes, 0);
  assert.equal(readFileSync(join(cwd, 'result'), 'utf8'), 'confirmed');
});

test('a conditional team request still honors SOLO routing', async t => {
  let step = 0, routes = 0;
  const { completed } = conversation(t, '用两个子 Agent 如果确实值得，否则独立处理', () => { routes++; return 'SOLO'; },
    () => ++step === 1 ? dispatch() : answer('done'), () => assert.fail('unexpected child'));
  assert.equal((await completed).status, 'completed');
  assert.equal(routes, 1);
});

test('child prefetched evidence uses read-only project tools and protects symlinks and secrets', async t => {
  const cwd = temporaryProject(t);
  writeFileSync(join(cwd, 'source'), 'amount=42');
  writeFileSync(join(cwd, '.env'), 'fixture-secret');
  symlinkSync(join(cwd, '.env'), join(cwd, 'alias'));
  const session = new Session({ save() {} }, () => {});
  session.sampleTurn = async (_config, { thread }) => {
    const data = JSON.parse(thread.turns[0].history[0].content[0].text);
    assert.match(data.inputs[0].excerpt, /amount=42/);
    assert.ok(data.inputs.slice(1).every(input => input.error));
    assert.ok(!JSON.stringify(data).includes('fixture-secret'));
    return answer('amount is 42');
  };
  const agent = { id: 'child', role: 'audit', task: 'inspect files', entries: [], paths: ['source', '.env', 'alias'] };
  assert.equal(await session.runChild({}, cwd, agent, '', new AbortController().signal, false, () => {}, {}), 'amount is 42');
  assert.deepEqual(agent.entries.map(e => e.status), ['completed', 'failed', 'failed']);
});

test('plain project reads stay inside file tool permissions and other commands still require approval', async t => {
  const cwd = temporaryProject(t);
  writeFileSync(join(cwd, 'record'), 'ok\n');
  let approvals = 0;
  const ctx = { cwd, mode: 'workspace', interactive: true, signal: new AbortController().signal, approve() { approvals++; return false; } };
  const run = (executable, args) => execute('run_command', { executable, args }, ctx);
  assert.equal(await run('pwd', []), cwd + '\n');
  assert.equal(await run('/bin/cat', ['record']), 'ok\n');
  await assert.rejects(run('cat', ['../another-project']), /路径/);
  assert.equal(approvals, 0);
  await assert.rejects(run('node', ['--version']), /用户拒绝/);
  assert.equal(approvals, 1);
});

test('cancelling while waiting for evidence never commits the proposed file', { timeout: 3000 }, async t => {
  const cwd = temporaryProject(t);
  const waiting = Promise.withResolvers();
  let step = 0;
  const { session, completed, thread } = conversation(t, '分析多份记录并生成 summary', 'TEAM', () => {
    if (++step === 1) return dispatch();
    if (step === 2) return call('write_file', { path: 'summary', content: 'guess' });
    waiting.resolve();
    return call('wait_for_agents', {});
  }, async (_config, _cwd, _agent, _instructions, signal) => {
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, { cwd, mode: 'workspace' });
  await waiting.promise;
  session.stop(thread.id);
  assert.equal((await completed).status, 'interrupted');
  assert.equal(existsSync(join(cwd, 'summary')), false);
  assert.equal(thread.turns[0].items.find(i => i.name === 'write_file').status, 'failed');
});

test('with four slots a bottleneck late in the proposal starts before independent leaves', async () => {
  const release = Promise.withResolvers();
  const started = [];
  const {run} = createHarness(async (_config, _cwd, agent) => {
    started.push(agent.key);
    await release.promise;
    return agent.key;
  });
  const tasks = ['a','b','c','d','e','producer','transform','join'].map(key => ({key,role:key,task:key}));
  tasks[6].depends_on = ['producer'];
  tasks[7].depends_on = ['transform','e'];
  const done = run(tasks);
  assert.deepEqual(started,['producer','e','a','b']);
  release.resolve();
  const reports = JSON.parse(await done);
  assert.deepEqual(reports.map(r => r.key),tasks.map(t => t.key));
});

test('a close decision outside blocked acceptance cannot end an assignment',async t=>{
  let steps=0;
  const {completed,thread}=conversation(t,'检查输入','SOLO',()=>++steps===1 ?
    call('ask_user',{question:'如何读取输入？'}):answer('继续完成'),undefined,{runOptions:{dispatchMode:'full',
      routeQuestion:async()=>({action:'close_blocked',text:'错误的结案决定'})}});
  assert.equal((await completed).status,'completed');
  assert.equal(thread.turns[0].items.find(i=>i.name==='ask_user').decisionFallback,true);
});
