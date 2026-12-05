import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync,writeFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.js';
import { Coordinator } from '../src/coordinator.js';

const stages = [{name:'实施',seconds:40,risk:'接口待核实'}];
function setup(t) {
  const first = {id:'first',projectId:'north',cwd:'/north',title:'北区',mode:'workspace',turns:[]};
  const second = {id:'second',projectId:'south',cwd:'/south',title:'南区',mode:'workspace',turns:[]};
  const parent = {id:'super-agent',turns:[],memory:[],heartbeats:[]};
  const state = {projects:[{id:'north',name:'north',cwd:'/north'},{id:'south',name:'south',cwd:'/south'}],
    threads:{'super-agent':parent,first,second},cloud:{url:''}};
  const started = [];
  const session = {active:new Map(),start(thread,task,_image,config,options) {
    const turn = {id:options.turnId,status:'running',startedAt:Date.now(),items:[{type:'user',text:task}]};
    thread.turns.push(turn);
    if (!options.heartbeat) started.push({thread,turn,options,config});
    return {turnId:turn.id};
  }};
  const store={state,thread:id=>state.threads[id],save() {}};
  const options={
    handlers:{'thread/start':({projectId})=>state.threads[projectId==='north'?'first':'second']},
    config:()=>({model:'fixture',baseUrl:'http://fixture',auth:'none'}),notify() {}
  };
  const c = new Coordinator(store,session,options);
  t.after(()=>c.stop());
  parent.turns.push({id:'request',items:[{type:'user',text:'跨区交接'}]});
  return {c,parent,started,session,store,options};
}
const dispatch=(c,parent,args)=>c.dispatch({task:'派发交接任务',stages,...args},parent);

test('new and reused chats and a restarted queue inherit the originating Super Agent turn',t=>{
  const {c,parent,started,store,options,session}=setup(t);
  const alpha={profileId:'alpha',model:'gpt-6-astra',effort:'xhigh'};
  const beta={profileId:'beta',model:'gpt-6-sol',effort:'low'};
  parent.modelSelection=store.state.threads.second.modelSelection=beta;
  const origin=parent.turns[0];
  origin.modelSource=['alpha','openai','https://alpha.invalid/v1',alpha.model];
  origin.modelEffort=alpha.effort;
  const config=selection=>({...selection,baseUrl:'https://'+selection.profileId+'.invalid/v1',auth:'none',key:'fixture-secret'});
  c.config=config;
  const originalStart=options.handlers['thread/start'];
  options.handlers['thread/start']=args=>{
    assert.deepEqual(args.modelSelection,alpha);
    return originalStart(args);
  };
  const first=dispatch(c,parent,{projectId:'north'});
  const queued=dispatch(c,parent,{threadId:'second',after:[first.heartbeatId]});
  assert.deepEqual(started[0].config,config(alpha));
  assert.deepEqual(started[0].options.assignmentModel,alpha);
  assert.deepEqual(parent.heartbeats.find(b=>b.id===queued.heartbeatId).modelSelection,alpha);
  assert.ok(!JSON.stringify(store.state).includes('fixture-secret'));
  c.stop();
  const saved=structuredClone(store.state);
  const restarted=new Coordinator({state:saved,thread:id=>saved.threads[id],save(){}},session,{...options,config});
  t.after(()=>restarted.stop());
  saved.threads.first.turns[0].status='completed';
  restarted.tick();
  assert.deepEqual(started[1].config,config(alpha));
  assert.deepEqual(started[1].options.assignmentModel,alpha);
  const next=saved.threads['super-agent'];
  next.turns.push({id:'another request',items:[{type:'user',text:'different model'}]});
  dispatch(restarted,next,{threadId:'first',task:'use new selection'});
  assert.deepEqual(started[2].config,config(beta));
});

test('queues a downstream project until the exact upstream turn completes and includes its report', t=>{
  const {c,parent,started}=setup(t);
  const upstream=dispatch(c,parent,{threadId:'first'});
  parent.turns.push({id:'request-2',items:[{type:'user',text:'等北区完成，再交给南区'}]});
  const downstream=dispatch(c,parent,{threadId:'second',after:[upstream.heartbeatId]});
  assert.equal(downstream.status,'queued');
  assert.equal(started.length,1);
  assert.equal(downstream.projectId,'south');
  const turn=started[0].turn;
  turn.items.push({type:'assistant',text:'已验证 2 个开放工单，总计 28 分钟。'},
    {type:'tool',name:'write_file',status:'completed',args:{path:'handoff.json'},text:'Created handoff.json'},
    {type:'tool',name:'run_command',status:'completed',args:{executable:'node'},text:'2 passed'});
  turn.status='completed';
  c.tick();
  assert.equal(started.length,2);
  assert.equal(started[1].thread.id,'second');
  assert.match(started[1].options.upstream[0].report,/28 分钟/);
  assert.equal(started[1].options.upstream[0].projectRoot,'/north');
  assert.equal(started[1].options.upstream[0].evidence[0].absolutePath,'/north/handoff.json');
  assert.deepEqual(started[1].options.upstreamWorkspaces,[{id:'first',name:'north',cwd:'/north'}]);
  assert.equal(c.overview().heartbeats.find(b=>b.id===downstream.heartbeatId).taskStatus,'running');
  c.tick();
  assert.equal(started.length,2);
});

test('failed exact upstream turn terminates queued work without dispatching it',t=>{
  const {c,parent,started}=setup(t);
  const upstream=dispatch(c,parent,{threadId:'first'});
  parent.turns.push({id:'request-2',items:[{type:'user',text:'下游'}]});
  const downstream=dispatch(c,parent,{threadId:'second',after:[upstream.heartbeatId]});
  started[0].turn.status='failed';
  started[0].thread.turns.push({id:'newer',status:'completed',items:[]});
  c.tick();
  const queued=c.overview().heartbeats.find(b=>b.id===downstream.heartbeatId);
  assert.equal(started.length,1);
  assert.equal(queued.state,'failed');
  assert.match(queued.error,/上游任务未完成/);
});

test('rejects dependencies that are not genuine dispatch receipts',t=>{
  const {c,parent}=setup(t);
  assert.throws(()=>dispatch(c,parent,{threadId:'second',after:['invented']}),/真实的上游派工回执/);
  assert.equal(parent.heartbeats.length,0);
});

test('a persisted two-parent join survives restart and a busy destination without duplicate execution', t=>{
  const {c,parent,started,session,store,options}=setup(t);
  const north=dispatch(c,parent,{threadId:'first',task:'north'});
  const south=dispatch(c,parent,{threadId:'second',task:'south'});
  const args={threadId:'first',task:'integration',after:[north.heartbeatId,south.heartbeatId]};
  const join=dispatch(c,parent,args);
  assert.equal(dispatch(c,parent,args).heartbeatId,join.heartbeatId);
  c.stop();
  const saved=JSON.parse(JSON.stringify(store.state));
  const recovered=new Coordinator({state:saved,thread:id=>saved.threads[id],save(){}},session,options);
  t.after(()=>recovered.stop());
  const target=saved.threads.first;
  target.turns[0].status='completed';
  recovered.tick();
  assert.equal(started.length,2);
  saved.threads.second.turns[0].status='completed';
  session.active.set(target.id,{});
  recovered.tick();
  assert.equal(started.length,2);
  session.active.delete(target.id);
  recovered.tick();recovered.tick();
  assert.equal(started.length,3);
  assert.equal(started[2].turn.id,join.turnId);
  assert.equal(started[2].options.upstream.length,2);
  assert.equal(dispatch(recovered,saved.threads['super-agent'],args).turnId,join.turnId);
  assert.equal(started.length,3);
});

test('reopening the store isolates an interrupted project from an independent accepted one using identical task keys',t=>{
  const {c,parent,started,session,store,options}=setup(t);
  const send=(threadId,task_key,after=[])=>c.dispatch({threadId,task_key,after,task:task_key,stages},parent);
  const first=send('first','build');
  const firstAudit=send('first','audit',['build']);
  parent.turns.push({id:'another-request',items:[{type:'user',text:'独立的第二项业务'}]});
  const second=send('second','build');
  const secondAudit=send('second','audit',['build']);
  const beforeCrash=started[0].turn;
  beforeCrash.items.push({type:'tool',name:'write_file',status:'completed',args:{path:'index.mjs'},text:'saved'});
  started[1].turn.status='completed';
  started[1].turn.acceptance={criteria:[],rounds:[{status:'pass'}]};
  c.stop();
  const directory=mkdtempSync(join(tmpdir(),'sa-portfolio-crash-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const writer=new Store(directory);
  Object.assign(writer.state,store.state);writer.save();
  const restored=new Store(directory);
  const recovered=new Coordinator(restored,session,options);
  t.after(()=>recovered.stop());
  recovered.tick();
  recovered.turnCompleted({threadId:'first',turnId:first.turnId,status:'completed'});
  recovered.tick();
  const data=restored.thread('super-agent');
  const failed=data.heartbeats.find(b=>b.id===firstAudit.heartbeatId);
  assert.equal(failed.state,'failed');
  assert.equal(failed.blockedBy,first.heartbeatId);
  assert.equal(restored.thread('first').turns[0].status,'interrupted');
  assert.equal(restored.thread('first').turns[0].items.filter(i=>i.name==='write_file' && i.status==='completed').length,1);
  assert.equal(started.length,3);
  assert.equal(started[2].turn.id,secondAudit.turnId);
  assert.equal(started[2].options.upstream[0].turnId,second.turnId);
  assert.ok(data.turns.some(t=>t.assignmentReport?.turnId===first.turnId && t.assignmentReport.dispatchTurnId==='request' && t.assignmentReport.label==='任务中断'));
});

test('cancelling a queued assignment stops its dependent while unrelated work continues',t=>{
  const {c,parent,started}=setup(t);
  const first=dispatch(c,parent,{threadId:'first'});
  const second=dispatch(c,parent,{threadId:'second',after:[first.heartbeatId]});
  const third=dispatch(c,parent,{threadId:'first',after:[second.heartbeatId]});
  c.cancel(second.heartbeatId);
  c.tick();
  assert.equal(parent.heartbeats.find(b=>b.id===third.heartbeatId).state,'failed');
  assert.equal(started[0].turn.status,'running');
  assert.equal(started.length,1);
});

test('the coordinator solo decision disables nesting at the receiving session', t=>{
  const {c,parent,started}=setup(t);
  dispatch(c,parent,{threadId:'first',strategy:'solo'});
  assert.equal(started[0].options.team,false);
  assert.throws(()=>dispatch(c,parent,{threadId:'second',strategy:'team'}),/分工计划/);
  assert.equal(started.length,1);
});

test('provider assignment aliases keep their scope through retries, dependency queues and restart', async t=>{
  const {c,parent,started,store,session,options}=setup(t);
  const tool=c.options(parent).tools.find(tool=>tool.name==='dispatch_task');
  const send=async args=>JSON.parse(await tool.run({stages,strategy:'solo',...args},{signal:new AbortController().signal}));
  const scoped=await send({threadId:'first',parent_task:'只处理 north 的分行文件',task_key:'north'});
  assert.equal(started[0].turn.items[0].text,'只处理 north 的分行文件');
  assert.equal(parent.heartbeats[0].reason,'只处理 north 的分行文件');
  assert.equal((await send({threadId:'first',task:'只处理 north 的分行文件',task_key:'north'})).turnId,scoped.turnId);
  const downstream=await send({threadId:'second',parent_task:'只在 south 汇总',after:['north']});
  assert.equal(downstream.status,'queued');
  assert.equal(parent.heartbeats.length,2);
  c.stop();
  const saved=JSON.parse(JSON.stringify(store.state));
  saved.threads.first.turns[0].status='completed';
  const recovered=new Coordinator({state:saved,thread:id=>saved.threads[id],save(){}},session,options);
  t.after(()=>recovered.stop());
  recovered.tick();
  assert.equal(started[1].turn.id,downstream.turnId);
  assert.equal(started[1].turn.items[0].text,'只在 south 汇总');
  assert.equal(started[1].options.dispatchMode,'full');
  assert.equal(started[1].options.upstream[0].turnId,scoped.turnId);
  assert.equal(started[1].options.originalRequest,'跨区交接');
});

test('rejects ambiguous assignment aliases and unknown fields before creating state', t=>{
  const {c,parent,started}=setup(t);
  assert.throws(()=>c.dispatch({threadId:'first',parent_task:'north',task:'south',stages,strategy:'solo'},parent),/task/);
  assert.throws(()=>c.dispatch({threadId:'first',task:'north',stages,strategy:'solo',typo:true},parent),/未识别/);
  assert.throws(()=>c.dispatch({threadId:'first',parent_task:'north',implementations:{},stages},parent),/implementations.parent_task/);
  assert.equal(started.length,0);
  assert.equal(parent.heartbeats.length,0);
});

test('only one unnamed assignment can inherit the original request, including on replay',t=>{
  const {c,parent,started}=setup(t);
  const args={threadId:'first',stages};
  parent.turns[0].history=[{kind:'assistant',calls:[{name:'dispatch_task'},{name:'dispatch_task'}]},{kind:'results',results:[]}];
  assert.throws(()=>c.dispatch(args,parent),/task/);
  parent.turns[0].history=[];
  assert.throws(()=>c.dispatch({...args,task_key:'subset'},parent),/task/);
  assert.equal(parent.heartbeats.length,0);
  const job=c.dispatch(args,parent);
  assert.equal(c.dispatch(args,parent).turnId,job.turnId);
  assert.throws(()=>c.dispatch({...args,threadId:'second'},parent),/task/);
  assert.deepEqual(started.map(job=>job.turn.items[0].text),['跨区交接']);
});
test('requires explicit text for a dependent assignment', t=>{
  const {c,parent,started}=setup(t);
  const upstream=dispatch(c,parent,{threadId:'first',task:'upstream',strategy:'solo'});
  assert.throws(()=>c.dispatch({threadId:'second',after:[upstream.heartbeatId],stages,strategy:'solo'},parent),/task/);
  assert.equal(started.length,1);
  assert.equal(parent.heartbeats.length,1);
});


test('a repeated cross-project task reuses one worker with validated roots and prefetched source paths', t => {
  const {c,parent,started}=setup(t);
  const first=dispatch(c,parent,{projectId:'north',projectName:'north',related_projects:['south'],
    input_paths:['policy.json','src/schema.json','policy.json'],task_key:'north',strategy:'solo'});
  assert.equal(first.projectId,'north');
  assert.equal(first.status,'running');
  assert.equal(started.length,1);
  assert.deepEqual(started[0].options.inputPaths,['policy.json','src/schema.json']);
  assert.deepEqual(started[0].options.workspaces,[{id:'south',name:'south',cwd:'/south'}]);
  assert.equal(started[0].options.dispatchMode,'full');
  assert.throws(()=>dispatch(c,parent,{projectId:'north',related_projects:['north'],task:'invalid'}),/根目录/);
  assert.throws(()=>dispatch(c,parent,{projectId:'north',related_projects:['south'],input_paths:['../private'],
    task:'invalid'}),/路径/);
});

test('a task key binds same-response cross-project joins and the final handoff links each dispatched turn', t => {
  const {c,parent,started}=setup(t);
  const upstream=dispatch(c,parent,{projectId:'north',task:'prepare upstream',task_key:'north',strategy:'solo'});
  const join=dispatch(c,parent,{projectId:'south',task:'combine upstream',task_key:'join',after:['north'],strategy:'solo'});
  assert.equal(join.status,'queued');
  assert.equal(started.length,1);
  const receipt={...upstream,heartbeatId:upstream.heartbeatId};
  const turn={history:[
    {kind:'assistant',text:'',calls:[{id:'dispatch',name:'dispatch_task',arguments:JSON.stringify({handoff:'任务已启动'})}]},
    {kind:'results',results:[{id:'dispatch',text:JSON.stringify(receipt),failed:false}]},
  ],items:[{name:'dispatch_task',status:'completed',text:JSON.stringify(receipt)}]};
  assert.match(c.finishDispatch(parent,turn),/\[north\]\(#work\/first\//);
  turn.history[0].calls[0].arguments='{}';
  assert.equal(c.finishDispatch(parent,turn),undefined);
  turn.id=parent.turns[0].id;
  turn.history.push({kind:'assistant',calls:[{id:'watch',name:'schedule_heartbeat'}]}, {kind:'results',results:[{id:'watch',text:'ok'}]});
  assert.match(c.finishDispatch(parent,turn,true),/2 份派工回执/);
  turn.id='different-request';
  assert.equal(c.finishDispatch(parent,turn,true),undefined);
});

test('handoff falls back safely when model tool data is truncated', t => {
  const {c,parent}=setup(t);
  const turn={history:[
    {kind:'assistant',text:'',calls:[{id:'dispatch',name:'dispatch_task',arguments:'{'}]},
    {kind:'results',results:[{id:'dispatch',text:'truncated',failed:false}]},
  ],items:[{name:'dispatch_task',status:'completed',text:'truncated'}]};
  assert.doesNotThrow(()=>c.finishDispatch(parent,turn));
  assert.equal(c.finishDispatch(parent,turn),undefined);
});

test('a downstream package can load verified transitive imports and receives artifacts produced by subagents', t=>{
  const {c,parent,started,store}=setup(t);
  store.state.projects.push({id:'app',name:'app',cwd:'/app'});
  store.state.threads.app={id:'app',projectId:'app',cwd:'/app',title:'应用',turns:[]};
  const first=dispatch(c,parent,{threadId:'first',task:'shared schema'});
  const second=dispatch(c,parent,{threadId:'second',task:'consumer library',after:[first.heartbeatId]});
  dispatch(c,parent,{threadId:'app',task:'integrated product',after:[second.heartbeatId]});
  started[0].turn.status='completed';
  c.tick();
  const lib=started[1];
  lib.turn.upstreamWorkspaces=lib.options.upstreamWorkspaces;
  lib.turn.items.push({type:'tool',name:'delegate_agents',agents:[{entries:[
    {name:'write_file',status:'completed',path:'src/api.mjs'},
    {name:'write_file',status:'failed',path:'no-artifact.mjs'},
  ]}]}, ...Array.from({length:5},()=>({type:'tool',name:'run_command',status:'completed',args:{},text:'ok'})));
  lib.turn.status='completed';
  c.tick();
  const product=started[2].options;
  assert.deepEqual(product.upstreamWorkspaces.map(p=>p.cwd),['/south','/north']);
  assert.deepEqual(product.upstream[0].artifacts,['/south/src/api.mjs']);
});

test('waiting on an unfinished join never traverses a finished upstream transcript',t=>{
  const {c,parent,started}=setup(t);
  const fast=dispatch(c,parent,{threadId:'first',task:'ready'});
  const slow=dispatch(c,parent,{threadId:'second',task:'running'});
  const join=dispatch(c,parent,{threadId:'first',task:'join',after:[fast.heartbeatId,slow.heartbeatId]});
  const turn=started[0].turn;
  turn.status='completed';
  let reads=0;
  const items=turn.items;
  Object.defineProperty(turn,'items',{get(){reads++;return items;}});
  const beat=parent.heartbeats.find(b=>b.id===join.heartbeatId);
  for(let i=0;i<20;i++) assert.equal(c.readyAt(beat,Date.now(),true),Infinity);
  assert.equal(reads,0);
});

test('downstream receipt reads use the exact ancestor turn and its saved review after restart', async t=>{
  const {c,parent,started,store,session,options}=setup(t);
  const source=dispatch(c,parent,{threadId:'first',task:'accept source'});
  const middle=dispatch(c,parent,{threadId:'second',task:'accept intermediate',after:[source.heartbeatId]});
  const final=dispatch(c,parent,{threadId:'first',task:'verify delivery',after:[middle.heartbeatId]});
  const original=started[0].turn;
  original.status='completed';
  original.acceptance={criteria:[{expect:'input is preserved'}],rounds:[{
    status:'pass',summary:'source accepted',checks:[{met:true,finding:'identical bytes'}],
    inputComparison:{records:[{path:'/north/source',status:'unchanged',before:{sha256:'a'},after:{sha256:'a'}}],omitted:2}
  }]};
  c.tick();
  started[1].turn.status='completed';
  store.state.threads.first.turns.push({id:'unrelated',status:'completed',items:[]});
  c.stop();
  const saved=structuredClone(store.state);
  const recovered=new Coordinator({state:saved,thread:id=>saved.threads[id],save(){}},session,options);
  t.after(()=>recovered.stop());
  recovered.tick();
  const job=started.at(-1);
  assert.equal(job.turn.id,final.turnId);
  const read=async turnId=>JSON.parse(await job.options.upstreamReceipt.run({turnId},{signal:new AbortController().signal}));
  const previous=await read(middle.turnId);
  assert.deepEqual(previous.dependencies,[{threadId:'first',turnId:source.turnId}]);
  const evidence=await read(source.turnId);
  assert.equal(evidence.reviewStatus,'pass');
  assert.deepEqual(evidence.checks,[{expect:'input is preserved',met:true,finding:'identical bytes'}]);
  assert.equal(evidence.omittedInputs,2);
  assert.deepEqual(evidence.inputs,[{path:'/north/source',status:'unchanged',before:'a',after:'a'}]);
  await assert.rejects(read('unrelated'),/不属于/);
  await assert.rejects(read(final.turnId),/不属于/);
});

test('a failed branch preserves its cause through two blocked projects while an independent join finishes', t=>{
  const {c,parent,started,store}=setup(t);
  for(const id of ['ledger','statement','metrics']){
    store.state.threads[id]={id,projectId:id,cwd:'/'+id,title:id,turns:[]};
  }
  const bad=dispatch(c,parent,{threadId:'first',task:'malformed source'});
  const good=dispatch(c,parent,{threadId:'second',task:'independent reconciliation'});
  const ledger=dispatch(c,parent,{threadId:'ledger',task:'combined ledger',after:[good.heartbeatId,bad.heartbeatId]});
  const statement=dispatch(c,parent,{threadId:'statement',task:'monthly statement',after:[ledger.heartbeatId]});
  dispatch(c,parent,{threadId:'metrics',task:'regional metrics',after:[good.heartbeatId]});
  Object.assign(started[0].turn,{status:'failed',error:'input record 42 has invalid currency'});
  started[1].turn.status='completed';
  c.tick();c.tick();
  assert.deepEqual(started.map(s=>s.thread.id),['first','second','metrics']);
  started[2].turn.status='completed';
  c.tick();
  for(const blocked of [ledger,statement]){
    const beat=parent.heartbeats.find(b=>b.id===blocked.heartbeatId);
    assert.equal(beat.state,'failed');
    assert.match(beat.error,/record 42/);
  }
  assert.equal(store.state.threads.metrics.turns[0].status,'completed');
});

for (const legacy of [false,true]) {
  test('retry revives only blocked queued descendants after restart with '+(legacy?'legacy':'current')+' receipts', t=>{
    const {c,parent,started,store,session,options} = setup(t);
    for (const id of ['stock','route','manifest','archive','cancelled','metrics']) {
      store.state.threads[id] = {id,projectId:id,cwd:'/'+id,title:id,turns:[]};
    }
    const failOnce = new Set(['stock','route']);
    const start = session.start;
    session.start = function(thread, ...args) {
      if (failOnce.delete(thread.id)) throw Error('unavailable '+thread.id);
      return start.call(this,thread,...args);
    };
    const gate = dispatch(c,parent,{threadId:'first'});
    const queue = (threadId, ...upstream) => dispatch(c,parent,{threadId,after:upstream.map(r=>r.heartbeatId)});
    const stock = queue('stock',gate), route = queue('route',gate);
    const manifest = queue('manifest',stock,route), archive = queue('archive',manifest);
    const cancelled = queue('cancelled',stock);
    queue('metrics',gate);
    c.cancel(cancelled.heartbeatId);
    started[0].turn.status = 'completed';
    c.tick(); c.tick(); c.tick();
    started.find(s=>s.thread.id === 'metrics').turn.status = 'completed';
    c.stop();
    const saved = structuredClone(store.state);
    const beats = () => saved.threads['super-agent'].heartbeats;
    const receipt = r => beats().find(b=>b.id === r.heartbeatId);
    assert.equal(receipt(manifest).blockedBy,stock.heartbeatId);
    assert.equal(receipt(archive).blockedBy,manifest.heartbeatId);
    if (legacy) for (const beat of beats()) delete beat.blockedBy;
    const recovered = new Coordinator({state:saved,thread:id=>saved.threads[id],save(){}},session,options);
    t.after(()=>recovered.stop());
    recovered.retry(stock.heartbeatId);
    assert.deepEqual([stock,route,manifest,archive,cancelled].map(r=>receipt(r).state),
      ['pending','failed','pending','pending','cancelled']);
    recovered.tick(); recovered.tick();
    assert.equal(receipt(manifest).blockedBy,route.heartbeatId);
    recovered.retry(route.heartbeatId);
    recovered.tick();
    saved.threads.stock.turns[0].status = 'completed';
    recovered.tick();
    assert.equal(saved.threads.manifest.turns.length,0);
    saved.threads.route.turns[0].status = 'completed';
    recovered.tick(); recovered.tick();
    assert.deepEqual(saved.threads.manifest.turns.map(t=>t.id),[manifest.turnId]);
    saved.threads.manifest.turns[0].status = 'completed';
    recovered.tick(); recovered.tick();
    assert.deepEqual(saved.threads.archive.turns.map(t=>t.id),[archive.turnId]);
    assert.deepEqual(started.map(s=>s.thread.id), ['first','metrics','stock','route','manifest','archive']);
    assert.equal(receipt(cancelled).state,'cancelled');
  });
}

test('independent assignments reuse a busy chat across restart and survive an unrelated failed turn', t => {
  const {c,parent,store,session,started,options} = setup(t);
  const start = session.start.bind(session);
  session.start = (thread,...args) => {
    if (session.active.has(thread.id)) throw Error('当前会话无法启动新任务');
    const receipt = start(thread,...args);
    session.active.set(thread.id,receipt.turnId);
    return receipt;
  };
  const send = (task, after=[]) => dispatch(c,parent,{threadId:'first',task,after});
  const first = send('sell');
  const second = send('return');
  const third = send('count');
  const blocked = dispatch(c,parent,{threadId:'second',task:'needs sales',after:[first.heartbeatId]});
  assert.equal(second.status,'queued');
  assert.equal(send('return').heartbeatId,second.heartbeatId);
  assert.equal(c.read({threadId:'first',turnId:second.turnId}).status.status,'queued');
  assert.throws(()=>c.read({threadId:'second',turnId:second.turnId}),/任务轮次不存在/);
  assert.deepEqual(parent.heartbeats.find(b=>b.id===second.heartbeatId).after,[]);
  assert.equal(started.length,1);
  c.stop();
  const saved = structuredClone(store.state);
  saved.threads.first.turns[0].status = 'interrupted';
  session.active.clear();
  const recovered = new Coordinator({state:saved,thread:id=>saved.threads[id],save(){}},session,options);
  t.after(()=>recovered.stop());
  recovered.tick();
  recovered.tick();
  assert.deepEqual(started.map(s=>s.turn.id),[first.turnId,second.turnId]);
  assert.equal(saved.threads['super-agent'].heartbeats.find(b=>b.id===blocked.heartbeatId).state,'failed');
  saved.threads.first.turns.at(-1).status = 'completed';
  session.active.delete('first');
  recovered.tick();
  recovered.tick();
  assert.deepEqual(started.map(s=>s.turn.id),[first.turnId,second.turnId,third.turnId]);
});

test('only runnable queued work reserves a free chat, in arrival order', t=>{
  const {c,parent,session,started}=setup(t);
  const start = session.start.bind(session);
  session.start = (thread,...args) => {
    assert.ok(!session.active.has(thread.id));
    session.active.set(thread.id,true);
    return start(thread,...args);
  };
  const gate=dispatch(c,parent,{threadId:'second',task:'upstream'});
  const wait=dispatch(c,parent,{threadId:'first',task:'needs upstream',after:[gate.heartbeatId]});
  const ready=dispatch(c,parent,{threadId:'first',task:'independent'});
  c.tick();
  assert.deepEqual(started.map(s=>s.turn.id),[gate.turnId,ready.turnId]);
  started.forEach(s=>{s.turn.status='completed'; session.active.delete(s.thread.id);});
  // A dispatch arriving between the busy turn ending and the next tick must
  // leave the older, now runnable assignment first in line.
  const last=dispatch(c,parent,{threadId:'first',task:'late arrival'});
  c.tick();
  assert.deepEqual(started.map(s=>s.turn.id),[gate.turnId,ready.turnId,wait.turnId]);
  started.at(-1).turn.status='completed'; session.active.delete('first');
  c.tick();
  assert.equal(started.at(-1).turn.id,last.turnId);
});

test('mixed project queues finish exactly the independent work across 64 seeded dependency graphs', t => {
  for (let seed=1; seed<=64; seed++) {
    let state=seed;
    const random = limit => {
      state=(Math.imul(1664525,state)+1013904223)>>>0;
      return Math.floor(state/4294967296*limit);
    };
    const {c,parent,session,started,store}=setup(t);
    const ids=['first','second','ledger','daily'];
    for (const id of ids.slice(2)) store.state.threads[id]={id,projectId:id,cwd:'/'+id,title:id,turns:[]};
    const jobs=[];
    const start=session.start.bind(session);
    session.start=(thread,task,image,config,options)=>{
      if (options.heartbeat) return start(thread,task,image,config,options);
      assert.equal(session.active.has(thread.id),false,'overlapping turns, seed '+seed);
      const receipt=start(thread,task,image,config,options);
      session.active.set(thread.id,options.turnId);
      return receipt;
    };
    for (let i=0; i<18; i++) {
      const parents=jobs.filter(()=>random(7)===0).slice(-3);
      const id=ids[random(ids.length)];
      const fail=(seed%3===0 && i===2) || (seed%5===0 && i===8);
      const eligible=parents.every(p=>p.eligible && !p.fail);
      const receipt=dispatch(c,parent,{threadId:id,task:'job '+i,after:parents.map(p=>p.receipt.heartbeatId)});
      jobs.push({receipt,parents,fail,eligible});
    }
    const expected=jobs.filter(j=>j.eligible).map(j=>j.receipt.turnId).sort();
    const byTurn=new Map(jobs.map(job=>[job.receipt.turnId,job]));
    const finished=new Set();
    for (let step=0; step<80; step++) {
      c.tick();
      const active=started.filter(s=>s.turn.status==='running');
      for (const {turn} of active) {
        const job=byTurn.get(turn.id);
        assert.ok(job.eligible && job.parents.every(p=>finished.has(p.receipt.turnId)),'started before required success, seed '+seed);
      }
      if (active.length) {
        const {turn,thread}=active[random(active.length)];
        turn.status=byTurn.get(turn.id).fail ? 'failed' : 'completed';
        if (turn.status==='completed') finished.add(turn.id);
        session.active.delete(thread.id);
        c.turnCompleted({threadId:thread.id,turnId:turn.id,status:turn.status});
      } else if (!parent.heartbeats.some(b=>b.assignment && b.state==='pending')) break;
    }
    assert.deepEqual(started.map(s=>s.turn.id).sort(),expected,'lost or duplicated dispatch, seed '+seed);
    assert.equal(session.active.size,0);
    for (const job of jobs.filter(j=>!j.eligible)) {
      assert.equal(parent.heartbeats.find(b=>b.id===job.receipt.heartbeatId).state,'failed');
    }
    c.stop();
  }
});

async function submitToolBatch(t, calls, corrections = []) {
  const {Session} = await import('../src/session.js');
  const {c,parent,store} = setup(t);
  const finished = Promise.withResolvers();
  const foreground = new Session(store, method => {
    if (method === 'turn/completed') finished.resolve();
  });
  let samples = 0;
  const batches = [calls,...corrections];
  foreground.sampleTurn = async () => {
    const next = batches[samples++];
    return next ? {kind:'assistant',text:'',calls:next} : {kind:'assistant',text:'需要修正派工。',calls:[]};
  };
  foreground.start(parent,'核对各分区并交接',null,
    {model:'fixture',provider:'compatible',auth:'none',baseUrl:'http://127.0.0.1:1'},
    {coordinator:c.options(parent)});
  await finished.promise;
  const turn = parent.turns.at(-1);
  assert.equal(turn.status,'completed',turn.error);
  const results = turn.history.find(message => message.kind === 'results').results;
  assert.deepEqual(results.map(r=>r.id),calls.map(call=>call.id));
  return {c,parent,results,samples,turn};
}

function proposal(id,key,after = [], extras = {}) {
  return {id,name:'dispatch_task',arguments:JSON.stringify({
    threadId:'first', task:key, stages, strategy:'solo', task_key:key, after, ...extras,
  })};
}

test('one model response admits reverse-order branches, joins and an idempotent retry', async t=>{
  const calls = [
    proposal('publish','publish',['summary','audit']), proposal('summary','summary',['east','west']),
    proposal('audit','audit',['east']), proposal('west','west',[],{threadId:'second'}),
    proposal('east','east'), proposal('repeat','east',[],{handoff:'已安排全部交接。'}),
  ];
  const {samples,parent,results,turn} = await submitToolBatch(t,calls);
  assert.equal(results.filter(r=>r.failed).length,0);
  assert.equal(samples,1);
  assert.equal(parent.heartbeats.length,5);
  const byKey = new Map(parent.heartbeats.map(b=>[b.taskKey,b]));
  for (const call of calls) {
    const args = JSON.parse(call.arguments);
    const receipt = JSON.parse(results.find(r=>r.id===call.id).text);
    assert.equal(receipt.heartbeatId,byKey.get(args.task_key).id);
    assert.deepEqual((byKey.get(args.task_key).after ?? []).map(p=>p.id),args.after.map(k=>byKey.get(k).id));
  }
  assert.equal((turn.items.at(-1).text.match(/\]\(/g) ?? []).length,5);
});

test('cycles, conflicting producers and missing receipts leave an independent branch runnable', async t=>{
  const calls = [
    proposal('a','a',['b']),proposal('b','b',['a']),proposal('join','join',['a','ok']),
    proposal('unknown','unknown',['unverified']),proposal('p1','price'),
    proposal('p2','price',[],{task:'different price'}),proposal('invoice','invoice',['price']),
    proposal('ok','ok',[],{handoff:'全部已派发'}),
  ];
  const {parent,results,samples} = await submitToolBatch(t,calls);
  assert.deepEqual(parent.heartbeats.map(b=>b.taskKey),['ok']);
  assert.equal(samples,2);
  assert.deepEqual(results.filter(r=>!r.failed).map(r=>r.id),['ok']);
  assert.match(results[0].text,/循环/);
  assert.match(results[4].text,/短名/);
});

test('an intervening coordinator tool keeps its observation point', async t=>{
  const calls = [proposal('early','early',['later']),
    {id:'inspect',name:'read_chat',arguments:JSON.stringify({threadId:'first'})},proposal('later','later')];
  const {parent,results} = await submitToolBatch(t,calls);
  assert.deepEqual(parent.heartbeats.map(b=>b.taskKey),['later']);
  assert.equal(results[0].failed,true);
  assert.equal(results[1].failed,false);
  assert.deepEqual(JSON.parse(results[1].text).turns,[]);
  assert.equal(results[2].failed,false);
});

test('every ordering of a five-order diamond and join binds the same receipts in one model reply', async t=>{
  const parents = {east:[], west:[], audit:['east'], ledger:['east','west'], archive:['ledger','audit']};
  function* permutations(keys) {
    if (!keys.length) yield [];
    for (const key of keys) {
      for (const rest of permutations(keys.filter(other=>other!==key))) yield [key,...rest];
    }
  }
  let count = 0;
  for (const order of permutations(Object.keys(parents))) {
    const calls = order.map((key,i)=>proposal(key,key,parents[key],{
      threadId:['west','audit'].includes(key) ? 'second' : 'first',
      ...(i===order.length-1 && {handoff:'已派发。'}),
    }));
    const {parent,results,samples,c} = await submitToolBatch(t,calls);
    assert.equal(samples,1);
    assert.ok(results.every(r=>!r.failed));
    assert.equal(parent.heartbeats.length,order.length);
    const receipts = new Map(results.map(r=>[r.id,JSON.parse(r.text).heartbeatId]));
    for (const beat of parent.heartbeats) {
      assert.deepEqual((beat.after ?? []).map(ref=>ref.id),parents[beat.taskKey].map(k=>receipts.get(k)));
    }
    c.stop();
    count++;
  }
  assert.equal(count,120);
});

test('a corrected branch can join an earlier success without running it twice', async t=>{
  const calls = [proposal('fan-in','report',['east','west']),
    proposal('bad','east',[],{stages:[]}),proposal('good','west',[],{threadId:'second'})];
  const correction = [proposal('retry-report','report',['east','west']),proposal('fixed','east'),
    proposal('repeat-good','west',[],{threadId:'second',handoff:'已补齐交接。'})];
  const {parent,results,turn,samples} = await submitToolBatch(t,calls,[correction]);
  assert.deepEqual(results.map(r=>r.failed),[true,true,false]);
  assert.match(results[0].text,/east/);
  assert.equal(samples,2);
  assert.equal(parent.heartbeats.length,3);
  const accepted = turn.history.filter(m=>m.kind==='results')[1].results;
  assert.deepEqual(accepted.map(r=>r.id),correction.map(call=>call.id));
  assert.ok(accepted.every(r=>!r.failed));
  assert.equal(JSON.parse(accepted[2].text).heartbeatId,JSON.parse(results[2].text).heartbeatId);
  const join = parent.heartbeats.find(b=>b.taskKey==='report');
  assert.deepEqual(join.after.map(p=>p.id),[JSON.parse(accepted[1].text).heartbeatId,JSON.parse(results[2].text).heartbeatId]);
});

function planCall(id, proposals) {
  return {id,name:'dispatch_plan',arguments:JSON.stringify({
    assignments:proposals.map(p=>JSON.parse(p.arguments)),handoff:'已交接，请查看各工单。',
  })};
}

test('a single dispatch_plan call takes a reverse-order cross-project plan and returns verified links', async t=>{
  const plan = planCall('p',[proposal('r','report',['east','west']),proposal('w','west',[],{threadId:'second'}),proposal('e','east')]);
  const {samples,parent,results,turn} = await submitToolBatch(t,[plan]);
  assert.equal(samples,1);
  const output = JSON.parse(results[0].text);
  assert.equal(output.complete,true);
  assert.deepEqual(output.receipts.map(r=>r.task_key),['report','west','east']);
  assert.equal(output.receipts[0].status,'queued');
  for (const receipt of output.receipts) assert.ok(parent.heartbeats.some(b=>b.id===receipt.heartbeatId && b.turnId===receipt.turnId));
  assert.equal((turn.items.at(-1).text.match(/\]\(/g) ?? []).length,3);
});

test('misplaced batch fields report the actual mistake before creating any work orders',t=>{
  const {c,parent,started}=setup(t);
  const assignments=[{threadId:'first',task_key:'build',task:'build north',stages,strategy:'solo'}];
  assert.throws(()=>c.dispatchPlan({assignments,projectName:'north',stages},parent),/顶层.*projectName, stages/);
  assert.equal(parent.heartbeats.length,0);
  assert.equal(started.length,0);
  assert.equal(c.dispatchPlan({assignments},parent).complete,true);
  assert.equal(started.length,1);
});

test('a partial batch keeps individual receipts and accepts a later repair without redispatching healthy jobs', async t=>{
  const initial = planCall('p',[proposal('f','final',['west','east']),proposal('w','west',[],{threadId:'second'}),proposal('e','east',[],{stages:[]})]);
  const retry = planCall('p2',[proposal('f','final',['west','east']),proposal('e','east')]);
  const {samples,parent,results,turn}=await submitToolBatch(t,[initial],[[retry]]);
  const initialResult=JSON.parse(results[0].text);
  assert.equal(initialResult.complete,false);
  assert.deepEqual(initialResult.receipts.map(r=>!!r.error),[true,false,true]);
  assert.equal(samples,2);
  assert.equal(parent.heartbeats.length,3);
  assert.equal((turn.items.at(-1).text.match(/\]\(/g) ?? []).length,3);
});

test('a later unrelated handoff cannot automatically close an outstanding failed branch',async t=>{
  const initial=planCall('p',[proposal('f','final',['west']),proposal('w','west',[],{stages:[]})]);
  const unrelated=planCall('q',[proposal('e','east')]);
  const {samples,parent}=await submitToolBatch(t,[initial],[[unrelated]]);
  assert.equal(samples,3);
  assert.deepEqual(parent.heartbeats.map(b=>b.taskKey),['east']);
});

test('cancelled queues settle exactly once after restart while unsupervised active work can finish', async t=>{
  const {c,parent,started,store,session,options}=setup(t);
  const stock=dispatch(c,parent,{threadId:'first',task:'T 恤库存'});
  const queued=dispatch(c,parent,{threadId:'second',task:'等待库存后对账',after:[stock.heartbeatId]});
  const child=dispatch(c,parent,{threadId:'first',task:'等待对账后汇总',after:[queued.heartbeatId]});
  parent.turns.push({id:'independent',items:[{type:'user',text:'独立业务'}]});
  const other=dispatch(c,parent,{threadId:'second',task:'独立工单'});
  c.cancel(queued.heartbeatId);
  c.cancel(stock.heartbeatId);
  c.stop();
  const directory=mkdtempSync(join(tmpdir(),'sa-cancel-recover-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const writer=new Store(directory);
  Object.assign(writer.state,store.state);
  // Emulate an older saved cancellation and an upstream which finished after its watch stopped.
  writer.thread('super-agent').heartbeats.find(b=>b.id===queued.heartbeatId).completionDelivery='pending';
  started[0].turn.status='completed';
  writer.save();
  const disk=new Store(directory);
  const recovered=new Coordinator(disk,session,options);
  t.after(()=>recovered.stop());
  for(let i=0;i<4;i++) recovered.tick();
  const thread=disk.thread('super-agent');
  const read=job=>thread.heartbeats.find(b=>b.id===job.heartbeatId);
  const reports=job=>thread.turns.filter(r=>r.id.startsWith('completion-') && r.assignmentReport.turnId===job.turnId);
  for(const job of [queued,stock,child]){
    recovered.turnCompleted({threadId:job.threadId,turnId:job.turnId,status:'completed'});
    assert.equal(read(job).completionDelivery,'received');
    assert.equal(reports(job).length,1);
  }
  assert.equal(reports(queued)[0].assignmentReport.label,'排队任务已取消');
  assert.equal(read(queued).decisionAt,undefined);
  assert.equal(read(child).blockedBy,queued.heartbeatId);
  assert.equal(read(stock).state,'cancelled');
  assert.equal(read(stock).decisionAt,undefined);
  assert.equal(disk.thread('second').turns.some(v=>v.id===queued.turnId),false);
  assert.equal(started.filter(s=>s.turn.id===other.turnId).length,1);
  assert.throws(()=>recovered.retry(queued.heartbeatId),/无需重试/);
});

for(const fault of ['missing-verdict','revise','blocked','foreign-receipt','missing-receipt']){
  test('a completed but unverified upstream cannot release dependent work: '+fault,t=>{
    const {c,parent,started}=setup(t);
    const first=dispatch(c,parent,{threadId:'first',task:'库存'});
    const second=dispatch(c,parent,{threadId:'second',task:'退款'});
    const desk=dispatch(c,parent,{threadId:'second',task:'最终对账',after:[first.heartbeatId]});
    const ref=parent.heartbeats.find(b=>b.id===desk.heartbeatId).after[0];
    for(const {turn} of started) turn.status='completed';
    if(fault.endsWith('receipt')) ref.id=fault==='foreign-receipt'?second.heartbeatId:'missing';
    else started[0].turn.acceptance={criteria:[],rounds:fault==='missing-verdict'?[]:[{status:fault}]};
    c.tick(); c.tick();
    assert.equal(started.length,2);
    const beat=parent.heartbeats.find(b=>b.id===desk.heartbeatId);
    assert.equal(beat.state,'failed');
    assert.match(beat.error,/验收|回执/);
    assert.throws(()=>c.readUpstreamReceipt(beat,first.turnId),/验收|上游/);
  });
}

test('cancelling an active heartbeat still waits for the delivery before final goal review',async t=>{
  const {c,parent,started}=setup(t);
  const source=parent.turns[0];
  source.status='completed';
  source.goalReview={phase:'waiting',rounds:[],criteria:[{kind:'answer',expect:'验收实际交付',threadId:'first'}]};
  const job=dispatch(c,parent,{threadId:'first',task:'核对到账'});
  let checks=0;
  c.assessDelivery=async()=>{checks++; return {status:'pass',summary:'完成',checks:[{met:true,finding:'已交付'}],evidence:[]};};
  c.cancel(job.heartbeatId);
  assert.equal(c.goalDue(parent,source),Infinity);
  await c.checkGoal(parent,source);
  assert.equal(source.goalReview.phase,'waiting');
  started[0].turn.status='completed';
  c.turnCompleted({threadId:'first',turnId:job.turnId,status:'completed'});
  await c.checkGoal(parent,source);
  assert.equal(checks,1);
  assert.equal(source.goalReview.phase,'passed');
});

test('an archived destination can recover the original blocked goal after retry and restart',async t=>{
  const {c,parent,store,session,started,options}=setup(t);
  const source=parent.turns[0];
  source.status='completed';
  source.goalReview={phase:'waiting',rounds:[],criteria:[{kind:'answer',expect:'完成汇总',threadId:'second'}]};
  const gate=dispatch(c,parent,{threadId:'first',task:'库存'});
  const desk=dispatch(c,parent,{threadId:'second',task:'汇总',after:[gate.heartbeatId]});
  store.state.threads.second.archived=true;
  started[0].turn.status='completed';
  for(let i=0;i<4;i++) c.tick();
  assert.equal(source.goalReview.phase,'blocked');
  c.stop();
  const disk=structuredClone(store.state);
  const saved=disk.threads['super-agent'], restoredSource=saved.turns[0];
  const recovery=new Coordinator({state:disk,save(){},thread:id=>disk.threads[id]},session,{...options,
    assessDelivery:async()=>({status:'pass',summary:'汇总通过',checks:[{met:true,finding:'准确'}],evidence:[]})});
  t.after(()=>recovery.stop());
  disk.threads.second.archived=false;
  recovery.retry(desk.heartbeatId);
  recovery.tick();
  assert.equal(disk.threads.second.turns.length,1);
  assert.equal(recovery.goalDue(saved,restoredSource),Infinity);
  disk.threads.second.turns[0].status='completed';
  recovery.turnCompleted({threadId:'second',turnId:desk.turnId,status:'completed'});
  await recovery.checkGoal(saved,restoredSource);
  assert.equal(restoredSource.goalReview.phase,'passed');
  const reports=saved.turns.filter(v=>v.id.startsWith('completion-') && v.assignmentReport.turnId===desk.turnId);
  assert.deepEqual(reports.map(v=>v.assignmentReport.label),['任务受阻','本机 Agent 回报']);
});

test('retry before the heartbeat tick delivers the old attempt records for a failed queue and its descendants',t=>{
  const {c,parent,store,started}=setup(t);
  const gate=dispatch(c,parent,{threadId:'first',task:'库存'});
  const queue=dispatch(c,parent,{threadId:'second',task:'退货',after:[gate.heartbeatId]});
  const child=dispatch(c,parent,{threadId:'first',task:'对账',after:[queue.heartbeatId]});
  store.state.threads.second.archived=true;
  started[0].turn.status='completed';
  c.tick();
  c.tick();
  const frame=()=>parent.heartbeats.find(b=>b.id===child.heartbeatId);
  assert.equal(frame().state,'failed');
  assert.equal(frame().completionDelivery,'pending');
  store.state.threads.second.archived=false;
  c.retry(queue.heartbeatId);
  assert.equal(frame().attempt,2);
  for(const job of [queue,child]){
    assert.equal(parent.turns.filter(v=>v.id==='completion-'+job.heartbeatId && v.assignmentReport.label==='任务受阻').length,1);
  }
  c.tick();
  started.at(-1).turn.status='completed';
  c.tick(); c.tick();
  started.at(-1).turn.status='completed';
  c.tick(); c.tick();
  assert.deepEqual(started.map(s=>s.turn.id),[gate.turnId,queue.turnId,child.turnId]);
  for(const job of [queue,child]){
    assert.equal(parent.turns.filter(v=>v.id==='completion-'+job.heartbeatId+'-2').length,1);
  }
});

test('one malformed saved dependency list cannot stop independent jobs on restart',t=>{
  for(const corrupted of [null,{},[null]]){
    const {c,parent,store,session,options,started}=setup(t);
    const gate=dispatch(c,parent,{threadId:'first',task:'第一项业务'});
    const broken=dispatch(c,parent,{threadId:'first',task:'损坏的交接',after:[gate.heartbeatId]});
    const healthy=dispatch(c,parent,{threadId:'second',task:'独立交接',after:[gate.heartbeatId]});
    c.stop();
    const saved=structuredClone(store.state);
    saved.threads.first.turns[0].status='completed';
    const records=saved.threads['super-agent'].heartbeats;
    records.find(b=>b.id===broken.heartbeatId).after=corrupted;
    const restored=new Coordinator({state:saved,save(){},thread:id=>saved.threads[id]},session,options);
    t.after(()=>restored.stop());
    restored.tick(); restored.tick();
    const failed=saved.threads['super-agent'].heartbeats.find(b=>b.id===broken.heartbeatId);
    assert.equal(failed.state,'failed');
    assert.match(failed.error,/回执/);
    assert.equal(failed.completionDelivery,'received');
    assert.deepEqual(started.map(s=>s.turn.id),[gate.turnId,healthy.turnId]);
    restored.retry(broken.heartbeatId);
    restored.tick();
    assert.equal(saved.threads.first.turns.length,1);
    restored.stop();
  }
});

test('final goal reviewer receives persisted acceptance chronology and file comparisons only for its source',async t=>{
  const {c,parent,started}=setup(t);
  const source=parent.turns[0];
  const stock=dispatch(c,parent,{threadId:'first',task:'库存'});
  const desk=dispatch(c,parent,{threadId:'second',task:'对账',after:[stock.heartbeatId]});
  const finish=({turn},at,extra={})=>{
    turn.status='completed';turn.finishedAt=at;
    turn.acceptance={rounds:[{status:'pass',at,inputComparison:{records:[{path:'SPEC.md',status:'unchanged'}]}}],...extra};
  };
  finish(started[0],Date.now());
  c.tick();
  const dependency=started[1].options.upstream[0];
  finish(started[1],Date.now(),{dependencies:[{threadId:dependency.threadId,turnId:dependency.turnId,finishedAt:dependency.finishedAt,reviewStatus:dependency.reviewStatus}]});
  c.turnCompleted({threadId:'second',turnId:desk.turnId,status:'completed'});
  parent.turns.push({id:'other-source',items:[{type:'user',text:'其他业务'}]});
  dispatch(c,parent,{threadId:'first',task:'独立业务'});
  source.status='completed';
  source.goalReview={phase:'waiting',rounds:[],criteria:[{kind:'answer',expect:'汇总',threadId:'second'}]};
  let observed;
  c.assessDelivery=async(_config,input)=>{
    observed=input;
    return {status:'pass',summary:'已交付',checks:[{met:true,finding:'已交接'}],evidence:[]};
  };
  await c.checkGoal(parent,source);
  assert.deepEqual(observed.executionTrace.map(r=>r.turnId),[stock.turnId,desk.turnId]);
  const [first,last]=observed.executionTrace;
  assert.equal(first.review,'pass');
  assert.ok(first.finishedAt<=last.startedAt);
  assert.deepEqual(last.after,[{id:stock.heartbeatId,threadId:stock.threadId,turnId:stock.turnId}]);
  assert.equal(last.acceptedInputs[0].turnId,stock.turnId);
  assert.deepEqual(observed.inputComparison.map(v=>[v.turnId,v.records[0].status]),[[stock.turnId,'unchanged'],[desk.turnId,'unchanged']]);
});

test('a protected project comparison survives restart and detects an actual change without assigning it',async t=>{
  const {c,parent,store,started,session,options}=setup(t);
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'tee-archive-')));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'legacy.txt');
  writeFileSync(path,'old');
  store.state.projects.push({id:'archived-assets',name:'保留项目',cwd:directory});
  const source=parent.turns[0];
  source.status='running';
  source.goalReview={phase:'waiting',rounds:[],criteria:[{kind:'inspect',expect:'历史文件未变',threadId:'first'}]};
  const preserve=c.options(parent).tools.find(tool=>tool.name==='preserve_project');
  const signal=new AbortController().signal;
  const args={projectId:'archived-assets'};
  const before=await preserve.run(args,{signal});
  const job=dispatch(c,parent,{threadId:'first',task:'处理库存'});
  writeFileSync(path,'different');
  assert.equal(await preserve.run(args,{signal}),before);
  await assert.rejects(preserve.run({projectId:'south'},{signal}),/实施前基线/);
  source.status='completed';
  started[0].turn.status='completed';
  c.turnCompleted({threadId:'first',turnId:job.turnId,status:'completed'});
  c.stop();
  const disk=structuredClone(store.state);
  const restored=new Coordinator({state:disk,save(){},thread:id=>disk.threads[id]},session,{...options,assessDelivery:async(_cfg,input)=>{
    const protectedInput=input.inputComparison.find(c=>c.projectId==='archived-assets');
    assert.ok(protectedInput.capturedAt<=started[0].turn.startedAt);
    assert.deepEqual(protectedInput.records.map(r=>r.status),['changed']);
    assert.ok(!input.roots.includes(directory));
    return {status:'blocked',summary:'保留文件变化',checks:[{met:false,finding:'摘要变化'}],evidence:[]};
  }});
  t.after(()=>restored.stop());
  const thread=disk.threads['super-agent'];
  await restored.checkGoal(thread,thread.turns[0]);
  assert.equal(thread.turns[0].goalReview.rounds[0].summary,'保留文件变化');
  assert.equal(started.length,1);
});

test('a busy chat explains a queued dispatch while its current worker waits for a human',t=>{
  const {c,parent,started,session}=setup(t);
  dispatch(c,parent,{threadId:'first',task:'部署'});
  const current=started[0].turn;
  session.active.set('first',{});
  current.items.push({id:'ask',type:'tool',status:'waiting',request:{type:'question',question:'确认目标？'}});
  const q=dispatch(c,parent,{threadId:'first',task:'验证'});
  const pending=()=>parent.heartbeats.find(b=>b.id===q.heartbeatId);
  const now=Date.now();
  c.advanceAssignment(parent,pending(),now);
  c.advanceAssignment(parent,pending(),now+60000);
  const reports=parent.turns.filter(r=>r.assignmentReport?.turnId===q.turnId);
  assert.deepEqual(reports.map(r=>r.assignmentReport.label),['派工已排队']);
  assert.match(reports[0].items[0].text,/等待答复/);
  assert.equal(started.length,1);
});

test('a project dispatch retried using the assigned chat returns the same work receipt',t=>{
  const {c,parent,started}=setup(t);
  const request={projectId:'north',task:'执行本次项目发布'};
  const first=dispatch(c,parent,request);
  const retry=dispatch(c,parent,{threadId:first.threadId,task:request.task});
  assert.equal(retry.turnId,first.turnId);
  assert.equal(started.length,1);
});

test('matching task text in distinct explicit chats stays independent',t=>{
  const {c,parent,started,store}=setup(t);
  const west=store.state.threads.west={...store.state.threads.first,id:'west',turns:[]};
  const job={task:'发布当前项目'};
  const first=dispatch(c,parent,{threadId:'first',...job});
  const second=dispatch(c,parent,{threadId:west.id,...job});
  assert.notEqual(first.turnId,second.turnId);
  assert.throws(()=>dispatch(c,parent,{projectId:'north',...job}),/多份匹配回执/);
  assert.equal(started.length,2);
});
