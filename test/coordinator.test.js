import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createService } from '../src/service.js';
import { Coordinator } from '../src/coordinator.js';

const stages = [{name:'验证',seconds:40,risk:'样本可能不完整'}];

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'sa-coordinator-'));
  const root = join(directory, 'workspace');
  const start = () => createService({ directory, workspacePath: root, emit() {} });
  let service = start();
  t.after(() => { service.stop(); rmSync(directory, { recursive: true, force: true }); });
  return { root, request: (...args) => service.request(...args),
    state: () => JSON.parse(readFileSync(join(directory, 'state.json'))),
    restart(editOfflineState) {
      service.stop();
      if (editOfflineState) {
        const file = join(directory, 'state.json');
        const state = JSON.parse(readFileSync(file));
        editOfflineState(state);
        writeFileSync(file, JSON.stringify(state));
      }
      service = start();
    } };
}

function heartbeatFixture(t, beats = [], handlers = {}, options = {}) {
  const turn = {id:'work', status:'running', items:[{type:'tool',name:'read_file',args:{path:'status.txt'},status:'completed',text:'1 | verified'}]};
  const parent = {id:'super-agent', turns:[], memory:[], heartbeats:beats};
  const state = {threads:{'super-agent':parent,w:{id:'w',turns:[turn]}},cloud:{url:'https://worker.test'}};
  const prompts = [];
  const session = {active:new Map(), start:(_thread,prompt)=>prompts.push(prompt)};
  const coordinator = new Coordinator({state,thread:id=>state.threads[id],save(){}},session,{handlers,notify(){},config:()=>({}),...options});
  t.after(()=>coordinator.stop());
  return { coordinator, parent, prompts, turn, session };
}

test('timed progress reports are independent, idempotent on a tool retry and run in deadline order', t => {
  const {coordinator:c, prompts, turn, parent} = heartbeatFixture(t);
  const plan = {threadId:'w',turnId:'work',reason:'进度',delaySeconds:90};
  const late = c.schedule(plan,'source'), early = c.schedule({...plan,delaySeconds:10},'source');
  assert.equal(c.schedule(plan,'source').id,late.id);
  assert.equal(parent.heartbeats.length,2);
  c.tick(early.dueAt-1);
  assert.equal(prompts.length,0);
  c.tick(early.dueAt);
  assert.equal(parent.heartbeats.find(b=>b.id===early.id).observed,'running');
  assert.equal(prompts.length,0);
  turn.status='completed';
  c.tick(late.dueAt-1);
  assert.equal(prompts.length,1);
  c.tick(late.dueAt); c.tick(late.dueAt);
  assert.equal(parent.heartbeats.find(b=>b.id===late.id).observed,'completed');
  assert.equal(prompts.length,2);
  assert.match(c.read({threadId:'w',turnId:'work',includeTools:true}).transcript,/status.txt\ncompleted\n1 \| verified/);
});

test('a single status watcher sleeps during work and wakes once per live request and once at completion', t => {
  const {coordinator:c, prompts, turn, parent, session} = heartbeatFixture(t);
  const beat = c.schedule({when:'task_change',threadId:'w',reason:'核对交付'});
  for (let i=0;i<30;i++) c.tick(Date.now() + i*60000);
  assert.equal(c.timer,undefined);
  assert.equal(prompts.length,0);
  session.active.set(parent.id,{});
  const item = {id:'q',status:'waiting',request:{id:'q1',question:'请确认版本'}};
  turn.items.push(item);
  c.tick();
  assert.equal(prompts.length,1); // The reviewer runs alongside the foreground turn.
  session.active.clear();
  c.tick(); c.tick();
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/请确认版本/);
  assert.equal(c.timer,undefined);
  item.request.id='q2';
  c.tick();
  turn.status='completed'; // A stale waiting item must not mask terminal state.
  c.tick(); c.tick();
  assert.equal(prompts.length,3);
  assert.deepEqual(parent.heartbeats.map(b=>[b.id,b.state,b.observed]),[[beat.id,'checked','completed']]);
});

test('a failed reminder retries in place and an independent reminder stays cancellable', t => {
  const {coordinator:c, prompts, session, parent} = heartbeatFixture(t);
  const first = c.schedule({reason:'a',delaySeconds:1}), later = c.schedule({reason:'b',delaySeconds:2});
  const start = session.start;
  session.start = ()=>{throw Error('offline');};
  c.tick(first.dueAt);
  assert.equal(parent.heartbeats[0].state,'failed');
  session.start = start;
  c.retry(first.id);
  assert.throws(()=>c.retry(first.id));
  c.cancel(later.id);
  c.tick(later.dueAt);
  assert.equal(prompts.length,1);
  assert.deepEqual(parent.heartbeats.map(b=>[b.id,b.state]),[[first.id,'checked'],[later.id,'cancelled']]);
});

test('an explicit finish-only plan coexists with a timed checkpoint and stays quiet during approval', t => {
  const {coordinator:c,parent,turn,prompts} = heartbeatFixture(t,[{
    id:'auto',reason:'auto',state:'pending',trigger:'assignment',threadId:'w',turnId:'work',
  }]);
  const plan = c.schedule({when:'finished',threadId:'w',reason:'只在结束时回访'});
  assert.equal(plan.id,'auto');
  const checkpoint = c.schedule({threadId:'w',reason:'同时汇报进展',delaySeconds:5});
  turn.items.push({id:'approval',status:'waiting'});
  c.tick(checkpoint.dueAt);
  assert.equal(prompts.length,0);
  assert.equal(parent.heartbeats[0].state,'pending');
  assert.equal(parent.heartbeats[1].observed,'waiting');
  turn.status='interrupted';
  c.tick();
  assert.equal(prompts.length,1);
  assert.equal(parent.heartbeats[0].observed,'interrupted');
});

test('legacy silent rechecks recover the original promise and collapse only linked bookkeeping', t => {
  const dueAt = Date.now()-5000;
  const plan = {threadId:'w',turnId:'work',reason:'旧约定'};
  const {coordinator:c, prompts} = heartbeatFixture(t,[
    {...plan,id:'root',state:'checked',observed:'running',dueAt},
    {...plan,id:'child',recheckOf:'root',state:'checked',observed:'waiting',dueAt:dueAt+300000},
    {...plan,id:'leaf',recheckOf:'child',state:'pending',dueAt:dueAt+600000},
    {id:'separate',state:'pending',trigger:'time',reason:'其他事项',dueAt:dueAt+900000},
  ]);
  assert.deepEqual(c.overview().heartbeats.map(b=>b.id),['leaf','separate']);
  c.tick(); c.tick();
  assert.equal(prompts.length,0);
  assert.ok(c.overview().heartbeats[0].dueAt>Date.now());
  assert.equal(c.overview().heartbeats[0].observed,'running');
});

test('cloud receipts advance during foreground work, back off on unknown states and ignore a late cancelled reply', async t => {
  const response = Promise.withResolvers();
  let requests = 0;
  const {coordinator:c,parent,session,prompts} = heartbeatFixture(t,[{id:'remote',reason:'cloud',dueAt:0,
    delivery:'r',host:'https://worker.test',state:'pending'}],{
    'events/receipt':async()=> ++requests <= 2 ? {key:'r',state:'unknown'} : response.promise,
  });
  session.active.set(parent.id,{});
  c.tick(); c.tick();
  await delay(0);
  assert.equal(requests,1);
  const first=parent.heartbeats[0];
  assert.match(first.error,/未知/);
  c.tick(first.dueAt-1);
  assert.equal(requests,1);
  c.tick(first.dueAt);
  await delay(0);
  const second=parent.heartbeats[0];
  assert.ok(second.dueAt-second.checkedAt > first.dueAt-first.checkedAt);
  c.tick(second.dueAt);
  c.cancel(second.id);
  response.resolve({key:'r',state:'completed'});
  await delay(0);
  session.active.clear();
  c.tick();
  assert.equal(requests,3);
  assert.equal(parent.heartbeats[0].state,'cancelled');
  assert.equal(prompts.length,0);
});

test('the coordinator is one persistent projectless conversation outside ordinary project actions', async t => {
  const f = fixture(t);
  const id = await f.request('coordinator/open');
  f.restart();
  assert.equal(await f.request('coordinator/open'), id);
  assert.equal((await f.request('thread/read', { id })).cwd, undefined);
  for (const method of ['thread/delete','thread/archive','thread/rename','thread/fork','thread/mode','project/previewRoot'])
    await assert.rejects(f.request(method, { id, title: 'other', mode: 'full' }));
  assert.equal((await f.request('workspace/read')).threads.length, 0);
  assert.deepEqual(readdirSync(f.root), []);
});

test('routes to old and new projects, remembers decisions, and resumes an overdue exact-turn check once', { timeout: 12000 }, async t => {
  const f = fixture(t);
  const rpc = f.request;
  const id = await rpc('coordinator/open');
  const project = await rpc('project/create', { name: '原项目' });
  const old = await rpc('thread/start', { projectId: project.id, mode: 'readOnly' });
  await rpc('models/save', { name: 'Fixture', provider: 'compatible', baseUrl: 'https://fixture.test/v1', auth: 'none', models: ['test'], model: 'test', makeDefault: true });
  const seen = [], errors = [];
  const workers = Promise.withResolvers();
  t.after(()=>workers.resolve());
  let passes = 0, inspections = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (!options.body) return Response.json({ data: [] });
    let delta = { content: '普通任务完成' };
    const body = JSON.parse(options.body);
    if (body.messages[0].content.startsWith('You independently accept')) {
      delta = {content: JSON.stringify({status:'pass',summary:'核验完毕',checks:[{evidence:0,finding:'本题交付正文'}]})};
    } else if (body.tools?.some(tool => tool.function.name === 'project_chats')) {
      delta = {content:'已核对交付回执'};
    } else if (body.tools?.some(tool => tool.function.name === 'next_check')) {
      delta = {content:'已作出决策'};
    } else if (body.tools?.some(tool => tool.function.name === 'read_chat')) {
      seen.push(body);
      const previous = body.messages.filter(m => m.role === 'tool').at(-1);
      const make = (name, args) => ({tool_calls: [{index:0,id:'call-' + seen.length,function:{name,arguments:JSON.stringify(args)}}]});
      const wake = body.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('心跳回访'));
      try {
        if (wake) {
          if (inspections++ === 0) {
            const [beat] = f.state().threads[id].heartbeats;
            delta = make('read_chat',{threadId:old.id,turnId:beat.turnId});
          } else {
            assert.equal(JSON.parse(previous.content).status.status,'completed');
            delta = { content: '已查验完成' };
          }
        } else switch (passes++) {
          case 0: delta = make('find_chats',{query:'原项目'}); break;
          case 1:
            assert.equal(JSON.parse(previous.content).chats[0].id, old.id);
            delta = make('save_memory',{key:'分类',note:'此项目用于发布',projectId:project.id}); break;
          case 2: delta = make('dispatch_task',{stages,threadId:old.id,task:'更新原有对话'}); break;
          case 3: {
            const {threadId,turnId} = JSON.parse(previous.content);
            delta = make('schedule_heartbeat',{threadId,turnId,reason:'核验旧对话',delaySeconds:60}); break;
          }
          case 4: delta = make('dispatch_task',{stages,projectId:project.id,task:'新增项目对话'}); break;
          case 5: delta = make('dispatch_task',{stages,projectName:'另一项目',task:'新项目任务'}); break;
          default: delta = {content:'已经分派'};
        }
      } catch (e) { errors.push(e); }
    } else if (/更新原有对话|稍后的另一轮/.test(JSON.stringify(body.messages.findLast(m => m.role === 'user')?.content)) &&
        !body.messages.slice(body.messages.findLastIndex(m => m.role === 'user')).some(m => m.tool_calls?.some(c => c.function.name === 'run_command'))) {
      delta = {tool_calls:[{index:0,id:'check-command',function:{name:'run_command',
        arguments:JSON.stringify({executable:'/bin/echo',args:['dispatch-check']})}}]};
    }
    if (!body.tools?.some(tool => tool.function.name === 'find_chats') && /新增项目对话|新项目任务/.test(JSON.stringify(body.messages))) await workers.promise;
    return new Response('data: '+JSON.stringify({ choices:[{delta}] })+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  await rpc('turn/start',{id,text:'按项目派发并复核'});
  async function waitFor(test) {
    for (let i=0;i<160;i++) { if (test(f.state())) return; await delay(40); }
    assert.fail('等待预期事件超时');
  }
  await waitFor(s=>s.threads[id].turns[0].status === 'completed');
  assert.deepEqual(errors,[]);
  const records = (await rpc('coordinator/overview')).heartbeats;
  const scheduled = records.find(b=>b.trigger==='time');
  const [second, third] = records.filter(b=>b.threadId !== old.id);
  assert.equal(scheduled.reason,'核验旧对话');
  await rpc('coordinator/cancel',{id:second.id});
  await rpc('coordinator/cancel',{id:third.id});
  workers.resolve();
  assert.ok(third.threadId !== old.id);
  const before = f.state();
  assert.equal(before.threads[id].memory[0].key,'分类');
  assert.equal(before.threads[second.threadId].projectId,project.id);
  assert.equal(before.projects.find(p=>p.id === before.threads[third.threadId].projectId).name,'另一项目');
  await waitFor(s=>[old.id, second.threadId, third.threadId].every(id=>s.threads[id].turns.at(-1).status === 'completed'));
  const reports = () => f.state().threads[id].turns.filter(v=>v.id.startsWith('completion-'));
  assert.deepEqual(reports().map(v=>v.assignmentReport.threadId).sort(), [old.id, second.threadId, third.threadId].sort());
  assert.ok(reports().every(v=>v.items[0].text.startsWith('普通任务完成\n\n验收通过') && v.history[0].internal));
  for (const threadId of [old.id, second.threadId, third.threadId]) {
    assert.equal(f.state().threads[threadId].turns[0].dispatchMode, 'full');
  }
  const command = turn => turn.items.find(item => item.name === 'run_command');
  assert.equal(command(f.state().threads[old.id].turns[0]).text.trim(), 'dispatch-check');
  await rpc('turn/start', {id:old.id,text:'稍后的另一轮',dispatchMode:'full'});
  await waitFor(s=>s.threads[old.id].turns.at(-1).status === 'completed');
  const after = f.state().threads[old.id];
  assert.equal(after.mode, 'readOnly');
  assert.equal(after.turns[1].dispatchMode, undefined);
  assert.equal(command(after.turns[1]).status, 'failed');
  assert.match(command(after.turns[1]).text, /禁用该工具/);
  // Model downtime explicitly so the live monitor cannot fire while setup is still running.
  f.restart(s=>{
    const saved=s.threads[id].heartbeats.find(b=>b.id===scheduled.id);
    assert.equal(saved.state,'pending');
    saved.dueAt=saved.promisedAt=Date.now()-1000;
  });
  await waitFor(s=>{
    const parent=s.threads[id], watch=parent.heartbeats.find(b=>b.id===scheduled.id);
    return watch.state==='checked';
  });
  const updated = (await rpc('coordinator/overview')).heartbeats;
  const checked = updated.find(b=>b.id===scheduled.id), cancelled = updated.find(b=>b.id===second.id);
  assert.equal(checked.observed,'completed');
  assert.equal(checked.turnId,before.threads[old.id].turns[0].id);
  assert.equal(cancelled.state,'cancelled');
  assert.deepEqual(errors,[]);
  assert.equal(inspections,0);
  assert.equal(reports().length,3);
  assert.equal(f.state().threads[id].turns.filter(v=>v.heartbeat && v.id===checked.reviewId).length,0);
  assert.ok(seen.every(req=>!req.tools.some(tool=>['read_file','run_command','write_file'].includes(tool.function.name))));
});

test('direct completion and heartbeat recovery share a durable receipt for the exact delegated turn', async t => {
  const {Store} = await import('../src/store.js');
  const dir = mkdtempSync(join(tmpdir(),'sa-direct-report-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let db = new Store(dir);
  const active = new Map(), published = [];
  const make = () => new Coordinator(db,{active},{notify(){},publish:turn=>published.push(turn.id)});
  let c = make();
  t.after(()=>c.stop());
  const parent = c.open();
  db.state.threads.w = {id:'w',title:'执行会话',turns:[]};
  for (const id of ['first','second','manual']) {
    db.state.threads.w.turns.push({id,status:'completed',items:[{type:'assistant',text:id}]});
    if (id !== 'manual') parent.heartbeats.push({id:'b-'+id, trigger:'assignment', state:'pending',
      threadId:'w',turnId:id,completionDelivery:'pending'});
  }
  const event = turnId => ({threadId:'w',turnId,status:'completed'});
  c.turnCompleted(event('manual'));
  assert.equal(parent.turns.length,0);
  active.set(parent.id,{});
  c.turnCompleted(event('first'));
  c.turnCompleted(event('first'));
  assert.equal(parent.backgroundReviews.length,1);
  assert.equal(parent.turns.length,0);
  // Crash before the second callback and before the first report can be displayed.
  c.stop(); active.clear();
  db = new Store(dir); c = make();
  c.tick();
  c.turnCompleted(event('second'));
  c.tick();
  assert.deepEqual(published,['completion-b-first','completion-b-second']);
  assert.deepEqual(c.open().turns.map(turn=>turn.assignmentReport.turnId),['first','second']);
  assert.equal(c.open().backgroundReviews.length,0);
});

test('late decisions cannot publish superseded progress while an independent request takes the foreground',t=>{
  const first={id:'rail',state:'pending',threadId:'w',turnId:'work',trigger:'assignment',dispatchTurnId:'rail-request',
    completionDelivery:'pending',reason:'原任务',monitor:{stages,checks:0,nextAt:Date.now()+60000}};
  const {coordinator:c,parent,session,turn}=heartbeatFixture(t,[first]);
  const decisions=[];
  session.start=(chat,_text,_image,_config,options)=>{
    const decision={id:options.turnId,heartbeat:true,decision:true,status:'running',items:[]};
    chat.turns.push(decision);
    session.active.set(chat.id,{});
    decisions.push({chat,decision});
  };
  parent.turns.push({id:'rail-request',items:[{type:'user',text:'铁路项目'}]});
  c.taskEvent('item/updated',{threadId:'w',turnId:'work',item:{id:'error',status:'failed',name:'run_command',text:'error'}});
  c.tick();
  assert.equal(decisions.length,1);
  parent.turns.push({id:'rights-request',items:[{type:'user',text:'另开版权项目'}]});
  session.active.set(parent.id,{});
  turn.status='completed';
  c.turnCompleted({threadId:'w',turnId:'work',status:'completed'});
  const obsolete=decisions[0];
  obsolete.decision.status='completed';
  session.active.delete(obsolete.chat.id);
  c.turnCompleted({threadId:obsolete.chat.id,turnId:obsolete.decision.id,status:'completed'});
  session.active.delete(parent.id);
  c.deliverReports(parent);
  c.deliverReports(parent);
  assert.ok(!parent.turns.some(t=>t.id===obsolete.decision.id),'outdated decision reached the new foreground');
  const results=parent.turns.filter(t=>t.id==='completion-rail');
  assert.equal(results.length,1);
  assert.equal(results[0].assignmentReport.dispatchTurnId,'rail-request');
});

test('a coordinator assignment carries delegation capability to its existing worker', t => {
  const coordinatorThread = {id:'super-agent',heartbeats:[],turns:[],memory:[]};
  const worker = {id:'existing',projectId:'warehouse',title:'shift',turns:[]};
  const threads = {'super-agent':coordinatorThread,existing:worker};
  let received;
  const session = {start:(thread,task,_image,_config,options) => { received = {thread,task,options}; }};
  const coordinator = new Coordinator({state:{threads},thread:id=>threads[id]},session,{
    notify() {},config:()=>({model:'fixture',auth:'none'}),
  });
  t.after(()=>coordinator.stop());
  const dispatch = coordinator.options(coordinatorThread).tools.find(tool=>tool.name==='dispatch_task');
  assert.ok(!Object.hasOwn(dispatch.parameters.properties,'team'));
  const task = '派两位子 Agent 分别核对东西库';
  const receipt = coordinator.dispatch({threadId:worker.id,task,stages},coordinatorThread);
  assert.equal(received.thread,worker);
  assert.equal(received.task,task);
  assert.equal(received.options.team,true);
  assert.equal(received.options.turnId,receipt.turnId);
  assert.equal(coordinatorThread.heartbeats.length,1);
});

test('confirmed nodes are durable internal receipts and idle heartbeats only renew',t=>{
  const published=[];
  const {coordinator:c,parent,prompts,turn}=heartbeatFixture(t,[],{},{publish:r=>published.push(r)});
  const now=Date.now();
  parent.heartbeats.push({id:'m',dispatchKey:'key',dispatchTurnId:'source',turnId:'work',threadId:'w',
    completionDelivery:'pending',trigger:'assignment',state:'pending',monitor:{stages,checks:0,nextAt:now}});
  turn.items[0].id='read';
  assert.throws(()=>c.completeStage('m',1,'done','write_file'));
  const receipt=c.completeStage('m',1,'read status','read_file');
  assert.equal(receipt.itemId,'read');
  assert.deepEqual(c.completeStage('m',1,'retry','read_file'),receipt);
  assert.equal(parent.turns.length,1);
  assert.equal(parent.turns[0].internalReport,true);
  for(let i=0;i<5;i++) c.tick(parent.heartbeats[0].monitor.nextAt);
  assert.equal(parent.heartbeats[0].monitor.checks,5);
  assert.equal(parent.turns.length,1);
  assert.deepEqual(prompts,[]);
  assert.deepEqual(published,[]);
});

test('finished reports are delivered once after a foreground boundary and interrupted private reviews recover on restart', async t => {
  const dir = mkdtempSync(join(tmpdir(),'sa-report-queue-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {Store} = await import('../src/store.js');
  const store = new Store(dir), ordinary = {id:'main',status:'running',items:[]};
  const completed = {id:'report',status:'completed',heartbeat:true,items:[{type:'assistant',text:'结果'}]};
  const interrupted = {id:'partial',status:'running',heartbeat:true,items:[]};
  const parent = store.state.threads['super-agent'] = {id:'super-agent',turns:[ordinary],heartbeats:[
    {id:'a',state:'checked',reviewId:'report'},{id:'b',state:'checked',reviewId:'partial'},
  ],backgroundReviews:[{id:'monitor-report',beatId:'a',turns:[completed]},{id:'monitor-partial',beatId:'b',turns:[interrupted]}]};
  const active = new Map([['super-agent',{}]]);
  const make = db=>new Coordinator(db,{active},{notify(){},config:()=>({})});
  const c = make(store);
  c.tick();
  assert.equal(parent.turns.at(-1),ordinary);
  c.stop(); store.save();
  const restored = new Store(dir), resumed = make(restored);
  t.after(()=>resumed.stop());
  active.clear();
  resumed.tick(); resumed.tick();
  const thread = restored.thread('super-agent');
  assert.deepEqual(thread.turns.map(v=>[v.id,v.status]),[['main','interrupted'],['report','completed'],['partial','interrupted']]);
  assert.equal(thread.backgroundReviews.length,0);
  assert.equal(resumed.overview().heartbeats[1].reviewStatus,'interrupted');
});

test('a project cannot be launched with a missing or invalid phase estimate', t => {
  const {coordinator:c,parent} = heartbeatFixture(t);
  for (const plan of [undefined,[],[{name:'测试',seconds:0,risk:'超时'}]]) {
    assert.throws(()=>c.dispatch({task:'测试',threadId:'w',stages:plan},parent),/阶段/);
  }
  assert.equal(parent.heartbeats.length,0);
});

test('worker failure without acceptance reaches the coordinator and preempts an earlier progress decision', async t => {
  const beat = {id:'issue',trigger:'assignment',state:'pending',createdAt:Date.now(),reason:'核对输入',threadId:'w',turnId:'work',
    completionDelivery:'pending',monitor:{stages,checks:0,nextAt:Date.now()+60000}};
  const {coordinator:c,parent,session,turn} = heartbeatFixture(t,[beat]);
  const reviews = [];
  session.start = (thread,text,_image,_config,options) => {
    const turn = {id:options.turnId,status:'running',items:[],heartbeat:true,decision:true};
    thread.turns.push(turn);
    session.active.set(thread.id,{});
    reviews.push({thread,turn,options,text});
  };
  const failure = {threadId:'w',turnId:'work',item:{id:'retryable',name:'run_command',status:'failed',text:'error'}};
  c.taskEvent('item/updated',failure); c.taskEvent('item/updated',failure); c.tick();
  assert.equal(parent.turns.length,1);
  assert.equal(reviews.length,1);
  turn.status='failed'; turn.error='无法连接模型服务';
  c.turnCompleted({threadId:'w',turnId:'work',status:'failed'});
  assert.equal(parent.turns.at(-1).assignmentReport.label,'任务失败');
  assert.match(parent.turns.at(-1).items[0].text,/无法连接模型服务/);
  const schedule = review => review.options.coordinator.tools.find(i=>i.name==='next_check').run({seconds:35,reason:'观察服务恢复'},{signal:new AbortController().signal});
  await assert.rejects(schedule(reviews[0]),/更新的任务事件/);
  function finish(review,status) {
    review.turn.status=status;
    session.active.delete(review.thread.id);
    c.turnCompleted({threadId:review.thread.id,turnId:review.turn.id,status});
  }
  finish(reviews[0],'completed'); c.tick();
  assert.equal(reviews.length,2);
  assert.match(reviews[1].text,/无法连接模型服务/);
  finish(reviews[1],'failed');
  const due = parent.heartbeats[0].decisionAt;
  assert.ok(due>Date.now()+50000);
  c.tick(due-1); assert.equal(reviews.length,2);
  c.tick(due); assert.equal(reviews.length,3);
  await schedule(reviews[2]);
  finish(reviews[2],'completed');
  assert.equal(parent.heartbeats[0].decisionFailures,0);
  c.cancel(beat.id);
  c.tick(due+120000);
  assert.equal(reviews.length,3);
  assert.equal(parent.turns.filter(t=>t.id==='completion-issue').length,1);
});

test('desktop RPC distinguishes interrupt, queued cancellation and retry across a restart', {timeout:12000}, async t=>{
  const f=fixture(t), rpc=f.request;
  const parent=await rpc('coordinator/open');
  const workers=[];
  for(const name of ['库存','退货','独立预订']){
    const project=await rpc('project/create',{name});
    workers.push((await rpc('thread/start',{projectId:project.id})).id);
  }
  await rpc('models/save',{name:'Replay',provider:'compatible',baseUrl:'https://fixture.test/v1',auth:'none',models:['test'],makeDefault:true});
  const [stock,refund,booking]=workers;
  const stockRoot=f.state().threads[stock].cwd;
  const order=(threadId,task_key,after=[])=>({threadId,task_key,after,task:task_key,stages,strategy:'solo',
    acceptance:[{kind:'answer',expect:'返回交接说明'}]});
  const orders=[order(stock,'hold-stock'),order(refund,'cancel-refund',['hold-stock']),
    order(refund,'blocked-desk',['hold-stock']),order(booking,'independent')];
  const held=Promise.withResolvers();
  t.after(()=>held.resolve());
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    if(!options?.body) return Response.json({data:[]});
    const {messages,tools}=JSON.parse(options.body);
    const offers=name=>tools?.some(tool=>tool.function.name===name);
    const system=messages[0].content;
    let delta={content:'交接说明已交付'};
    if(offers('dispatch_plan')){
      delta={tool_calls:[{index:0,id:'plan',function:{name:'dispatch_plan',arguments:JSON.stringify({assignments:orders,handoff:'已安排四项工作。'})}}]};
    }else if(system.startsWith('You independently accept')){
      delta={content:JSON.stringify({status:'pass',summary:'交付通过',checks:[{finding:'交接说明可见',evidence:0}]})};
    }else if(offers('write_file') && system.includes('Project root: '+stockRoot+'\n')){
      await held.promise;
    }
    return new Response('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  async function until(check){
    for(let i=0;i<250;i++){
      const snapshot=f.state();
      if(check(snapshot)) return snapshot;
      await delay(10);
    }
    assert.fail('未观察到预期 RPC 状态');
  }
  const {turnId}=await rpc('turn/start',{id:parent,text:'安排 T 恤库存、待取消的退款、对账以及独立预订，并分别验收。'});
  const sent=await until(s=>s.threads[parent].heartbeats.length===4 && s.threads[parent].turns[0].status==='completed');
  const byKey=Object.fromEntries(sent.threads[parent].heartbeats.map(b=>[b.taskKey,b]));
  await rpc('coordinator/cancel',{id:byKey['cancel-refund'].id});
  await rpc('turn/interrupt',{id:stock});
  held.resolve();
  const settled=await until(s=>s.threads[parent].heartbeats.every(b=>b.completionDelivery==='received'));
  assert.equal(settled.threads[stock].turns[0].status,'interrupted');
  assert.equal(settled.threads[booking].turns[0].status,'completed');
  assert.equal(settled.threads[refund].turns.length,0);
  f.restart();
  await assert.rejects(rpc('coordinator/retry',{id:byKey['cancel-refund'].id}),/无需重试/);
  await rpc('coordinator/retry',{id:byKey['blocked-desk'].id});
  const final=await until(s=>s.threads[parent].heartbeats.find(b=>b.taskKey==='blocked-desk').completionDelivery==='received');
  const blocked=final.threads[parent].heartbeats.find(b=>b.taskKey==='blocked-desk');
  assert.equal(blocked.attempt,2);
  assert.equal(blocked.blockedBy,byKey['hold-stock'].id);
  assert.equal(blocked.state,'failed');
  assert.equal(final.threads[refund].turns.length,0);
  const reports=final.threads[parent].turns.filter(turn=>turn.id.startsWith('completion-'));
  assert.equal(reports.length,5);
  assert.equal(new Set(reports.map(v=>v.id)).size,5);
  assert.ok(reports.every(v=>v.assignmentReport.dispatchTurnId===turnId));
});

test('a busy Super Agent receives each failed step and its automatic decision once',t=>{
  const beat={id:'job',turnId:'work',threadId:'w',dispatchTurnId:'original',state:'pending',completionDelivery:'pending',monitor:{stages}};
  const {coordinator:c,parent,session}=heartbeatFixture(t,[beat]);
  session.active.set(parent.id,{});
  const events=[
    ['item/updated',{id:'command',name:'run_command',status:'failed',text:'private stdout\n退出状态 2'}],
    ['turn/childFailure',{id:'child',role:'构建',name:'read_file',status:'failed'}],
    ['turn/reviewFailure',{id:'probe',name:'run_command',status:'failed'}],
    ['item/updated',{id:'review',name:'review_delivery',verdict:'blocked',reviewSummary:'缺少输入',status:'failed'}],
    ['item/updated',{id:'decision',questionRoute:'coordinator',status:'completed',text:'完成可核对的部分'}],
  ];
  for (let replay=0;replay<2;replay++) for(const [method,item] of events)
    c.taskEvent(method,{threadId:'w',turnId:'work',item});
  assert.equal(parent.turns.length,0);
  assert.equal(parent.backgroundReviews.length,events.length);
  assert.ok(parent.heartbeats[0].decisionAt);
  session.active.clear();
  c.deliverReports(parent);
  assert.deepEqual(parent.turns.map(t=>t.assignmentReport.label),['工具报错','子 Agent 报错','验收工具报错','验收受阻','主 Agent 已答复']);
  assert.ok(parent.turns.every(r=>r.assignmentReport.dispatchTurnId==='original'));
  assert.match(parent.turns[0].items[0].text,/退出状态 2/);
  assert.doesNotMatch(parent.turns[0].items[0].text,/private stdout/);
});

test('an old automatic decision timer retires after the goal closes and an explicit reminder still runs',t=>{
  const now=Date.now();
  const beat={id:'job',dispatchKey:'key',state:'checked',dispatchTurnId:'source',threadId:'w',turnId:'work',
    completionDelivery:'received',decisionAt:now+30000};
  const {coordinator:c,parent,prompts}=heartbeatFixture(t,[beat]);
  parent.turns.push({id:'source',goalReview:{phase:'blocked'},items:[]});
  const reminder=c.schedule({reason:'明确指定的回访',delaySeconds:1},'followup');
  c.tick(reminder.dueAt);
  assert.equal(parent.heartbeats.find(b=>b.id===beat.id).decisionAt,undefined);
  c.tick(now+40000);
  assert.equal(prompts.length,1);
});
