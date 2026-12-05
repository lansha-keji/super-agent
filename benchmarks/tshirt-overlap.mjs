// Submit a second, unrelated product in the original chat and cancel a live watch through the desktop RPC.
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../src/store.js';
import {createService} from '../src/service.js';
import {ModelSettings} from '../src/model-settings.js';
import {localSecrets} from '../src/local-secrets.js';
import {tshirtScenario} from './tshirt-scenario.js';
import {bookingScenario} from './booking-scenario.js';
import {verify,verifyHandoffs} from './verify.mjs';

const directory=realpathSync(mkdtempSync(join(tmpdir(),'super-agent-overlap-')));
const roots=join(directory,'projects'), stateDirectory=join(directory,'state');
const scenarios=[tshirtScenario,bookingScenario];
const data=join(homedir(),'Library/Application Support/Super Agent');
const {modelSettings}=JSON.parse(readFileSync(join(data,'state.json'),'utf8'));
const config=new ModelSettings({state:{modelSettings}},localSecrets(data)).config();
const profile=modelSettings.profiles.find(p=>p.id===config.profileId);
const store=new Store(stateDirectory);
store.state.modelSettings={profiles:[profile],defaultSelection:modelSettings.defaultSelection};
store.save();
const limit=Number(process.env.SUPER_AGENT_BENCH_SECONDS ?? 1500)*1000;
assert.ok(Number.isFinite(limit) && limit>0,'invalid time limit');
const record={directory,model:config.model,startedAt:Date.now(),tickets:[]};
const save=()=>writeFileSync(join(directory,'results.json'),JSON.stringify(record,null,2));
let selectedPath;
const service=createService({directory:stateDirectory,chooseFolder:()=>selectedPath,emit(){},
  readSecret:id=>id===profile.secretId?config.key:'',writeSecret(){throw Error('read-only');}});
const {request}=service;
console.log(JSON.stringify({directory,model:config.model}));
try {
  for(const scenario of scenarios){
    for(const name of scenario.projects){
      selectedPath=join(roots,name);mkdirSync(selectedPath,{recursive:true});
      const project=await request('project/add');
      await request('thread/start',{projectId:project.id});
    }
    for(const [path,body] of Object.entries(scenario.seed)) writeFileSync(join(roots,path),body);
  }
  const id=await request('coordinator/open');
  for(;;){
    const parent=await request('thread/read',{id});
    const beats=parent.heartbeats.filter(b=>b.assignment||b.monitor);
    const active=[];
    for(const b of beats.filter(b=>b.monitor)){
      const chat=await request('thread/read',{id:b.threadId});
      if(chat.turns.find(t=>t.id===b.turnId)?.status==='running') active.push(b);
    }
    if(!record.cancelledWatch && active.length){
      const beat=active[0];
      await request('coordinator/cancel',{id:beat.id});
      record.cancelledWatch={id:beat.id,turnId:beat.turnId,source:beat.dispatchTurnId,at:Date.now()};save();
    }
    const last=record.tickets.at(-1);
    const previous=last && parent.turns.find(t=>t.id===last.turnId);
    if(previous && !['running','completed'].includes(previous.status)) throw Error('foreground '+previous.status);
    if(record.tickets.length<scenarios.length && (!previous || previous.status==='completed')){
      const scenario=scenarios[record.tickets.length];
      const submittedAt=Date.now();
      const {turnId}=await request('turn/start',{id,text:scenario.prompt});
      record.tickets.push({scenario:scenario.id,turnId,submittedAt,activeAtSubmission:active.map(b=>b.turnId)});save();
    } else {
      for(const ticket of record.tickets){
        const source=parent.turns.find(t=>t.id===ticket.turnId);
        if(!source || ticket.finishedAt || !['passed','blocked'].includes(source.goalReview?.phase)) continue;
        ticket.handoffAt=source.finishedAt;
        ticket.goalReview=source.goalReview.phase;
        ticket.finishedAt=Date.now();
        ticket.assignments=beats.filter(b=>b.dispatchTurnId===ticket.turnId).length;
        save();
      }
      if(record.tickets.length===scenarios.length && record.tickets.every(t=>t.finishedAt) &&
          beats.every(b=>b.completionDelivery==='received')) break;
    }
    if(Date.now()-record.startedAt>=limit) throw Error('timeout');
    await delay(200);
  }
  const parent=await request('thread/read',{id});
  const tickets=new Set(record.tickets.map(t=>t.turnId));
  const beats=parent.heartbeats.filter(b=>b.assignment||b.monitor);
  assert.ok(beats.every(b=>tickets.has(b.dispatchTurnId)),'unattributed assignment');
  assert.ok(record.tickets[1].activeAtSubmission.length,'second task did not overlap the first');
  const watch=beats.find(b=>b.id===record.cancelledWatch?.id);
  assert.ok(watch?.state==='cancelled' && watch.completionDelivery==='received','missing unsupervised completion');
  for(const [index,scenario] of scenarios.entries()){
    const ticket=record.tickets[index];
    ticket.artifactError=verify(scenario,roots);
    ticket.handoffError=verifyHandoffs(scenario,store.file,ticket.turnId);
  }
  assert.ok(record.tickets.every(t=>t.goalReview==='passed' && !t.artifactError && !t.handoffError),'one or more verifications failed');
} catch(error){
  record.error=String(error.message).replaceAll(config.key || '[no key]','[redacted]');
  process.exitCode=1;
} finally {
  record.finishedAt=Date.now();save();service.stop();
}
console.log(JSON.stringify(record));
