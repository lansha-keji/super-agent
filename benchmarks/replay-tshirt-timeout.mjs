// Replay one recorded post-write timeout at the desktop scheduler boundary. All
// acceptance decisions and any subsequent repair steps use the configured provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from '../src/service.js';
import {localSecrets} from '../src/local-secrets.js';
import {Session} from '../src/session.js';
import {tshirtScenario} from './tshirt-scenario.js';
import {verify,verifyHandoffs} from './verify.mjs';

const before=fs.realpathSync(process.argv[2]);
const directory=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'tee-replay-service-')));
for(const name of ['state','projects']) fs.cpSync(join(before,name),join(directory,name),{recursive:true});
const file=join(directory,'state/state.json');
const state=JSON.parse(fs.readFileSync(file,'utf8'),(_,value)=>typeof value==='string'?value.replaceAll(before+'/',directory+'/'):value);
const parent=state.threads['super-agent'];
const job=parent.heartbeats.find(b=>state.threads[b.threadId]?.cwd===join(directory,'projects/tee-desk') && b.monitor);
const worker=state.threads[job.threadId], failed=worker.turns.find(t=>t.id===job.turnId);
assert.match(failed.error,/连续两次超时/);
const source=parent.turns.find(t=>t.id===job.dispatchTurnId);
const proposals=failed.history.filter(m=>m.kind==='assistant' && m.calls?.length);
assert.equal(proposals.at(-1).calls.at(-1).name,'write_file');
assert.ok(proposals.flatMap(m=>m.calls).every(c=>['list_files','read_file','read_upstream_receipt','write_file'].includes(c.name)));
assert.equal(proposals.flatMap(m=>m.calls).filter(c=>c.name==='write_file').length,1);
assert.equal(parent.backgroundReviews?.some(r=>r.turns[0]?.status==='running'),false);
worker.turns=worker.turns.filter(t=>t.id!==failed.id);
fs.writeFileSync(join(worker.cwd,'index.mjs'),tshirtScenario.seed['tee-desk/index.mjs']);
const oldStages=job.monitor.stages;
for(const key of ['monitor','reviewId','decisionId','decisionAt','decisionError','decisionReason','checkedAt','observed','error'])delete job[key];
Object.assign(job,{state:'pending',completionDelivery:'pending',trigger:'dependencies',assignment:{
  task:failed.items[0].text,originalRequest:source.items[0].text,stages:oldStages,strategy:'solo',
  inputPaths:['SPEC.md'],relatedProjects:[],reviewExisting:false,
}});
parent.turns=parent.turns.filter(t=>!(t.assignmentReport?.turnId===job.turnId || t.id.startsWith('goal-'+source.id+'-')));
source.goalReview={phase:'waiting',rounds:[],protectedProjects:source.goalReview.protectedProjects};
fs.writeFileSync(file,JSON.stringify(state));
const originalSample=Session.prototype.sampleTurn;
let step=0;
Session.prototype.sampleTurn=async function(config,options){
  if(options.thread.id===worker.id && options.thread.turns.at(-1)?.id===job.turnId){
    if(step<proposals.length) return structuredClone(proposals[step++]);
    if(step++===proposals.length) throw Object.assign(Error('replayed recorded timeout'),{code:'MODEL_STEP_TIMEOUT'});
  }
  return originalSample.call(this,config,options);
};
const appData=join(homedir(),'Library/Application Support/Super Agent');
const app=createService({directory:join(directory,'state'),emit(){},readSecret:localSecrets(appData).readSecret});
const started=Date.now();console.log(JSON.stringify({directory,replayedToolGroups:proposals.length}));
try{
  let snapshot,goal;
  do{
    snapshot=await app.request('thread/read',{id:parent.id});
    goal=snapshot.turns.find(t=>t.id===source.id).goalReview;
    if(['passed','blocked'].includes(goal.phase))break;
    await delay(250);
  }while(Date.now()-started<900000);
  const target=(await app.request('thread/read',{id:worker.id})).turns.find(t=>t.id===job.turnId);
  const result={seconds:(Date.now()-started)/1000,goal:goal.phase,goalRounds:goal.rounds.map(r=>r.status),
    worker:target?.status,workerReviews:target?.acceptance?.rounds.map(r=>r.status),error:target?.error,
    timeoutReviews:target?.items.filter(i=>i.name==='review_interrupted_work').length,writes:target?.items.filter(i=>i.name==='write_file').length,
    artifactError:verify(tshirtScenario,join(directory,'projects')),handoffError:verifyHandoffs(tshirtScenario,file,source.id)};
  console.log(JSON.stringify(result));fs.writeFileSync(join(directory,'result.json'),JSON.stringify(result,null,2));
  if(result.goal!=='passed'||result.timeoutReviews!==1||result.artifactError||result.handoffError)process.exitCode=1;
}finally{app.stop();Session.prototype.sampleTurn=originalSample;}
