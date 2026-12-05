// Run three independent requests in the same application service and conversation.
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,realpathSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../src/store.js';
import {createService} from '../src/service.js';
import {ModelSettings} from '../src/model-settings.js';
import {localSecrets} from '../src/local-secrets.js';
import {portfolio,projectFixture,ticket} from './portfolio-scenarios.js';

const directory=realpathSync(mkdtempSync(join(tmpdir(),'super-agent-portfolio-')));
const roots=join(directory,'projects'), stateDir=join(directory,'state');
const data=join(homedir(),'Library/Application Support/Super Agent');
const {modelSettings}=JSON.parse(readFileSync(join(data,'state.json'),'utf8'));
const config=new ModelSettings({state:{modelSettings}},localSecrets(data)).config();
const profile=modelSettings.profiles.find(p=>p.id===config.profileId);
const store=new Store(stateDir);
store.state.modelSettings={profiles:[profile],defaultSelection:modelSettings.defaultSelection};
store.save();
let selectedPath;
const app=createService({directory:stateDir,chooseFolder:()=>selectedPath,emit(){},
  readSecret:id=>id===profile.secretId?config.key:'',writeSecret(){throw Error('read-only');}});
const records={sourceLinkedReports:true,model:config.model,startedAt:Date.now(),tickets:[],threads:{},fault:null};
console.log(JSON.stringify({directory,model:config.model}));
const save=()=>writeFileSync(join(directory,'run.json'),JSON.stringify(records,null,2));
const fetchModel=globalThis.fetch;
try {
  for(const job of portfolio){
    const projects=projectFixture(job);
    projects.set(job.core+'-archive',{'prior.json':'{"archived":true}\n'});
    for(const [name,files] of projects){
      selectedPath=join(roots,name);mkdirSync(selectedPath,{recursive:true});
      for(const [file,body] of Object.entries(files))writeFileSync(join(selectedPath,file),body);
      const project=await app.request('project/add');
      const thread=await app.request('thread/start',{projectId:project.id});
      records.threads[name]=thread.id;
    }
  }
  // Replace just the first uncommitted model decision after the rail file changed.
  // An unterminated frame goes through the production provider retry path.
  const rail=portfolio[0];
  const root=join(roots,rail.core);
  const initial=readFileSync(join(root,'index.mjs'),'utf8');
  globalThis.fetch=async(url,options)=>{
    if (!records.fault && options?.method==='POST' && typeof options.body==='string' && options.body.includes(root)){
      const body=JSON.parse(options.body);
      const instructions=body.instructions ?? body.system ?? body.messages?.[0]?.content;
      if(typeof instructions==='string' && instructions.includes('Project root: '+root+'\n') &&
          readFileSync(join(root,'index.mjs'),'utf8')!==initial){
        records.fault={at:Date.now(),project:rail.core,kind:'incomplete-model-stream-after-write'};save();
        const partial=config.provider==='openai'?{type:'response.output_text.delta',delta:'partial'}:
          config.provider==='anthropic'?{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'partial'}}:{choices:[{delta:{content:'partial'}}]};
        return new Response('data: '+JSON.stringify(partial)+'\n\n',{headers:{'content-type':'text/event-stream','retry-after':'0'}});
      }
    }
    return fetchModel(url,options);
  };
  const parentId=await app.request('coordinator/open');
  const limit=Number(process.env.SUPER_AGENT_BENCH_SECONDS ?? 1500)*1000;
  if(!Number.isFinite(limit)||limit<=0)throw Error('Invalid timeout');
  for(;;){
    const parent=await app.request('thread/read',{id:parentId});
    const last=records.tickets.at(-1);
    const current=last && parent.turns.find(t=>t.id===last.turnId);
    if(current && current.status!=='running' && !last.finishedAt){
      last.finishedAt=current.finishedAt;last.status=current.status;save();
      if(current.status!=='completed')throw Error('Foreground '+current.status);
    }
    if(records.tickets.length<portfolio.length && (!last || last.finishedAt)){
      const job=portfolio[records.tickets.length], active=[];
      for(const b of parent.heartbeats.filter(b=>b.monitor)){
        const worker=await app.request('thread/read',{id:b.threadId});
        if(worker.turns.find(t=>t.id===b.turnId)?.status==='running')active.push(b.turnId);
      }
      const submittedAt=Date.now();
      const {turnId}=await app.request('turn/start',{id:parentId,text:ticket(job)});
      records.tickets.push({key:job.key,turnId,submittedAt,activeAtSubmission:active});save();
    }else if(current?.status==='completed'){
      const pending=parent.heartbeats.some(b=>(b.monitor||b.assignment) && b.completionDelivery==='pending');
      if(!pending)break;
    }
    if(Date.now()-records.startedAt>=limit)throw Error('timeout');
    await delay(200);
  }
  records.finishedAt=Date.now();save();
}catch(error){
  records.finishedAt=Date.now();
  records.error=String(error.message).replaceAll(config.key || '[no key]','[redacted]');
  save();
  throw error;
}finally{
  globalThis.fetch=fetchModel;app.stop();
}
// Verify only after the run is finished, independently from the workers.
const {verifyPortfolio}=await import('./portfolio-verify.mjs');
console.log(JSON.stringify(verifyPortfolio(directory)));
