// Run a second release in the existing developer chat after the service restarts.
import assert from 'node:assert/strict';
import {cpSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from '../src/service.js';
import {localSecrets} from '../src/local-secrets.js';
import {verify,verifyHandoffs} from './verify.mjs';


export async function continueRelease(baseline,scenario,prompt) {
  const [original,projects]=process.argv.slice(2);
  if(original==='--verify'){
    if(!projects) throw Error('Pass the extracted projects directory after --verify');
    const error=verify(scenario,realpathSync(projects));
    if(error) throw Error(error);
    console.log(scenario.id+' passed both releases');
    return;
  }
  if (!original) throw Error('Pass the first release result directory');
  const prior=realpathSync(original);
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'super-agent-'+scenario.id+'-release-')));
  cpSync(join(prior,'projects'),join(directory,'projects'),{recursive:true});
  const stateDir=join(directory,'state');
  cpSync(join(prior,'state'),stateDir,{recursive:true});
  const file=join(stateDir,'state.json');
  const data=JSON.parse(readFileSync(file,'utf8'),(_,v)=>typeof v==='string'?v.replaceAll(prior+'/',directory+'/'):v);
  const parent=data.threads['super-agent'];
  const originalGoals=parent.turns.filter(t=>t.goalReview);
  assert.equal(originalGoals.length,1);
  assert.equal(originalGoals[0].goalReview.phase,'passed');
  assert.equal(verify(baseline,join(directory,'projects')),'');
  assert.equal(verifyHandoffs(baseline,file,originalGoals[0].id),'');
  const originalWorker=parent.heartbeats.find(b=>b.dispatchTurnId===originalGoals[0].id && b.monitor).threadId;
  writeFileSync(file,JSON.stringify(data));
  const appData=join(homedir(),'Library/Application Support/Super Agent');
  const service=createService({directory:stateDir,emit(){},readSecret:localSecrets(appData).readSecret});
  const started=Date.now();
  console.log(JSON.stringify({directory}));
  try {
    const {turnId}=await service.request('turn/start',{id:parent.id,text:prompt});
    let phase, jobs, foregroundStatus;
    do {
      const current=await service.request('thread/read',{id:parent.id});
      const source=current.turns.find(t=>t.id===turnId);
      phase=source.goalReview?.phase;
      foregroundStatus=source.status;
      jobs=current.heartbeats.filter(b=>b.dispatchTurnId===turnId && (b.monitor||b.assignment));
      if(['failed','interrupted'].includes(foregroundStatus) || ['passed','blocked'].includes(phase))break;
      await delay(250);
    }while(Date.now()-started<2100000);
    const artifactError=verify(scenario,join(directory,'projects'));
    const handoffError=verifyHandoffs(scenario,file,turnId);
    const sameDeveloper=jobs.length>0 && jobs.every(b=>b.threadId===originalWorker);
    const result={phase,foregroundStatus,seconds:(Date.now()-started)/1000,sameDeveloper,assignments:jobs.length,artifactError,handoffError};
    writeFileSync(join(directory,'release.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result));
    if(phase!=='passed'||!sameDeveloper||artifactError||handoffError) process.exitCode=1;
  }finally{service.stop();}
}
