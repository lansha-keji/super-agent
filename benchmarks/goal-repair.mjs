// Seed a falsely accepted local assignment, then restart the real application service.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,realpathSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../src/store.js';
import {createService} from '../src/service.js';
import {ModelSettings} from '../src/model-settings.js';
import {localSecrets} from '../src/local-secrets.js';

const dir=realpathSync(mkdtempSync(join(tmpdir(),'sa-goal-repair-')));
const data=join(homedir(),'Library/Application Support/Super Agent');
const {modelSettings}=JSON.parse(readFileSync(join(data,'state.json')));
const config=new ModelSettings({state:{modelSettings}},localSecrets(data)).config();
const root=join(dir,'billing');mkdirSync(root);
writeFileSync(join(root,'invoice.json'),'{"gross":100,"refund":25}');
writeFileSync(join(root,'result.json'),'{"gross":100}');
const store=new Store(join(dir,'state'));store.state.modelSettings=modelSettings;
const request='在 billing 项目从 invoice.json 读取 gross 和 refund，在 result.json 输出 {gross,net}，其中 net=gross-refund，最后告诉我净额。';
const source={id:'request-original',status:'completed',items:[{type:'user',text:request}],history:[],goalReview:{phase:'waiting',rounds:[]}};
store.state.projects=[{id:'billing',name:'billing',cwd:root}];
store.state.threads.billing={id:'billing',title:'billing',cwd:root,projectId:'billing',turns:[{
  id:'local-work',status:'completed',items:[{type:'user',text:'写入 gross'},{type:'assistant',text:'已写入 gross=100，完成。'}],
  acceptance:{rounds:[{status:'pass',summary:'gross 已有。'}]},history:[],finishedAt:Date.now()}]};
store.state.threads['super-agent']={id:'super-agent',kind:'coordinator',title:'Super Agent',mode:'readOnly',memory:[],turns:[source],
  heartbeats:[{id:'old-receipt',dispatchKey:'seed',dispatchTurnId:source.id,threadId:'billing',turnId:'local-work',trigger:'assignment',state:'checked',completionDelivery:'received',reason:'写入 gross'}]};
store.save();
console.log(JSON.stringify({dir,model:config.model}));
const service=createService({directory:join(dir,'state'),emit(){},readSecret:id=>localSecrets(data).readSecret(id)});
try {
  const deadline=Date.now()+600000;
  for(;;){
    await delay(250);
    const parent=await service.request('thread/read',{id:'super-agent'});
    const goal=parent.turns[0].goalReview;
    if(goal.phase==='blocked' || Date.now()>deadline)throw Error(JSON.stringify({phase:goal.phase,rounds:goal.rounds.map(r=>r.summary),reports:parent.turns.slice(-2).map(t=>t.items.at(-1)?.text)}));
    if(goal.phase!=='passed')continue;
    assert.deepEqual(JSON.parse(readFileSync(join(root,'result.json'))),{gross:100,net:75});
    assert.deepEqual(goal.rounds.map(r=>r.status),['revise','pass']);
    assert.equal(parent.heartbeats.filter(b=>b.dispatchKey).length,2);
    assert.match(parent.turns.find(t=>t.assignmentReport?.label==='整体验收通过').items[0].text,/75/);
    console.log(JSON.stringify({phase:goal.phase,rounds:goal.rounds.map(r=>r.status),net:75,assignments:2}));break;
  }
} finally {service.stop();}
