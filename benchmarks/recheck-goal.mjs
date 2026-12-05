// Replay only the final goal review from a completed local benchmark in an isolated copy.
import assert from 'node:assert/strict';
import {cpSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from '../src/service.js';
import {localSecrets} from '../src/local-secrets.js';
import {scenarios} from './scenarios.js';
import {scenarios as burstScenarios} from './burst-verify.mjs';
import {verify,verifyHandoffs} from './verify.mjs';

const [id,original,sourceId,planMode]=process.argv.slice(2);
if(planMode && planMode!=='--replan')throw Error('Unknown checklist option');
const scenario=(sourceId ? [...burstScenarios,...scenarios] : scenarios).find(s=>s.id===id);
if(!scenario || !original) throw Error('Usage: node benchmarks/recheck-goal.mjs SCENARIO RESULTS_DIRECTORY [SOURCE_TURN_ID [--replan]]');
const prior=realpathSync(original);
const directory=realpathSync(mkdtempSync(join(tmpdir(),'super-agent-goal-recheck-')));
cpSync(join(prior,'projects'),join(directory,'projects'),{recursive:true});
cpSync(join(prior,'state'),join(directory,'state'),{recursive:true});
const file=join(directory,'state/state.json');
// Preserve every historical receipt and timestamp while making all absolute project paths refer to the copy.
const data=JSON.parse(readFileSync(file,'utf8'),(_key,value)=>typeof value==='string'?value.replaceAll(prior+'/',directory+'/'):value);
const parent=data.threads['super-agent'];
if (sourceId) {
  // Replay just this finished business in the copy. Unrelated open projects may still have waiting questions.
  const selected=parent.turns.find(t=>t.id===sourceId && t.goalReview);
  assert.ok(selected,'unknown source turn');
  const requests=parent.turns.slice(0,parent.turns.indexOf(selected)).filter(t=>t.goalReview).map(t=>({
    id:t.id,items:[t.items[0]],status:t.status,startedAt:t.startedAt,finishedAt:t.finishedAt
  }));
  parent.turns=[...requests,selected,...parent.turns.filter(t=>t.assignmentReport?.dispatchTurnId===sourceId)];
  parent.heartbeats=parent.heartbeats.filter(b=>b.dispatchTurnId===sourceId);
  parent.backgroundReviews=[];
  parent.pendingCommands=[];
  const workers=new Set(parent.heartbeats.map(b=>b.threadId));
  for(const key of Object.keys(data.threads))if(key!==parent.id && !workers.has(key))delete data.threads[key];
}
const sources=parent.turns.filter(t=>t.goalReview);
assert.equal(sources.length,1,'expected an isolated single-goal benchmark');
const [source]=sources;
assert.ok(['blocked','passed'].includes(source.goalReview.phase),'original review still pending');
assert.ok(parent.heartbeats.every(b=>!(b.monitor||b.assignment) || b.completionDelivery==='received'),'original dispatch still pending');
const originalPhase=source.goalReview.phase;
const criteria=source.goalReview.criteria;
assert.ok(criteria?.length,'no previous checklist');
source.goalReview={phase:'waiting',criteria:planMode ? undefined : criteria,rounds:[],protectedProjects:source.goalReview.protectedProjects};
parent.turns=parent.turns.filter(t=>!t.id.startsWith('goal-'+source.id+'-'));
writeFileSync(file,JSON.stringify(data));
const appData=join(homedir(),'Library/Application Support/Super Agent');
const service=createService({directory:join(directory,'state'),emit(){},readSecret:localSecrets(appData).readSecret});
const startedAt=Date.now();
console.log(JSON.stringify({directory,originalPhase,priorCriteria:criteria.length,replan:!!planMode}));
try{
  let goal;
  do{
    const thread=await service.request('thread/read',{id:parent.id});
    goal=thread.turns.find(t=>t.id===source.id).goalReview;
    if(['passed','blocked'].includes(goal.phase)) break;
    await delay(250);
  }while(Date.now()-startedAt<750000);
  const output={scenario:id,originalPhase,phase:goal.phase,rounds:goal.rounds.map(r=>({status:r.status,summary:r.summary,gaps:r.gaps})),
    seconds:(Date.now()-startedAt)/1000,artifactError:verify(scenario,join(directory,'projects')),
    handoffError:scenario.requiredHandoffs ? verifyHandoffs(scenario,file,source.id) : undefined};
  writeFileSync(join(directory,'recheck.json'),JSON.stringify(output,null,2));
  console.log(JSON.stringify(output));
  if(goal.phase!=='passed' || output.artifactError || output.handoffError) process.exitCode=1;
}finally{service.stop();}
