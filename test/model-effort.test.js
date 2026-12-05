import test from 'node:test';
import assert from 'node:assert/strict';
import {ModelSettings} from '../src/model-settings.js';
import {sample} from '../src/providers.js';
import {Session} from '../src/session.js';
import {modelCaption} from '../public/model-effort.js';

const profiles=[
  {id:'a',provider:'openai',name:'A',models:['gpt-6.2-astra','gpt-4o'],effort:'medium'},
  {id:'b',provider:'compatible',name:'B',models:['gpt-5.4'],effort:'low'}
].map(p=>({...p,auth:'none',baseUrl:'http://localhost/v1'}));
function settings() {
  const data={profiles,defaultSelection:{profileId:'a',model:'gpt-6.2-astra'}};
  return new ModelSettings({state:{modelSettings:data}},{});
}

test('conversation effort can follow the global model and reset independently',()=>{
  const models=settings();
  const override=models.threadSelection({effort:'max'});
  assert.deepEqual(override,{effort:'max'});
  assert.equal(models.config(override).effort,'max');
  assert.equal(models.config().effort,'medium');
  assert.equal(modelCaption(models.config().model),'6.2 Astra');
  models.data.defaultSelection={profileId:'b',model:'gpt-5.4'};
  assert.equal(models.config(override).effort,'low');
  assert.throws(()=>models.threadSelection({profileId:'b',model:'gpt-5.4',effort:'max'}));
  assert.throws(()=>models.threadSelection({profileId:'a',model:'gpt-4o',effort:'medium'}));
});

test('per-conversation effort reaches Responses and Chat Completions payloads',async t=>{
  const bodies=[];
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    bodies.push(JSON.parse(options.body));
    return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const models=settings();
  for(const [profileId,model] of [['a','gpt-6.2-astra'],['b','gpt-5.4']]){
    const config=models.config(models.threadSelection({profileId,model,effort:'xhigh'}));
    await sample(config,{instructions:'test',history:[],tools:[],onText(){},signal:AbortSignal.timeout(5000)});
  }
  assert.equal(bodies[0].reasoning.effort,'xhigh');
  assert.equal(bodies[1].reasoning_effort,'xhigh');
});

test('a dispatched selection is committed with the turn, shown to the open chat and rolled back on save failure',()=>{
  const models=settings();
  const selection=models.threadSelection({profileId:'b',model:'gpt-5.4',effort:''});
  const config=models.config(selection);
  assert.equal(config.effort,'');
  const old={profileId:'a',model:'gpt-6.2-astra',effort:'max'};
  const thread={id:'worker',turns:[],modelSelection:old};
  const events=[];
  let saveFailed=true;
  const session=new Session({save(){if(saveFailed)throw Error('disk failure');}},(name,event)=>events.push({name,event}));
  session.run=()=>{};
  const start=()=>session.start(thread,'test',null,config,{assignmentModel:selection});
  assert.throws(start,/disk failure/);
  assert.deepEqual(thread.modelSelection,old);
  assert.equal(events.length,0);
  saveFailed=false;
  start();
  assert.deepEqual(thread.modelSelection,selection);
  assert.deepEqual(events[0],{name:'thread/modelChanged',event:{threadId:'worker',selection}});
  assert.equal(thread.turns[0].modelSource[0],'b');
  assert.equal(thread.turns[0].modelEffort,'');
});
