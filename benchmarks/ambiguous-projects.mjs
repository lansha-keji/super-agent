// A user first names a shared basename, then identifies the correct owner in the same chat.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {burstSandbox} from './burst-sandbox.js';

const {directory,config,app,addProject}=burstSandbox('super-agent-names-');
const record={directory,model:config.model,startedAt:Date.now()};
console.log(JSON.stringify(record));
const save=()=>writeFileSync(join(directory,'results.json'),JSON.stringify(record,null,2));
const deadline=Date.now()+1000*Number(process.env.SUPER_AGENT_BENCH_SECONDS??900);
try {
  const projects=[];
  for(const team of ['north','south']){
    const rows=team==='north'?[{id:'a',count:2},{id:'a',count:2}]:[{id:'a',count:11},{id:'a',count:11},{id:'b',count:6},{id:'c',count:0}];
    projects.push(await addProject(team+'/release-board',{'handoff.json':JSON.stringify(rows)}));
  }
  const id=await app.request('coordinator/open');
  const base='请在 release-board 原有会话整理交接数据。读取 handoff.json，按 id 只保留首条，按 id 排序，将 {ids:去重后的 id 数组,total:保留项的 count 之和} 写入 summary.json，并核对输出。';
  const a=await app.request('turn/start',{id,text:base,requestId:randomUUID()});
  const b=await app.request('turn/start',{id,text:'补充刚才那项业务的归属，使用 '+projects[1].cwd+' 的已有会话。按上一条给的格式交付，north 项目保持原样。',requestId:randomUUID()});
  assert.equal(b.status,'queued');
  record.commands=[a.turnId,b.turnId];save();
  for(;;){
    const parent=await app.request('thread/read',{id});
    const first=parent.turns.find(t=>t.id===a.turnId),second=parent.turns.find(t=>t.id===b.turnId);
    if(second && (['passed','blocked'].includes(second.goalReview?.phase) || ['failed','interrupted'].includes(second.status))){
      record.goals=[first.goalReview?.phase,second.goalReview?.phase];
      const assignments=parent.heartbeats.filter(b=>b.monitor||b.assignment);
      const response=first.items.filter(i=>i.type==='assistant').map(i=>i.text).join('\n');
      record.clarified=projects.every(p=>response.includes(p.cwd) || response.includes(p.cwd.split('/').slice(-2).join('/')));
      record.dispatched=assignments.map(r=>({source:r.dispatchTurnId,thread:r.threadId}));
      record.northFiles=readdirSync(projects[0].cwd);
      record.south=JSON.parse(readFileSync(join(projects[1].cwd,'summary.json')));
      assert.ok(record.clarified && assignments.length && assignments.every(r=>r.dispatchTurnId===b.turnId && r.threadId===projects[1].id));
      assert.deepEqual(record.northFiles,['handoff.json']);assert.deepEqual(record.south,{ids:['a','b','c'],total:17});
      assert.deepEqual(record.goals,['passed','passed']);break;
    }
    if(Date.now()>deadline)throw Error('time limit');
    await delay(350);
  }
}catch(error){record.error=String(error.message).replaceAll(config.key||'[no key]','[redacted]');process.exitCode=1;}
finally{record.finishedAt=Date.now();save();app.stop();}
console.log(JSON.stringify(record));
