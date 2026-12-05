// Submit all three products while the first foreground turn is still active.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {burstSandbox} from './burst-sandbox.js';
import {ownerDecision} from './museum-scenario.js';
import {scenarios,verifyBurst} from './burst-verify.mjs';

const {directory,roots,config,app,addProject}=burstSandbox('super-agent-burst-');
const record={directory,model:config.model,startedAt:Date.now(),tickets:[],fault:null,answer:null};
const save=()=>writeFileSync(join(directory,'results.json'),JSON.stringify(record,null,2));
const limit=Number(process.env.SUPER_AGENT_BENCH_SECONDS ?? 1800)*1000;
assert.ok(Number.isFinite(limit) && limit>0);
const {request}=app, originalFetch=globalThis.fetch;
console.log(JSON.stringify({directory,model:config.model}));
try{
  for(const scenario of scenarios){
    for(const name of scenario.projects)await addProject(name);
    for(const [path,body] of Object.entries(scenario.seed))writeFileSync(join(roots,path),body);
  }
  const bank=join(roots,'bank-east');
  globalThis.fetch=async(url,options)=>{
    if(!record.fault && options?.method==='POST' && options.body?.includes(bank) && existsSync(join(bank,'entries.json'))){
      const body=JSON.parse(options.body);
      const system=body.instructions ?? body.system ?? body.messages?.[0]?.content;
      if(typeof system==='string' && system.includes('Project root: '+bank+'\n')){
        record.fault={project:'bank-east',at:Date.now()};save();
        const partial=config.provider==='openai'?{type:'response.output_text.delta',delta:'part'}:
          config.provider==='anthropic'?{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'part'}}:{choices:[{delta:{content:'part'}}]};
        return new Response('data: '+JSON.stringify(partial)+'\n\n',{headers:{'content-type':'text/event-stream'}});
      }
    }
    return originalFetch(url,options);
  };
  const id=await request('coordinator/open');
  for(const scenario of scenarios){
    const requestId=randomUUID(), submittedAt=Date.now();
    const params={id,text:scenario.prompt,requestId};
    const receipt=await request('turn/start',params);
    assert.equal(receipt.turnId,requestId);
    assert.equal(receipt.status,record.tickets.length?'queued':'running');
    assert.deepEqual(await request('turn/start',params),receipt);
    record.tickets.push({scenario:scenario.id,...receipt,submittedAt,acceptedAt:Date.now()});save();
  }
  for(;;){
    const parent=await request('thread/read',{id});
    const beats=parent.heartbeats.filter(b=>b.assignment||b.monitor);
    for(const b of beats.filter(b=>b.monitor)){
      const worker=await request('thread/read',{id:b.threadId});
      const turn=worker.turns.find(t=>t.id===b.turnId);
      const q=turn?.items.find(i=>i.status==='waiting' && i.request?.type==='question');
      if(!q || record.answer || b.dispatchTurnId!==record.tickets[0].turnId ||
          worker.cwd!==join(roots,'museum-release') || !/撤回|撤下|撤展|下线|withdraw|cascade|restrict/i.test(q.request.question)) continue;
      await request('request/reply',{id:b.threadId,requestId:q.request.id,value:ownerDecision});
      record.answer={threadId:b.threadId,turnId:b.turnId,requestId:q.request.id,at:Date.now()};save();
    }
    let terminal=0;
    for(const ticket of record.tickets){
      const source=parent.turns.find(t=>t.id===ticket.turnId);
      if(!source)continue;
      ticket.startedAt=source.startedAt;ticket.handoffAt=source.finishedAt;ticket.goal=source.goalReview?.phase;
      if(['failed','interrupted'].includes(source.status) || ['passed','blocked'].includes(ticket.goal)){
        terminal++;
        if(!ticket.checkedAt){
          ticket.foreground=source.status;
          ticket.checkedAt=Date.now();
          save();
        }
      }
    }
    if(terminal===scenarios.length && beats.every(b=>b.completionDelivery==='received'))break;
    if(Date.now()-record.startedAt>limit)throw Error('time limit');
    await delay(300);
  }
  save();
  record.verification=verifyBurst(directory);
  assert.ok(record.verification.passed,'project verification failed');
}catch(error){
  record.error=String(error.message).replaceAll(config.key||'[no key]','[redacted]');process.exitCode=1;
}finally{
  globalThis.fetch=originalFetch;record.finishedAt=Date.now();save();app.stop();
}
console.log(JSON.stringify({directory,error:record.error,goals:record.tickets.map(t=>t.goal)}));
