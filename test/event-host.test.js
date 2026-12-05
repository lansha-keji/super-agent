import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { githubEvent } from '../src/incoming-events.js';
import { reviewWork } from '../src/work-history.js';
import { eventHost } from '../src/event-host.js';
import { Coordinator } from '../src/coordinator.js';

test('calendar-scoped work review includes archived originals, skips fork copies and pages past the latest chats',()=>{
  const turns=Array.from({length:22},(_,i)=>({id:'t'+i,status:'completed',startedAt:Date.UTC(2026,10,i+1),
    items:[{type:'user',text:'task '+i},{type:'assistant',text:'report '+i}]}));
  const original={id:'original',projectId:'p',archived:true,title:'tasks',turns};
  const state={projects:[{id:'p',name:'one'}],threads:{original,fork:{...original,id:'fork'},'super-agent':{turns:[],
    memory:[{key:'report',note:'blockers first',updatedAt:1}],heartbeats:[]}}};
  const full=reviewWork(state,{kind:'task'});
  assert.equal(full.total,22);assert.equal(full.nextOffset,12);
  const older=reviewWork(state,{kind:'task',offset:12});
  assert.equal(older.records.length,10);assert.equal(older.records.at(-1).link,'#work/original/t0');
  const days=reviewWork(state,{from:'2026-11-10T00:00:00Z',until:'2026-11-11T00:00:00Z'});
  assert.equal(days.total,1);assert.equal(days.records[0].request,'task 9');
  assert.equal(reviewWork(state,{kind:'memory',projectId:'p'}).records[0].category,'fact');
  assert.throws(()=>reviewWork(state,{from:'not a date'}));
});

test('signed GitHub issue comments retain delivery identity and invalid signatures are rejected',()=>{
  const body=Buffer.from(JSON.stringify({action:'created',sender:{type:'User'},issue:{number:12},repository:{full_name:'x/y'},comment:{body:'check this'}}));
  const secret='test';const headers={'x-github-delivery':'123','x-github-event':'issue_comment','x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(body).digest('hex')};
  assert.equal(githubEvent(headers,body,secret,'p').topic,'x/y#12');
  assert.throws(()=>githubEvent(headers,body,'wrong','p'));
});

test('cloud host accepts an event without the desktop, resumes the same partially edited workspace after process death, and persists its commit', {timeout:25000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),'sa-host-test-'));
  const token=randomUUID(), ingress=randomUUID();
  let worker,base,hold=true,routes=0,writes=0,resumes=0;
  const waiting=Promise.withResolvers();
  const model=createServer(async(req,res)=>{
    if(req.method==='GET'){res.setHeader('content-type','application/json');return res.end('{"data":[]}');}
    let body='';for await(const chunk of req)body+=chunk;
    const {messages,tools}=JSON.parse(body);let delta;
    if(!tools?.length){routes++;delta={content:'{"groups":[{"ids":[0],"action":"task","task":"replace the status text"}],"ignore":[]}'};}
    else if(messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('上次执行中断'))){resumes++;delta={content:'Recovered the already written file.'};}
    else if(messages.some(m=>m.role==='tool')){if(hold){waiting.resolve();return;}delta={content:'done'};}
    else {writes++;delta={tool_calls:[{index:0,id:'write',function:{name:'write_file',arguments:JSON.stringify({path:'status.txt',content:'after\n'})}}]};}
    res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(r=>model.listen(0,'127.0.0.1',r));
  const stop=async()=>{if(worker&&worker.exitCode===null&&worker.signalCode===null){const exit=once(worker,'exit');worker.kill('SIGKILL');await exit;}};
  t.after(async()=>{await stop();model.closeAllConnections();model.close();rmSync(directory,{recursive:true,force:true});});
  async function start(){
    worker=spawn(process.execPath,['src/worker.js'],{env:{...process.env,SUPER_AGENT_WORKER_PORT:'0',SUPER_AGENT_WORKER_PROVIDER:'compatible',SUPER_AGENT_WORKER_MODEL:'test',
      SUPER_AGENT_WORKER_TOKEN:token,SUPER_AGENT_INGRESS_PROJECT:'proj',SUPER_AGENT_INGRESS_TOKEN:ingress,SUPER_AGENT_WORKER_DATA:directory,
      SUPER_AGENT_WORKER_API_URL:'http://127.0.0.1:'+model.address().port+'/v1'},stdio:['ignore','pipe','pipe']});
    const [msg]=await once(worker.stdout,'data');base='http://127.0.0.1:'+String(msg).match(/listening on (\d+)/)[1];
  }
  const call=async(path,body,credential=token)=>{
    const r=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+credential,'content-type':'application/json'},body:body&&JSON.stringify(body)});
    assert.equal(r.status,200);return r.json();
  };
  await start();
  await call('/events/projects',{id:'proj',name:'test',files:[{path:'status.txt',text:'before\n'}]});
  const m={id:'one',source:'mail',text:'replace the status text',type:'task'};
  const {key}=await call('/hooks/message',m,ingress);
  assert.equal((await call('/hooks/message',m,ingress)).duplicate,true);
  await waiting.promise;
  await stop();hold=false;await start();
  let g;for(let i=0;i<100;i++){[g]=(await call('/events/report',{})).groups;if(!['running','queued'].includes(g?.state))break;await delay(60);}
  assert.equal(g?.state,'completed',g?.error);
  const result=await call('/events/batches/'+g.id);
  assert.equal((await call('/events/receipts/'+key)).commit,result.commit);
  assert.match(result.patch,/\+after/);assert.equal(result.events.length,1);
  assert.equal(execFileSync('git',['--git-dir',join(directory,'event-commits',g.id+'.git'),'show',result.commit+':status.txt'],{encoding:'utf8'}),'after\n');
  assert.deepEqual([routes,writes,resumes],[1,1,1]);
  await stop();await start();assert.equal((await call('/events/batches/'+g.id)).commit,result.commit);
});

test('scheduled reports wait until due, merge, and require evidence from a real file read', async t => {
  const directory = mkdtempSync(join(tmpdir(),'sa-investigation-'));
  const data = {};
  const host = eventHost({data, directory, save(){}, config:()=>({provider:'compatible',model:'test',baseUrl:'https://fixture.test/v1'})});
  t.after(async () => { await host.router.stop(); rmSync(directory,{recursive:true,force:true}); });
  host.register({id:'p',name:'test',files:[{path:'status.txt',text:'timeout=500\n'}]});
  let classifies = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (!options.body) return Response.json({data:[]});
    const {messages,tools} = JSON.parse(options.body);
    let delta;
    if (!tools?.length) {
      classifies++;
      delta = {content:JSON.stringify({groups:[
        {ids:[0,1],action:'investigate',task:'verify timeout'}, {ids:[2],action:'investigate',task:'verify missing evidence'}
      ],ignore:[]})};
    } else if (!messages.some(m => m.role==='tool')) {
      delta = {tool_calls:[{index:0,id:'read',function:{name:'read_file',arguments:JSON.stringify({path:'./status.txt'})}}]};
    } else {
      const unknown = messages.some(m => m.role==='user' && JSON.stringify(m.content).includes('missing evidence'));
      delta = {content:JSON.stringify({verdict:unknown?'confirmed':'dismissed',path:'status.txt',
        quote:unknown?'timeout=900':'1 | timeout=500',reason:'reviewed configuration'})};
    }
    return new Response('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  let now = Date.now();
  host.router.now = () => now;
  const dueAt = now + 100000;
  const keys = ['a','b','c'].map(id => host.router.ingest({projectId:'p',id,source:'test',text:id,dueAt}).key);
  host.router.pump();
  assert.equal(classifies,0);
  now = dueAt; host.router.pump();
  await host.router.classifying; host.router.pump();
  await Promise.all(host.router.active.values());
  assert.equal(classifies,1);
  assert.deepEqual(keys.map(k => host.router.receipt(k).state),['dismissed','dismissed','inconclusive']);
  const [quiet,missing] = data.batches;
  assert.equal(quiet.evidence.quote,'timeout=500');assert.equal(quiet.keys.length,2);
  assert.equal(missing.commit,undefined);assert.match(missing.result,/未能.*核对/);
  assert.equal(host.router.report().total,1);assert.equal(host.router.report({includeQuiet:true}).total,2);
  assert.equal(host.router.report({until:new Date(now-200000).toISOString()}).total,0);
});

test('coordinator follows its cloud receipt by identity after restart and reports the observed outcome once', async t => {
  const state = {projects:[],threads:{},cloud:{url:'https://worker.test'}};
  const reviews = [];
  const session = {active:new Map(),start:(_thread,prompt)=>reviews.push(prompt)};
  const store = {state,save(){}};
  let available = false;
  const handlers = {
    'events/send':()=>({key:'receipt',state:'pending'}),
    'events/receipt':({key})=>{
      if (!available) throw Error('暂时离线');
      return {key,state:'completed',batchId:'worker-batch',commit:'verified-commit',result:'检查通过'};
    },
  };
  const create = () => new Coordinator(store,session,{handlers,config:()=>({}),notify(){}});
  let coordinator = create();
  t.after(()=>coordinator.stop());
  const input = {remote:true,projectId:'p',eventId:'one',task:'检查状态'};
  await coordinator.submitEvent(input);await coordinator.submitEvent(input);
  assert.equal(coordinator.open().heartbeats.length,1);
  coordinator.stop();coordinator=create();
  await coordinator.checkRemote(coordinator.open().heartbeats[0]);
  assert.equal(coordinator.open().heartbeats[0].state,'pending');
  assert.match(coordinator.open().heartbeats[0].error,/离线/);
  available = true;
  await coordinator.checkRemote(coordinator.open().heartbeats[0]);
  coordinator.tick();coordinator.tick();
  assert.equal(reviews.length,1);assert.match(reviews[0],/verified-commit/);
  assert.equal(coordinator.open().heartbeats[0].observed,'completed');
});
