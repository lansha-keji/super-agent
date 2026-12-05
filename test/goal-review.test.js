import assert from 'node:assert/strict';
import test from 'node:test';
import {Session} from '../src/session.js';
import {Coordinator} from '../src/coordinator.js';
import {goalCriteria} from '../src/goal-review.js';
import {reviewTimeoutMs} from '../src/delivery-review.js';
import {failedTestCommands,appendRepairEvidence,assignmentTextLimit} from '../src/repair-progress.js';

test('command reinspection skips uncited and historical display strings and deduplicates exact argv by cwd',()=>{
  const base={tool:'run_command',path:'/a',failed:true,probe:{executable:'node',args:['-e','throw Error("a b")']}};
  const evidence=[{...base,id:0,probe:undefined,command:'node -e truncated'}, {...base,id:1},
    {...base,id:2},{...base,id:3,path:'/b'},{...base,id:4,path:'/c'},{...base,id:5,path:'/d'}];
  const checks=[0,1,2,3,4,5].map(evidence=>({met:false,evidence}));
  const result=failedTestCommands({evidence,checks});
  assert.deepEqual(result.map(c=>c.path),['/a','/b','/c']);
  assert.deepEqual(result[0].args,base.probe.args);
  assert.deepEqual(failedTestCommands({evidence,checks},[{met:true,evidence:1},{met:false,evidence:0}]),[]);
});

test('ten independent checks have a bounded review budget',()=>{
  assert.equal(reviewTimeoutMs([{}]),240000);
  assert.equal(reviewTimeoutMs(Array(10)),645000);
  assert.equal(reviewTimeoutMs(Array(100)),645000);
});

test('a long repair order keeps mandatory findings and only adds complete evidence records that fit',()=>{
  const core='验'.repeat(assignmentTextLimit-300);
  const tooLarge={executable:'node',args:['-e','x'.repeat(301)]};
  const fits={executable:'node',args:['smaller test.mjs']};
  const task=appendRepairEvidence(core,[tooLarge,fits],[]);
  assert.ok(task.length<=assignmentTextLimit);
  assert.ok(task.startsWith(core));
  assert.ok(task.endsWith(JSON.stringify(fits)));
  assert.ok(!task.includes('xxxxx'));
});

test('reject a wrong direct answer privately and publish the corrected answer once',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  const done=Promise.withResolvers();
  const worker=new Session({save(){}},(method,result)=>{if(method==='turn/completed')done.resolve(result);});
  const thread={id:'super-agent',turns:[],mode:'readOnly'};
  let samples=0;
  worker.sampleTurn=async(_config,{onText})=>{
    const text=++samples===1?'净额 125':'净额 75';
    onText(text);
    return {kind:'assistant',text,calls:[]};
  };
  worker.start(thread,'100 减去退款 25 的净额？',null,{provider:'compatible',baseUrl:'http://localhost/v1',model:'fixture',auth:'none'},
    {coordinator:{tools:[],instructions:'',reviewAnswer:async(_turn,text)=>({pass:text.includes('75'),finding:'应从 100 减去 25'})}});
  assert.equal((await done.promise).status,'completed');
  const [turn]=thread.turns;
  assert.deepEqual(turn.answerChecks.map(v=>v.pass),[false,true]);
  assert.deepEqual(turn.items.filter(i=>i.type==='assistant').map(i=>i.text),['净额 75']);
});

test('goal review waits for all tickets and binds a correction to its original command despite a newer command',async t=>{
  const source={id:'source',status:'completed',startedAt:50,items:[{type:'user',text:'集成 A 与 B'}],goalReview:{phase:'waiting',rounds:[]}};
  const newer={id:'later',status:'completed',items:[{type:'user',text:'其他目标'}]};
  const parent={id:'super-agent',turns:[source,newer],heartbeats:[],memory:[]};
  const threads={'super-agent':parent};
  for(const key of ['a','b']){
    threads[key]={id:key,cwd:'/'+key,projectId:key,turns:[{id:key,status:'completed',items:[]}]};
    parent.heartbeats.push({id:key,turnId:key,threadId:key,dispatchKey:key,dispatchTurnId:source.id,reason:key,state:'checked',completionDelivery:'received'});
  }
  const checks=[{kind:'test',expect:'integration works',threadId:'b'}];
  const firstRelease={id:'first-release',status:'completed',finishedAt:40,items:[{type:'user',text:'publish v1'}],
    acceptance:{rounds:[{status:'pass'}],inputBaseline:{listings:[{root:'/original-b'}]}}};
  threads.b.turns.unshift(firstRelease,{...firstRelease,id:'later-unrelated',finishedAt:60});
  const gate=Promise.withResolvers();
  let planSignal, reviewSignal;
  const session={active:new Map(),start(thread,task,_image,_config,options){thread.turns.push({id:options.turnId,status:'running',items:[{type:'user',text:task}]});}};
  const c=new Coordinator({state:{threads,projects:[]},save(){},thread:id=>threads[id]},session,{
    handlers:{},notify(){},config:()=>({model:'fixture',auth:'none'}),planGoal:async(_cfg,_request,_reports,signal)=>{planSignal=signal;return checks;},
    assessDelivery:async(_cfg,input)=>{reviewSignal=input.signal;await gate.promise;
      assert.deepEqual(input.executionTrace.find(v=>v.threadId==='a').earlierAcceptedInThisThread,[]);
      assert.deepEqual(input.executionTrace.find(v=>v.threadId==='b').earlierAcceptedInThisThread,[
        {threadId:'b',turnId:'first-release',projectRoot:'/original-b',finishedAt:40,assignment:'publish v1',delegatedChildren:0}]);
      return {status:'revise',summary:'integration missing',
      checks:[{met:false,finding:'missing integration',evidence:1}],evidence:[{id:1,tool:'run_command',kind:'test',path:'/b',
        failed:true,detail:'integration failed',probe:{executable:'node',args:['some test.mjs']}}]};}});
  t.after(()=>c.stop());
  parent.heartbeats[1].completionDelivery='pending';
  assert.equal(c.goalDue(parent,source),Infinity);
  parent.heartbeats[1].completionDelivery='received';
  const first=c.checkGoal(parent,source);
  await c.checkGoal(parent,source);
  gate.resolve();await first;
  assert.ok(reviewSignal instanceof AbortSignal && planSignal instanceof AbortSignal && reviewSignal!==planSignal);
  const correction=parent.heartbeats.at(-1);
  assert.equal(parent.heartbeats.length,3);
  assert.equal(correction.dispatchTurnId,source.id);
  assert.equal(correction.threadId,'b');
  assert.match(correction.reason,/missing integration/);
  assert.match(threads.b.turns.at(-1).items[0].text,/"path":"\/b","executable":"node","args":\["some test.mjs"\]/);
  assert.equal(source.goalReview.phase,'repairing');
  assert.equal(c.goalDue(parent,source),Infinity);
});

test('a checklist cannot select an unrelated execution thread',async()=>{
  const ask=async()=>({text:'[{"kind":"answer","expect":"answer","threadId":"unrelated"}]'});
  await assert.rejects(goalCriteria({},'answer',[{threadId:'mine'}],new AbortController().signal,ask),/未知的执行会话/);
});

test('a resumed goal includes prior passing evidence when a different criterion first passes',async t=>{
  const criteria=['A','B','C'].map(expect=>({kind:'test',expect,threadId:'worker'}));
  const checksFor=letter=>criteria.map(c=>({met:c.expect===letter,evidence:c.expect===letter?1:null,finding:'observed '+letter}));
  const rounds=['A','B'].map(letter=>({checks:checksFor(letter),evidence:[{id:1,command:'test '+letter}]}));
  const source={id:'request',status:'completed',items:[{type:'user',text:'deliver A, B and C'}],
    goalReview:{phase:'waiting',criteria,stalled:1,rounds}};
  const worker={id:'worker',cwd:'/workspace',projectId:'project',turns:[{id:'ticket',status:'completed',items:[]}]};
  const parent={id:'super-agent',turns:[source],heartbeats:[{id:'beat',threadId:worker.id,turnId:'ticket',
    dispatchTurnId:source.id,dispatchKey:'initial',reason:'initial',state:'checked',completionDelivery:'received'}]};
  const threads={'super-agent':parent,worker};
  const coordinator=new Coordinator({state:{threads,projects:[]},save(){},thread:id=>threads[id]},
    {active:new Map(),start(){}},{config:()=>({model:'fixture',auth:'none'}),notify(){},assessDelivery:async()=>({
      status:'revise',summary:'only C passed',checks:checksFor('C'),
      evidence:[{id:1,tool:'run_command',kind:'test',command:'test C',detail:'C passed'}],
    })});
  t.after(()=>coordinator.stop());
  await coordinator.checkGoal(parent,source);
  assert.equal(source.goalReview.phase,'repairing');
  assert.equal(source.goalReview.rounds.at(-1).evidence[0].command,'test C');
  const repair=parent.heartbeats.at(-1);
  assert.equal(repair.threadId,worker.id);
  assert.match(repair.reason,/"requirement":"A","previouslyVerified":"observed A","previousCommand":"test A"/);
  assert.match(repair.reason,/"requirement":"B","previouslyVerified":"observed B","previousCommand":"test B"/);
});

test('a read-only goal review honors provider cooldown across ticks and never dispatches a duplicate',async t=>{
  const goal={phase:'waiting',rounds:[],criteria:[{kind:'test',expect:'ok',threadId:'worker'}]};
  const source={id:'request',status:'completed',items:[{type:'user',text:'deliver'}],goalReview:goal};
  const parent={id:'super-agent',turns:[source],heartbeats:[{id:'beat',threadId:'worker',turnId:'ticket',
    dispatchTurnId:source.id,dispatchKey:'initial',state:'checked',completionDelivery:'received'}]};
  const threads={'super-agent':parent,worker:{id:'worker',cwd:'/workspace',turns:[{id:'ticket',status:'completed',items:[]}]}};
  let reviews=0;
  const c=new Coordinator({state:{threads,projects:[]},save(){},thread:id=>threads[id]},{active:new Map()},
    {config:()=>({}),notify(){},assessDelivery:async()=>{
      reviews++;throw Object.assign(Error('暂时不可用'),{retryAfterMs:120000});
    }});
  t.after(()=>c.stop());
  for(let i=1;i<=5;i++){
    const now=Date.now();
    await c.checkGoal(parent,source);
    assert.equal(reviews,i);
    if(i<5){
      assert.equal(goal.phase,'waiting');
      assert.ok(goal.retryAt>=now+120000);
      await c.checkGoal(parent,source);
      assert.equal(reviews,i);
      goal.retryAt=0;
    }
  }
  assert.equal(goal.phase,'blocked');
  assert.equal(parent.heartbeats.length,1);
});

test('goal review resolves a referenced earlier request by id and shares paired owner requests across channels and excludes reports and later commands',async()=>{
  const make=(id,text,extra)=>({id,items:[{type:'user',text}],...extra});
  const long='z'.repeat(12100)+' originally requested contract';
  const previous=make('previous',long), source=make('source','按上一条给的格式');
  const thread={turns:[make('external','qq',{qqOrigin:true}),previous,make('event','report',{assignmentReport:{}}),source,make('future','other tenant')]};
  const {priorRequests,readPrior}=Coordinator.prototype.reviewContext(thread,source);
  assert.deepEqual(priorRequests.map(p=>p.turnId),['external','previous']);
  assert.equal(priorRequests[1].length,long.length);
  const ctx={signal:new AbortController().signal};
  assert.deepEqual(JSON.parse(await readPrior.run({turnId:'previous',offset:12000},ctx)),{turnId:'previous',text:long.slice(12000),nextOffset:null});
  for(const turnId of ['event','source','future'])await assert.rejects(readPrior.run({turnId},ctx),/无效/);
});

for (const status of ['pass','revise']) test('read-only goal review after a worker interruption: '+status,async t=>{
  const source={id:'s',status:'completed',items:[{type:'user',text:'交付页面'}],
    goalReview:{phase:'waiting',rounds:[],criteria:[{kind:'inspect',expect:'页面存在',threadId:'w'}]}};
  const beat={id:'job',threadId:'w',turnId:'work',dispatchKey:'key',dispatchTurnId:'s',state:'checked',completionDelivery:'received'};
  const parent={id:'super-agent',turns:[source],heartbeats:[beat]};
  const worker={id:'w',cwd:'/project',turns:[{id:'work',status:'interrupted',items:[
    {type:'tool',name:'write_file',args:{path:'index.html'},status:'completed'}]}]};
  const threads={'super-agent':parent,w:worker};
  const session={active:new Map(),start(){assert.fail('review must not restart the assignment');}};
  const c=new Coordinator({state:{threads,projects:[]},save(){},thread:id=>threads[id]},session,{
    handlers:{},notify(){},config:()=>({}),assessDelivery:async(_config,input)=>{
      assert.equal(input.wholeGoal,true);
      assert.deepEqual(input.files,['/project/index.html']);
      return {status,summary:'independent check',checks:[{met:status==='pass',evidence:1,finding:'observed'}],
        evidence:[{id:1,kind:'inspect',tool:'read_file',detail:'observed'}]};
    }});
  t.after(()=>c.stop());
  await c.checkGoal(parent,source);
  assert.equal(source.goalReview.phase,status==='pass'?'passed':'blocked');
  assert.equal(source.goalReview.rounds.length,1);
  assert.equal(worker.turns[0].status,'interrupted');
});

test('interrupted deployment reports the failed live check without offline model review',async t=>{
  const source={id:'s',status:'completed',items:[{type:'user',text:'继续部署两个服务'}],goalReview:{phase:'waiting',rounds:[]}};
  const beat={id:'job',threadId:'w',turnId:'work',dispatchKey:'key',dispatchTurnId:'s',state:'checked',completionDelivery:'received'};
  const parent={id:'super-agent',turns:[source],heartbeats:[beat]};
  const probe=(url,status,code)=>({type:'tool',name:'http_request',args:{url},status,text:JSON.stringify({status:code})});
  const work={id:'work',status:'interrupted',items:[probe('https://one.example/status','completed',200),
    probe('https://two.example/health?key=private','failed')]};
  const threads={'super-agent':parent,w:{id:'w',turns:[work]}};
  const unexpected=()=>assert.fail('must not contact a model or execute a tool');
  const c=new Coordinator({state:{threads,projects:[]},save(){},thread:id=>threads[id]},
    {active:new Map(),start:unexpected},{handlers:{},notify(){},config:unexpected,assessDelivery:unexpected,planGoal:unexpected});
  t.after(()=>c.stop());
  await c.checkGoal(parent,source);
  assert.equal(source.goalReview.phase,'blocked');
  const report=parent.turns.at(-1);
  assert.equal(report.assignmentReport.label,'执行中断，部分待核验');
  assert.match(report.items[0].text,/one.example\/status 返回 HTTP 200/);
  assert.match(report.items[0].text,/two.example\/health 请求失败/);
  assert.doesNotMatch(report.items[0].text,/private/);
  await c.checkGoal(parent,source);
  assert.equal(parent.turns.length,2);
  const {pendingDeploymentCheck}=await import('../src/service-observations.js');
  assert.equal(pendingDeploymentCheck('开发网页',work),undefined);
  work.items.push(probe('https://two.example/health','completed',200));
  assert.equal(pendingDeploymentCheck('继续部署',work),undefined);
});
