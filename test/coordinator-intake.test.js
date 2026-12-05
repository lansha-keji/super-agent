import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createService} from '../src/service.js';
import {Store} from '../src/store.js';

async function until(read) {
  for(let i=0;i<200;i++){
    const result=await read();
    if(result)return result;
    await delay(10);
  }
  assert.fail('expected state transition did not arrive');
}

test('desktop accepts concurrent commands, cancels just one and drains durable receipts in order after restart',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'super-intake-'));
  const store=new Store(directory);
  store.state.modelSettings={profiles:[{id:'local',name:'local',provider:'compatible',auth:'none',baseUrl:'http://localhost:1234',models:['fixture']}],defaultSelection:{profileId:'local',model:'fixture'}};
  store.save();
  t.mock.method(globalThis,'fetch',async (url,{signal})=>String(url).endsWith('/models') ? Response.json({data:[]}) : new Promise((_,reject)=>{
    if(signal.aborted)reject(signal.reason);
    else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  const started=[];
  const open=()=>createService({directory,emit(method,p){if(method==='turn/started')started.push(p.turn.id);}});
  let app=open();
  t.after(()=>{app.stop();rmSync(directory,{recursive:true,force:true});});
  const id=await app.request('coordinator/open');
  const submit=(requestId,text,image)=>app.request('turn/start',{id,requestId,text,image});
  const [a,b,c,d]=Array.from({length:4},()=>randomUUID());
  const picture='data:image/png;base64,YQ==';
  const [first,second,third]=await Promise.all([submit(a,'first'),submit(b,'second',picture),submit(c,'third')]);
  assert.deepEqual([first.turnId,second.turnId,third.turnId],[a,b,c]);
  assert.deepEqual([second.status,third.status],['queued','queued']);
  assert.deepEqual(await submit(b,'second',picture),second);
  await assert.rejects(submit(b,'changed',picture),/内容/);
  await submit(d,'cancel this');
  await app.request('coordinator/cancelCommand',{turnId:d});
  assert.equal((await submit(d,'cancel this')).status,'cancelled');
  const disk=()=>JSON.parse(readFileSync(store.file)).threads[id];
  assert.deepEqual(disk().turns.map(t=>t.id),[a]);
  assert.deepEqual(disk().pendingCommands.map(c=>c.id),[b,c]);
  app.stop();
  await until(()=>disk().turns[0].status==='interrupted');
  app=open();
  await until(()=>started.includes(b));
  assert.equal(disk().turns.at(-1).items[0].image,picture);
  assert.equal((await submit(a,'first')).status,'interrupted');
  await assert.rejects(app.request('coordinator/cancelCommand',{turnId:b}),/等待/);
  await app.request('turn/interrupt',{id,turnId:b});
  await until(()=>started.includes(c));
  await assert.rejects(app.request('turn/interrupt',{id,turnId:b}),/当前/);
  assert.equal((await submit(c,'third')).status,'running');
  await app.request('turn/interrupt',{id,turnId:c});
  await until(()=>disk().turns.at(-1).status==='interrupted');
  assert.deepEqual(started,[a,b,c]);
  assert.deepEqual(disk().pendingCommands,[]);
});

test('failed admission writes are retryable and a failed promotion cannot discard the queue or start the wrong command',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'super-intake-write-'));
  const store=new Store(directory);
  const profile={id:'local',name:'local',provider:'compatible',auth:'none',baseUrl:'http://localhost:1234',models:['fixture']};
  store.state.modelSettings={profiles:[profile],defaultSelection:{profileId:profile.id,model:'fixture'}};
  store.save();
  t.mock.method(globalThis,'fetch',async (url,{signal})=>{
    if(String(url).endsWith('/models'))return Response.json({data:[]});
    return new Promise((_,reject)=>{
      if(signal.aborted)reject(signal.reason);
      else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
  });
  const app=createService({directory,emit(){}});
  t.after(()=>{app.stop();rmSync(directory,{recursive:true,force:true});});
  const id=await app.request('coordinator/open');
  const [a,b,c]=Array.from({length:3},()=>randomUUID());
  const submit=(key,text)=>app.request('turn/start',{id,requestId:key,text});
  const disk=()=>JSON.parse(readFileSync(store.file)).threads[id];
  await submit(a,'prior command');
  const save=Store.prototype.save;
  let failWhen;
  t.mock.method(Store.prototype,'save',function(){
    if(failWhen?.(this.thread(id))){failWhen=undefined;throw Error('simulated disk failure');}
    return save.call(this);
  });
  failWhen=t=>t.pendingCommands?.some(item=>item.id===b);
  await assert.rejects(submit(b,'next project'),/disk failure/);
  assert.ok(!disk().pendingCommands?.length);
  await submit(b,'next project');
  await submit(c,'independent project');
  failWhen=t=>t.cancelledCommands?.[b];
  await assert.rejects(app.request('coordinator/cancelCommand',{turnId:b}),/disk failure/);
  assert.equal((await submit(b,'next project')).status,'queued');
  failWhen=t=>t.turns.at(-1).id===b;
  await app.request('turn/interrupt',{id,turnId:a});
  await until(()=>disk().turns.at(-1).id===c);
  assert.equal(disk().pendingCommands[0].error,'simulated disk failure');
  assert.equal((await submit(b,'next project')).status,'blocked');
  await app.request('coordinator/retryCommand',{turnId:b});
  await app.request('turn/interrupt',{id,turnId:c});
  await until(()=>disk().turns.at(-1).id===b);
  await app.request('turn/interrupt',{id,turnId:b});
  await until(()=>disk().turns.at(-1).status==='interrupted');
  assert.deepEqual(disk().turns.map(t=>t.id),[a,c,b]);
});

test('project search distinguishes identical folder names across workspaces, including projects outside the first index page',async t=>{
  const {Coordinator}=await import('../src/coordinator.js');
  const directory=mkdtempSync(join(tmpdir(),'super-intake-catalog-'));
  const store=new Store(directory);
  for(let i=0;i<19;i++){
    const id='p'+i, cwd='/branches/site-'+i+'/release';
    store.state.projects.push({id,cwd,name:'release'});
    store.state.threads[id]={id,projectId:id,cwd,title:'交付',updatedAt:i,turns:[]};
  }
  const c=new Coordinator(store,{active:new Map()},{notify(){}});
  t.after(()=>{c.stop();rmSync(directory,{recursive:true,force:true});});
  const root=store.state.projects.at(-1).cwd;
  const found=c.catalog({query:root});
  assert.deepEqual(found.chats.map(t=>t.projectId),['p18']);
  assert.equal(found.projects.find(p=>p.id==='p18').cwd,root);
  const options=c.options(c.open(),'继续 '+root+' 里的交接任务');
  const index=JSON.parse(options.runtimeContext.split('Named existing projects (data): ')[1].split('\n')[0]);
  assert.equal(index[0].cwd,root);
  assert.equal(index[0].recentChats[0].id,'p18');
});

test('ordinary chat sends browser permission requests to Super Agent before any user prompt',async t=>{
  const {Session}=await import('../src/session.js');
  const directory=mkdtempSync(join(tmpdir(),'super-permission-'));
  const store=new Store(directory);
  const profile={id:'local',name:'local',provider:'compatible',auth:'none',baseUrl:'http://localhost:1234',models:['fixture']};
  store.state.modelSettings={profiles:[profile],defaultSelection:{profileId:'local',model:'fixture'}};
  store.state.threads.worker={id:'worker',title:'test',cwd:directory,mode:'workspace',turns:[]};
  store.save();
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  const actions=['snapshot','click'],executed=[],waiting=[];
  t.mock.method(Session.prototype,'sampleTurn',async()=>{
    const action=actions.shift();
    return action ? {kind:'assistant',text:'',calls:[{id:action,name:'browser',arguments:JSON.stringify({action,tab_id:'tab'})}]} :
      {kind:'assistant',text:'done',calls:[]};
  });
  const app=createService({directory,controlBrowser:async args=>{executed.push(args.action);return {tab_id:'tab'};},
    emit(method,p){if(method==='item/updated' && p.item.status==='waiting')waiting.push(p.item);}});
  t.after(()=>{app.stop();rmSync(directory,{recursive:true,force:true});});
  await app.request('turn/start',{id:'worker',text:'检查页面'});
  await until(()=>waiting.length);
  assert.deepEqual(executed,['snapshot']);
  assert.equal(waiting.length,1);
  assert.equal(waiting[0].request.tool,'click');
  assert.equal(waiting[0].permissionReview.approved,false);
  const parent=await app.request('thread/read',{id:'super-agent'});
  assert.deepEqual(parent.turns.map(v=>v.assignmentReport.label),['Super Agent 已批准','Super Agent 转请确认']);
  assert.ok(parent.turns.every(v=>v.assignmentReport.threadId==='worker'));
  await app.request('request/reply',{id:'worker',requestId:waiting[0].request.id,value:false});
  await until(async()=>(await app.request('thread/read',{id:'worker'})).turns[0].status==='completed');
  assert.deepEqual(executed,['snapshot']);
});

test('continuing a timed-out assignment starts the same worker and links its new receipt to this command',async t=>{
  const {Session}=await import('../src/session.js');
  const {Coordinator}=await import('../src/coordinator.js');
  const directory=mkdtempSync(join(tmpdir(),'super-continue-'));
  const store=new Store(directory);
  const workerId='worker', sourceId='original', oldId='timeout', receiptId='first-receipt';
  const task='Inspect the local fixture read-only and report its current value.';
  const stages=[{name:'Inspect fixture',seconds:30,risk:'File unavailable'}];
  const criteria=[{kind:'answer',expect:'Report the observed value'}];
  const read={type:'tool',name:'read_chat',status:'completed',args:{threadId:workerId,turnId:oldId}};
  const original={id:sourceId,status:'completed',items:[{type:'user',text:'Check the current fixture.'},
    {type:'tool',name:'dispatch_task',args:{task,stages,acceptance:criteria,strategy:'solo'},
      text:JSON.stringify({heartbeatId:receiptId}),status:'completed'}],history:[]};
  const beat={id:receiptId,threadId:workerId,turnId:oldId,dispatchKey:'saved',dispatchTurnId:sourceId,
    state:'checked',trigger:'assignment',completionDelivery:'received',criteria,monitor:{stages},reason:task};
  const profile={id:'local',name:'local',provider:'compatible',auth:'none',baseUrl:'http://localhost:1234',models:['fixture']};
  store.state.modelSettings={profiles:[profile],defaultSelection:{profileId:'local',model:'fixture'}};
  const thread=store.state.threads['super-agent']={id:'super-agent',kind:'coordinator',title:'Super Agent',mode:'readOnly',
    heartbeats:[beat],memory:[],turns:[original,{id:'status-query',status:'failed',history:[],
      items:[{type:'user',text:'好了吗'},read]}]};
  store.state.threads[workerId]={id:workerId,cwd:directory,title:'worker',mode:'workspace',turns:[
    {id:oldId,status:'failed',error:'timeout',items:[{type:'user',text:task}],history:[]}]};
  store.save();
  const command={id:'candidate',items:[{type:'user',text:'继续'},read]};
  thread.turns.push(command);
  const coordinator=new Coordinator(store,{active:new Map()},{notify(){}});
  try {
    for (const query of ['好了吗','继续吗？','不要继续','继续，但只看日志']) {
      command.items[0].text=query;
      assert.equal(coordinator.continueReadAssignment(thread,command),undefined);
    }
    command.items[0].text='继续';
    coordinator.session.active.set(workerId,{});
    assert.equal(coordinator.continueReadAssignment(thread,command),undefined);
    coordinator.session.active.clear();
    thread.heartbeats.unshift({...beat,id:'sibling',threadId:'another-worker'});
    assert.equal(coordinator.continueReadAssignment(thread,command),undefined);
    thread.heartbeats.shift();
    thread.turns[1].items[0].text='以后只看日志';
    assert.equal(coordinator.continueReadAssignment(thread,command),undefined);
  } finally {coordinator.stop();}
  let workerAttempts=0, leadRequests=0;
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  t.mock.method(Session.prototype,'sampleTurn',async (_config,{thread,instructions})=>{
    if(thread.id===workerId){
      workerAttempts++;
      assert.ok(instructions.includes('Resume the unfinished assignment from turn '+oldId));
      throw Error('fixture unavailable on this attempt');
    }
    leadRequests++;
    throw Error('simulated offline coordinator');
  });
  const app=createService({directory,emit(){}});
  t.after(()=>{app.stop();rmSync(directory,{recursive:true,force:true});});
  const id=randomUUID(), submit=()=>app.request('turn/start',{id:'super-agent',requestId:id,text:'继续'});
  const disk=()=>JSON.parse(readFileSync(store.file)).threads;
  const status=await app.request('turn/start',{id:'super-agent',requestId:randomUUID(),text:'部署好了没啊'});
  const statusTurn=await until(()=>disk()['super-agent'].turns.find(v=>v.id===status.turnId && v.status==='completed'));
  assert.match(statusTurn.items.at(-1).text,/上一次执行超时，结果尚未确认/);
  assert.equal(workerAttempts,0);
  assert.equal(leadRequests,0);
  await submit();
  const current=await until(()=>disk()['super-agent'].turns.find(v=>v.id===id && v.status==='completed'));
  const receipt=JSON.parse(current.items.find(i=>i.name==='dispatch_task').text);
  const worker=await until(()=>disk()[workerId].turns.find(v=>v.id===receipt.turnId && v.status==='failed'));
  assert.equal(receipt.threadId,workerId);
  assert.notEqual(receipt.turnId,oldId);
  assert.ok(current.items.at(-1).text.includes('#work/'+workerId+'/'+worker.id));
  assert.equal(worker.error,'fixture unavailable on this attempt');
  assert.equal(worker.items[0].text,task);
  assert.equal(worker.assignmentSource,id);
  assert.deepEqual(worker.acceptance.criteria,criteria);
  assert.deepEqual(worker.projectStages,stages);
  await submit();
  assert.equal(workerAttempts,1);
  assert.equal(leadRequests,0);
  assert.equal(disk()['super-agent'].heartbeats.filter(b=>b.dispatchTurnId===id).length,1);
  await until(()=>disk()['super-agent'].turns.some(v=>v.assignmentReport?.turnId===worker.id &&
    v.items.some(i=>i.text?.includes(worker.error))));
});
