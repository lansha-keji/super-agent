import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Session} from '../src/session.js';
import {Store} from '../src/store.js';
import {commandReceipts} from '../src/delivery-review.js';

const config={provider:'compatible',baseUrl:'http://localhost/v1',model:'fixture',auth:'none'};
const stages=[{name:'发布',seconds:25,risk:'发布入口产生副作用'}];

for (const scenario of [
  {name:'网页',file:'publish.cjs',executable:'node',body:"require('fs').appendFileSync('attempts','web\\n')"},
  {name:'接口',file:'deploy.sh',executable:'sh',body:"echo api >> attempts"},
  {name:'迁移',file:'migrate.cjs',executable:'node',once:true,body:"require('fs').appendFileSync('attempts','migration\\n')"},
  {name:'执行后报错',file:'release.cjs',executable:'node',body:"require('fs').appendFileSync('attempts','partial\\n');process.exitCode=7",failed:true},
]) test('durable deployment receipts: '+scenario.name,async t=>{
  const root=mkdtempSync(join(tmpdir(),'sa-deploy-once-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  writeFileSync(join(root,scenario.file),scenario.body);
  async function submit(source,repeat) {
    // A fresh store and worker turn exercise recovery across an app restart.
    const store=new Store(join(root,'state'));
    const worker=store.state.threads.w ??= {id:'w',cwd:root,title:scenario.name,turns:[]};
    const finished=Promise.withResolvers();
    const session=new Session(store,(method,p)=>{if(method==='turn/completed')finished.resolve(p);});
    let step=0;
    session.sampleTurn=async()=>{
      if (step++) return {kind:'assistant',text:'已核查执行记录',calls:[]};
      return {kind:'assistant',text:'',calls:(repeat ? [0,1,2] : [0]).map(index=>({
        id:'call-'+index,name:'run_command',arguments:JSON.stringify({executable:scenario.executable,
          args:[index===1 && !scenario.once?'./'+scenario.file:scenario.file],...(scenario.once && !index && {once:true})})
      }))};
    };
    session.start(worker,'仅运行一次发布入口',null,config,{dispatchMode:'full',projectStages:stages,
      originalRequest:'仅运行一次发布入口',assignmentSource:source});
    assert.equal((await finished.promise).status,'completed');
    return worker.turns.at(-1);
  }
  const first=await submit('request-1',true);
  assert.equal(commandReceipts(first).total,1);
  assert.equal(commandReceipts(first).reused.length,2);
  assert.ok(first.items.filter(i=>i.name==='run_command').every(i=>i.status===(scenario.failed?'failed':'completed')));
  const repair=await submit('request-1',false);
  assert.equal(commandReceipts(repair).total,0);
  assert.equal(commandReceipts(repair).reused.length,1);
  assert.equal(readFileSync(join(root,'attempts'),'utf8').trim().split('\n').length,1);
  await submit('request-2',false);
  assert.equal(readFileSync(join(root,'attempts'),'utf8').trim().split('\n').length,2);
});

test('an overlapping worker and a restarted worker both respect an unconfirmed publish attempt',async t=>{
  const root=mkdtempSync(join(tmpdir(),'sa-publish-overlap-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const stateDir=join(root,'state'), store=new Store(stateDir);
  const args={executable:'node',args:['publish.cjs']},request='只运行一次';
  writeFileSync(join(root,'publish.cjs'),"require('fs').appendFileSync('attempts','1');setTimeout(()=>{},50)");
  const turn={id:'work',assignmentSource:'same',status:'running',items:[]};
  const worker=store.state.threads.w={id:'w',cwd:root,turns:[turn]};
  const session=new Session(store,()=>{});
  const ctx={cwd:root,mode:'full',interactive:true,signal:new AbortController().signal};
  const original={id:'first',name:'run_command',status:'running',args};
  turn.items.push(original);
  const first=session.assignmentCommand(worker,turn,original,args,ctx,request);
  await assert.rejects(session.assignmentCommand(worker,turn,{},args,ctx,request),/结果尚未确认/);
  await first;
  // Simulate loss of the process after its side effect, before saving completion.
  const restored=new Store(stateDir), destination=restored.thread('w');
  const next={id:'repair',assignmentSource:'same',items:[]};
  destination.turns.push(next);
  const repair=new Session(restored,()=>{});
  await assert.rejects(repair.assignmentCommand(destination,next,{},args,ctx,request),/结果尚未确认/);
  assert.equal(readFileSync(join(root,'attempts'),'utf8'),'1');
});
