import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,existsSync,mkdirSync,symlinkSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Session} from '../src/session.js';
import {Coordinator} from '../src/coordinator.js';
import {acceptancePlan, captureReviewInputs, compareReviewInputs, confirmedDecisions, reviewDelivery} from '../src/delivery-review.js';
import {execute} from '../src/tools.js';

const config={provider:'compatible',baseUrl:'http://localhost/v1',auth:'none',model:'fixture'};
const stages=[{name:'实施与验收',seconds:300,risk:'交付结果可能错误'}];
const answer=text=>({kind:'assistant',text,calls:[]});
const call=(name,args)=>({kind:'assistant',text:'',calls:[{id:'tool-call',name,arguments:JSON.stringify(args)}]});
function project(t) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'sa-acceptance-test-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}

test('a failed assertion goes back to the same worker, gates a dependent and produces one verified receipt',async t=>{
  const cwd=project(t);
  const worker={id:'worker',title:'worker',cwd,turns:[]};
  const other={id:'other',title:'other',cwd,turns:[]};
  const store={state:{threads:{worker,other}},thread(id){return this.state.threads[id]},save(){}};
  const keepAlive=setTimeout(()=>{},6000);
  t.after(()=>clearTimeout(keepAlive));
  const done=Promise.withResolvers(), entered=Promise.withResolvers(), release=Promise.withResolvers();
  const session=new Session(store,(name,event)=>{if(name==='turn/completed'){
    coordinator.turnCompleted(event); if(event.status!=='completed') { entered.reject(Error(event.error)); done.reject(Error(event.error)); } else if(event.threadId==='other')done.resolve();
  }});
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  let attempts=0;
  const inspect=async (cfg,input)=>{
    if(input.task==='consume result'){
      return reviewDelivery(cfg,input,async(_c,{history})=>{
        const {executionTrace}=JSON.parse(history[0].content[0].text);
        assert.equal(executionTrace.dependencies.length,1);
        const source=executionTrace.dependencies[0];
        assert.equal(source.turnId,worker.turns[0].id);
        assert.equal(source.reviewStatus,'pass');
        assert.ok(source.reviewedAt<=source.finishedAt && source.finishedAt<=executionTrace.startedAt);
        assert.ok(executionTrace.reads.some(r=>r.path===join(cwd,'answer.json') && r.at>=executionTrace.startedAt));
        return answer(JSON.stringify({status:'pass',summary:'已交接',checks:[{evidence:0,finding:'ok'}]}));
      });
    }
    attempts++;
    const ask=async(_config,{history})=>{
      const result=history.findLast(h=>h.kind==='results')?.results[0];
      if(!result) return call('run_command',{executable:'node',args:['-e',"const assert=require('node:assert/strict');assert.equal(require('./answer.json').value,42)"]});
      const observed=JSON.parse(result.text);
      if (attempts>1 && observed.failed) throw Error(observed.detail);
      if(attempts===1){entered.resolve();await release.promise;}
      return answer(JSON.stringify({status:observed.failed?'revise':'pass',summary:observed.failed?'值应为42，实际为41':'正确',
        checks:[{evidence:observed.id,finding:observed.failed?'41 !== 42':'断言通过'}]}));
    };
    return reviewDelivery(cfg,input,ask);
  };
  const alerts=[];
  const coordinator=new Coordinator(store,session,{config:()=>config,notify(){},assessDelivery:inspect,alertRisk:(task,message)=>alerts.push(message)});
  t.after(()=>{release.resolve();coordinator.stop();session.stopAll();});
  let step=0;
  session.sampleTurn=async(_cfg,{thread,instructions})=>{
    if(thread.decision) return answer('已确认当前进度');
    if(thread===other){
      assert.equal(worker.turns[0].acceptance.phase,'passed');
      if(!thread.turns[0].items.some(i=>i.name==='read_file'))return call('read_file',{path:'answer.json'});
      return answer('收到结果');
    }
    step++;
    assert.match(instructions,/Independent acceptance is automatic/);
    assert.match(instructions,/review_delivery is a runtime event, not an MCP tool/);
    if(step===1 || step===3){
      if(step===3)assert.match(thread.turns[0].history.at(-1).content[0].text,/41 !== 42/);
      return call('write_file',{path:'answer.json',content:JSON.stringify({value:step===1?41:42})});
    }
    return answer(step===2?'第一次宣称成功':'已修复');
  };
  const parent=coordinator.open();
  const upstream=coordinator.dispatch({threadId:'worker',strategy:'solo',task:'produce answer',stages,
    deadline:'2020-01-01T00:00:00Z',acceptance:[{kind:'test',expect:'value is 42'}]},parent);
  coordinator.dispatch({threadId:'other',strategy:'solo',task:'consume result',stages,after:[upstream.heartbeatId],acceptance:[{kind:'answer',expect:'ack'}]},parent);
  await entered.promise;
  assert.equal(worker.turns[0].status,'running');
  assert.equal(other.turns.length,0);
  assert.ok(!parent.turns.some(v=>v.id.startsWith('completion-')));
  coordinator.tick();
  assert.ok(parent.heartbeats[0].deadlineReported);
  coordinator.tick();
  assert.deepEqual(alerts,[]);
  release.resolve();
  await done.promise;
  const audit=worker.turns[0].acceptance;
  assert.deepEqual(audit.rounds.map(r=>r.status),['revise','pass']);
  assert.match(audit.rounds[0].evidence[1].detail,/41 !== 42/);
  assert.ok(audit.rounds[0].evidence[1].probe.args[1].includes("require('./answer.json')"));
  assert.equal(audit.rounds[1].evidence[1].replayed,true);
  assert.equal(audit.rounds[1].evidence[1].failed,false);
  assert.equal(audit.repairs,1);
  assert.equal(worker.turns.length,1);
  assert.equal(parent.turns.filter(v=>v.assignmentReport?.label==='任务逾期').length,0);
  const reports=parent.turns.filter(v=>v.id.startsWith('completion-') && v.assignmentReport?.threadId==='worker');
  assert.equal(reports.length,1);
  assert.match(reports[0].items[0].text,/已逾期/);
  assert.doesNotMatch(reports[0].items[0].text,/第一次宣称成功/);
});

test('milestones are silent, a human decision resumes the exact worker, and the final receipt is delivered once',{timeout:6000},async t=>{
  const {dispatchedResult}=await import('../src/qq-dialog.js');
  const cwd=project(t),worker={id:'worker',title:'worker',cwd,turns:[]};
  const store={state:{projects:[],threads:{worker}},thread(id){return this.state.threads[id]},save(){}};
  const waiting=Promise.withResolvers(),done=Promise.withResolvers();
  const session=new Session(store,(event,params)=>{
    if(event==='turn/completed') coordinator.turnCompleted(params);
    if(event==='item/updated' || event==='turn/acceptance') coordinator.taskEvent(event,params);
    if(params.item?.status==='waiting') waiting.resolve(params.item.request);
  });
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    if(!options.body) return Response.json({data:[]});
    const content=JSON.stringify({action:'needs_user',text:'请选择收件人。'});
    return new Response('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const published=[];
  const coordinator=new Coordinator(store,session,{config:()=>config,notify(){},publish(turn){
    published.push(turn.assignmentReport.label);
    if(turn.assignmentReport.label==='整体验收通过') done.resolve();
  },assessDelivery:async()=>({status:'pass',summary:'收件人已确认',checks:[{met:true,evidence:0,finding:'已确认'}],evidence:[]})});
  const keepAlive=setTimeout(()=>{},6000);
  t.after(()=>{clearTimeout(keepAlive);coordinator.stop();session.stopAll()});
  const parent=coordinator.open();
  const source={id:'request',status:'completed',startedAt:Date.now(),items:[{type:'user',text:'拟定通知并确认收件人'}],
    goalReview:{phase:'waiting',criteria:[{kind:'answer',expect:'确认收件人',threadId:'worker'}],rounds:[]}};
  parent.turns.push(source);
  let step=0;
  session.sampleTurn=async()=>{
    switch(++step){
      case 1:return {...call('complete_stage',{stage:1,summary:'已拟定通知',evidence:'assistant_text'}),text:'通知正文：会议改为明天。'};
      case 2:return call('ask_user',{question:'谁接收通知？'});
      default:
        assert.equal(worker.turns[0].history.at(-1).results[0].text,'甲');
        return answer('收件人为甲。');
    }
  };
  coordinator.dispatch({threadId:worker.id,task:'拟定通知并确认收件人',strategy:'solo',stages,
    acceptance:[{kind:'answer',expect:'确认收件人'}]},parent);
  const request=await waiting.promise;
  const beat=()=>parent.heartbeats[0];
  assert.equal(beat().monitor.confirmed.length,1);
  assert.equal(request.question,'请选择收件人。');
  const question=dispatchedResult(parent,source.id);
  assert.match(question.text,/请选择收件人/);
  for(let i=0;i<5;i++) coordinator.tick(beat().monitor.nextAt);
  assert.equal(step,2);
  assert.deepEqual(published,['需要你处理']);
  assert.deepEqual(dispatchedResult(parent,source.id,[question.reportId]),{pending:true});
  session.reply(worker.id,request.id,'甲');
  await done.promise;
  coordinator.tick();
  assert.equal(worker.turns.length,1);
  assert.deepEqual(published,['需要你处理','整体验收通过']);
  const final=dispatchedResult(parent,source.id,[question.reportId]);
  assert.match(final.text,/整体验收通过/);
  assert.equal(dispatchedResult(parent,source.id,[question.reportId,final.reportId]),undefined);
});

test('whole-goal command reinspection preserves cwd and argument boundaries and records a fresh failure',async t=>{
  const root=project(t),cwd=join(root,'with spaces');
  mkdirSync(cwd);
  const marker='line one\nline "two"';
  const script="require('node:assert/strict').equal(require('node:fs').readFileSync('sample.txt','utf8'),process.argv[1])";
  const probe={executable:'node',args:['-e',script,marker]};
  writeFileSync(join(cwd,'sample.txt'),'wrong');
  const criteria=[{kind:'test',expect:'exact content'}];
  const record={id:4,path:cwd,tool:'run_command',kind:'test',failed:true,probe};
  const round={checks:[{met:false,evidence:4}],evidence:[record]};
  const assess=()=>reviewDelivery(config,{task:'verify exact content',wholeGoal:true,roots:[root],files:[],criteria,
    previous:[JSON.parse(JSON.stringify(round))],signal:new AbortController().signal},async(_cfg,{history})=>{
    const observed=JSON.parse(history.at(-1).results[0].text);
    assert.equal(observed.path,cwd);
    assert.equal(observed.replayed,true);
    return answer(JSON.stringify({status:observed.failed?'revise':'pass',summary:'checked',checks:[
      {met:!observed.failed,evidence:observed.id,finding:observed.failed?'incorrect contents':'exact match'}]}));
  });
  const failed=await assess();
  assert.equal(failed.status,'revise');
  assert.deepEqual(failed.evidence[1].probe,probe);
  writeFileSync(join(cwd,'sample.txt'),marker);
  assert.equal((await assess()).status,'pass');
});

for(const readBatch of [1,34])test('review retains execution capacity after repeated reads, batch '+readBatch,async t=>{
  const cwd=project(t);
  writeFileSync(join(cwd,'value.txt'),'42');
  let testsOffered=0,reads=0;
  const verdict=await reviewDelivery(config,{task:'verify the value',roots:[cwd],files:['value.txt'],
    criteria:[{kind:'inspect',expect:'source present'},{kind:'test',expect:'value is 42'}],
    signal:AbortSignal.timeout(20000)},async(_cfg,{tools,history})=>{
    const results=history.filter(h=>h.kind==='results').flatMap(h=>h.results.filter(r=>!r.failed).map(r=>JSON.parse(r.text)));
    const testEvidence=results.find(e=>e.kind==='test');
    if(testEvidence)return answer(JSON.stringify({status:'pass',summary:'checked file and value',checks:[
      {met:true,evidence:results[0].id,finding:'opened'},{met:true,evidence:testEvidence.id,finding:'42'}]}));
    if(tools.length===1 && tools[0].name==='run_command'){
      testsOffered++;
      return call('run_command',{executable:'node',args:['-e',"require('node:assert').equal(require('node:fs').readFileSync('value.txt','utf8'),'42')"]});
    }
    reads++;
    return {kind:'assistant',text:'',calls:Array.from({length:readBatch},(_,i)=>({
      id:'file-'+reads+'-'+i,name:'read_file',arguments:JSON.stringify({path:'value.txt'})}))};
  });
  assert.equal(verdict.status,'pass');
  assert.equal(testsOffered,1);
  assert.equal(reads,readBatch===1?6:1);
});

test('play acceptance requires a successful interaction with the actual requested entry',async t=>{
  const cwd=project(t), attempts=[];
  const replies=[
    answer('{"status":"pass","summary":"猜测","checks":[{"evidence":0,"finding":"猜测"}]}'),
    call('play_page',{path:'other.html',actions:[{type:'click',x:1,y:1}]}),
    answer('{"status":"pass","summary":"错误文件","checks":[{"evidence":1,"finding":"ok"}]}'),
    call('play_page',{path:'game.html',actions:[]}),
    answer('{"status":"pass","summary":"只打开","checks":[{"evidence":2,"finding":"ok"}]}'),
    call('play_page',{path:'game.html',actions:[{type:'key',key:'Enter'}]}),
    answer('{"status":"pass","summary":"已试玩","checks":[{"evidence":3,"finding":"Enter 后计分"}]}'),
  ];
  const result=await reviewDelivery(config,{task:'try game',criteria:acceptancePlan([{kind:'play',path:'game.html',expect:'Enter scores'}]),
    files:['game.html'],roots:[cwd],signal:new AbortController().signal,play:async(_root,path,actions)=>{
      attempts.push(path);return {observations:['start','score'],interacted:!!actions.length};
    }},async()=>replies.shift());
  assert.deepEqual(attempts,['other.html','game.html','game.html']);
  assert.equal(result.checks[0].evidence,3);
});

test('review command cannot edit the deliverable or use system scope',async t=>{
  const cwd=project(t);
  writeFileSync(join(cwd,'answer'),'original');
  await assert.rejects(execute('run_command',{scope:'system',executable:'/bin/sh',args:['-c','echo changed > answer && touch marker']},
    {cwd,reviewRoots:[cwd],mode:'readOnly',signal:new AbortController().signal}),/退出状态/);
  assert.equal(readFileSync(join(cwd,'answer'),'utf8'),'original');
  assert.equal(existsSync(join(cwd,'marker')),false);
});

test('an upstream receipt can prove a historical check but a new artifact needs current evidence',async t=>{
  const cwd=project(t);
  writeFileSync(join(cwd,'manifest.json'),'{"units":12}');
  const upstreamReceipt={name:'read_upstream_receipt',run:async()=>JSON.stringify({reviewStatus:'pass'})};
  const audit={task:'核对装车清单',files:['manifest.json'],upstreamReceipt,roots:[cwd],signal:new AbortController().signal};
  const receiptCall=call(upstreamReceipt.name,{turnId:'source'});
  const verdict=(evidence,finding)=>answer(JSON.stringify({status:'pass',summary:'checked',checks:[{evidence,finding}]}));
  const historical=[receiptCall,verdict(1,'上游已验收')];
  const history=await reviewDelivery(config,{...audit,criteria:acceptancePlan([{kind:'inspect',expect:'核对上游回执'}])},async()=>historical.shift());
  assert.equal(history.checks[0].evidence,1);
  const artifact=[receiptCall,verdict(1,'依据历史回执'),call('read_file',{path:'manifest.json'}),verdict(2,'12 件')];
  const result=await reviewDelivery(config,{...audit,criteria:acceptancePlan()},async()=>artifact.shift());
  assert.equal(artifact.length,0);
  assert.equal(result.checks[0].evidence,2);
});

test('baseline review can accept an existing artifact without starting a writer', async t=>{
  const cwd=project(t);
  writeFileSync(join(cwd,'existing.txt'),'ready');
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  const thread={id:'existing',title:'existing',cwd,turns:[]};
  const end=Promise.withResolvers();
  const session=new Session({save(){}},(type,event)=>{if(type==='turn/completed')end.resolve(event);});
  session.sampleTurn=()=>assert.fail('implementation started before baseline review');
  session.start(thread,'inspect existing text',null,config,{projectStages:stages,reviewExisting:true,
    criteria:[{kind:'inspect',expect:'ready',path:'existing.txt'}],assessDelivery:(input,signal)=>reviewDelivery(config,{...input,signal},async(_c,{history})=>{
      if (!history.some(h=>h.kind==='results'))return call('read_file',{path:'existing.txt'});
      return answer(JSON.stringify({status:'pass',summary:'已读取成品 ready',checks:[{evidence:1,met:true,finding:'ready'}]}));
    })});
  assert.equal((await end.promise).status,'completed');
  assert.equal(thread.turns[0].items.findLast(i=>i.type==='assistant').text,'已读取成品 ready');
  assert.equal(thread.turns[0].acceptance.repairs,0);
});

test('returns an unresolved assignment once after repeated unsuccessful repairs', async t=>{
  const cwd=project(t),end=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  const thread={id:'stalled',cwd,title:'test',turns:[]};
  const session=new Session({save(){}},(type,event)=>{if(type==='turn/completed')end.resolve(event);});
  let drafts=0;
  session.sampleTurn=async()=>answer('draft '+(++drafts));
  session.start(thread,'create requested artifact',null,config,{projectStages:stages,criteria:[{kind:'inspect',expect:'file'}],
    assessDelivery:async()=>({status:'revise',summary:'缺少文件',checks:[{met:false,evidence:null,finding:'missing'}],evidence:[]})});
  const result=await end.promise;
  assert.equal(result.status,'failed');
  assert.match(result.error,/缺少文件/);
  assert.equal(drafts,3);
  assert.equal(thread.turns[0].acceptance.repairs,2);
});

for (const [name,submissions,expectedStatus] of [
  ['keeps working when different requirements first pass at the same total',['A','B','C','ABC'],'completed'],
  ['stops oscillating when no requirement sets a new record',['A','B','A','B'],'failed'],
]) test(name,async t=>{
  const cwd=project(t),end=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  const thread={id:'migration',cwd,mode:'full',title:'test',turns:[]};
  const session=new Session({save(){}},(type,event)=>{if(type==='turn/completed')end.resolve(event);});
  const criteria=['A','B','C'].map(expect=>({kind:'inspect',path:'result.txt',expect}));
  let writes=0;
  session.sampleTurn=async()=>{
    const last=thread.turns[0].history.at(-1);
    if(last?.kind==='results' && writes)return answer('submitted');
    if(writes===2){
      const feedback=JSON.parse(last.content[0].text.split('\n').at(-1));
      assert.deepEqual(feedback.regressions,[{requirement:'A',previouslyVerified:'observed A'}]);
    }
    assert.ok(writes<submissions.length,'unbounded repair');
    return call('write_file',{path:'result.txt',content:submissions[writes++]});
  };
  session.start(thread,'deliver A, B and C together',null,config,{projectStages:stages,criteria,
    assessDelivery:async()=>{
      const observed=readFileSync(join(cwd,'result.txt'),'utf8');
      const checks=criteria.map(c=>({met:observed.includes(c.expect),evidence:1,finding:'observed '+observed}));
      return {status:checks.every(c=>c.met)?'pass':'revise',summary:observed,checks,
        evidence:[{id:1,kind:'inspect',tool:'read_file',detail:observed}]};
    }});
  const result=await end.promise;
  assert.equal(result.status,expectedStatus,result.error);
  assert.equal(thread.turns[0].acceptance.rounds.length,submissions.length);
});

test('static HTML evidence arrives before the first model decision and cannot certify a click',async t=>{
  const cwd=project(t);
  writeFileSync(join(cwd,'index.html'),'<svg><text>插画</text></svg>');
  const inspect={kind:'inspect',path:'index.html',expect:'显示插画'};
  const interact={kind:'play',path:'index.html',expect:'点击有响应'};
  const input={task:'检查插画',criteria:[inspect,interact],roots:[cwd],files:['index.html'],signal:new AbortController().signal,
    play:async()=>({interacted:false,observations:[{title:'插画'}],image:'data:image/png;base64,AAAA',errors:[]})};
  let asks=0;
  const review=await reviewDelivery(config,input,async(_c,{history})=>{
    asks++;
    const results=history.find(h=>h.kind==='results').results.map(r=>JSON.parse(r.text));
    assert.deepEqual(results.map(r=>r.tool),['read_file','play_page']);
    assert.ok(history.some(h=>h.content?.some(p=>p.type==='image')));
    const checks=[{met:true,evidence:results[1].id,finding:'画面'}, {met:asks===1,evidence:asks===1?results[1].id:null,finding:'尚待点击'}];
    return answer(JSON.stringify({status:asks===1?'pass':'blocked',summary:'检查结果',checks}));
  });
  assert.equal(asks,2);
  assert.equal(review.status,'blocked');
});

test('a browser assertion mismatch returns evidence immediately and replays the same input during reinspection',async t=>{
  const cwd=project(t),actions=[{type:'click',selector:'#reset'},{type:'expect',selector:'#score',text:'0'}];
  const input={task:'reset score',criteria:[{kind:'play',path:'game.html',expect:'score goes to zero'}],files:[],roots:[cwd],signal:new AbortController().signal};
  const first=await reviewDelivery(config,{...input,play:async()=>({interacted:true,observations:['score 2'],mismatch:{selector:'#score',expected:'0',actual:'2'}})},
    async()=>call('play_page',{path:'game.html',criterion:0,actions}));
  assert.equal(first.status,'revise');
  assert.equal(first.evidence[1].mismatch.actual,'2');
  let replayed=0;
  const second=await reviewDelivery(config,{...input,wholeGoal:true,previous:[{evidence:first.evidence}],play:async(root,path,sequence)=>{
    assert.equal(root,cwd);assert.equal(path,'game.html');
    assert.deepEqual(sequence,actions);replayed++;
    return {interacted:true,observations:['score 0']};
  }},async()=>answer('{"status":"pass","summary":"复测通过","checks":[{"met":true,"evidence":1,"finding":"回到零分"}]}'));
  assert.equal(replayed,1);
  assert.equal(second.status,'pass');
});

test('a reviewer corrects an unmatched selector in the same round, including after a legacy failed review',async t=>{
  const cwd=project(t), path='index.html';
  const selector='body:has(svg[viewBox="280 2420 720 380"]):has(button.active:only-of-type) header';
  const click={type:'click',selector:'button[value="驾驶舱"]'};
  const wrong=[click,{type:'expect',selector,text:''}];
  const correct=[click,{type:'expect',selector:'button.active',count:1},
    {type:'expect',selector:'#art',attribute:'viewBox',text:'280 2420 720 380'}];
  const mismatch={selector,expected:'',actual:null};
  const previous=[{observations:[{path:join(cwd,path),criterion:0,actions:wrong,mismatch}]}];
  const requests=[];
  const replies=[
    call('play_page',{path,actions:wrong}),
    answer(JSON.stringify({status:'revise',summary:'missing',checks:[{met:false,evidence:1,finding:'missing'}]})),
    call('play_page',{path,actions:correct}),
    answer(JSON.stringify({status:'pass',summary:'verified',checks:[{met:true,evidence:2,finding:'one selected, viewBox matches'}]})),
  ];
  const result=await reviewDelivery(config,{task:'检查分区切换',roots:[cwd],files:[path],previous,signal:new AbortController().signal,
    criteria:[{kind:'play',path,expect:'驾驶舱为唯一选中项，视区切换'}],play:async(_cwd,_path,actions)=>{
      requests.push(actions);
      return {interacted:true,observations:[{controls:['驾驶舱']}],...(actions[1].selector===selector && {mismatch})};
    }},async()=>replies.shift());
  assert.deepEqual(requests,[wrong,correct]);
  assert.equal(result.status,'pass');
  assert.equal(result.evidence[1].inconclusive,true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.evidence[2].actions)),correct);
  assert.equal(replies.length,0);
});

test('an unchanged replay is returned to the reviewer to check its expectation against the contract',async t=>{
  const cwd=project(t), path='game.html';
  const criterion={kind:'play',path,expect:'actual visible score after gaining two points is 2'};
  const old=[{type:'click',selector:'#gain'},{type:'expect',selector:'#score',text:'0'}];
  const correct=[old[0],{type:'expect',selector:'#score',text:'2'}];
  const mismatch={selector:'#score',expected:'0',actual:'2'};
  const previous=[{observations:[{path:join(cwd,path),criterion:0,actions:old,mismatch}]}];
  let calls=0;
  const result=await reviewDelivery(config,{task:criterion.expect,roots:[cwd],files:[path],criteria:[criterion],previous,
    signal:new AbortController().signal,play:async(_cwd,_path,actions)=>({interacted:true,observations:['2'],
      ...(actions[1].text==='0' && {mismatch})})},async(_c,{history})=>{
      if (!calls++) {
        assert.match(history.at(-1).results[0].text,/历史断言得到相同结果/);
        return call('play_page',{path,actions:correct});
      }
      return answer(JSON.stringify({status:'pass',summary:'checked score',checks:[{evidence:2,finding:'2'}]}));
    });
  assert.equal(result.status,'pass');
  assert.equal(calls,2);
});

test('successive fixes replay every earlier game and detect a regression before accepting the bundle', async t=>{
  const cwd=project(t), end=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  const games=['points','coins','laps'];
  const criteria=games.map(path=>({kind:'play',path:path+'.html',expect:'reset restores zero'}));
  const actions=[{type:'click',selector:'#reset'},{type:'expect',selector:'#score',text:'0'}];
  const thread={id:'bundle',cwd,title:'bundle',turns:[]};
  const session=new Session({save(){}},(type,event)=>{if(type==='turn/completed')end.resolve(event);});
  const states=[[false,false,false],[true,false,false],[true,true,false],[false,true,true],[true,true,true]];
  let attempt=-1;
  session.sampleTurn=async()=>{attempt++;return answer('submit');};
  session.start(thread,'repair three independent games',null,config,{projectStages:stages,criteria,
    assessDelivery:(input,signal)=>reviewDelivery(config,{...input,signal,play:async(_cwd,path)=>{
      const i=criteria.findIndex(c=>c.path===path);
      return {interacted:true,observations:[],...(!states[attempt][i] && {mismatch:{selector:'#score',expected:'0',actual:'1'}})};
    }},async(_c,{history})=>{
      const evidence=history.filter(h=>h.kind==='results').flatMap(h=>h.results.map(r=>JSON.parse(r.text)));
      const missing=criteria.findIndex(c=>!evidence.some(e=>e.path===join(cwd,c.path)));
      if(missing>=0)return call('play_page',{actions,criterion:missing,path:criteria[missing].path});
      return answer(JSON.stringify({status:'pass',summary:'重新试玩三个游戏',checks:criteria.map(c=>({
        met:true,finding:'score reset',evidence:evidence.find(e=>e.path===join(cwd,c.path)).id
      }))}));
    })});
  assert.equal((await end.promise).status,'completed');
  const {rounds,repairs}=thread.turns[0].acceptance;
  assert.equal(repairs,4);
  assert.deepEqual(rounds.map(r=>r.evidence.find(e=>e.mismatch)?.criterion),[0,1,2,0,undefined]);
  assert.deepEqual(rounds.at(-1).evidence.filter(e=>e.replayed).map(e=>e.criterion),[0,1,2]);
});

test('the reviewer can read the deliverable and run independent assertions for data-only acceptance', async t=>{
  const cwd=project(t), end=Promise.withResolvers();
  writeFileSync(join(cwd,'feed.csv'),'id,cents\nx,100\n');
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  const thread={id:'data',cwd,title:'data',turns:[]};
  const session=new Session({save(){}},(type,event)=>{if(type==='turn/completed')end.resolve(event);});
  let wrote=false;
  session.sampleTurn=async()=>{
    if(wrote)return answer('exported');
    wrote=true;
    return call('write_file',{path:'entries.json',content:'[100]'});
  };
  session.start(thread,'read feed.csv and export entries.json',null,config,{dispatchMode:'full',projectStages:stages,
    criteria:[{kind:'inspect',path:'entries.json',expect:'source preserved and exported value is correct'}],
    assessDelivery:(input,signal)=>reviewDelivery(config,{...input,signal},async(_c,{history})=>{
      const context=JSON.parse(history[0].content[0].text);
      assert.equal(context.inputComparison.records[0].status,'unchanged');
      assert.equal(context.inputComparison.records[0].path,join(cwd,'feed.csv'));
      const results=history.filter(h=>h.kind==='results');
      if(!results.length)return call('run_command',{executable:'node',args:['-e',"require('assert').deepEqual(require('./entries.json'),[100])"]});
      assert.equal(results[0].results[0].failed,false);
      if(results.length===1)return call('read_file',{path:'entries.json'});
      return answer(JSON.stringify({status:'pass',summary:'数据核对通过',checks:[{met:true,evidence:2,finding:'100'}]}));
    })});
  const result=await end.promise;
  assert.equal(result.status,'completed',result.error);
  assert.equal(thread.turns[0].acceptance.rounds[0].inputComparison.records[0].before.bytes,15);
});

test('snapshots preserve unnamed working files and distinguish changed, missing, inaccessible and unchanged bytes',async t=>{
  const root=project(t), primary=join(root,'main'),up=join(root,'lib');
  mkdirSync(primary);mkdirSync(up);
  const path=name=>join(primary,name);
  const refs=['edit.bin','lost.txt','keep.txt','outside','secret.key','unrelated'];
  for(const name of refs.filter(s=>s!=='outside'))writeFileSync(path(name),Buffer.from([0,1,2,3]));
  symlinkSync(join(up,'export.txt'),path('outside'));
  writeFileSync(join(up,'export.txt'),'received');
  writeFileSync(join(up,'unassigned.txt'),'unassigned');
  const base=await captureReviewInputs({roots:[primary,up],inputPaths:['lost.txt','outside','secret.key'],
    upstream:[{artifacts:[join(up,'export.txt'),join(root,'other.txt')]}],task:'inspect edit.bin and keep.txt',criteria:[]});
  writeFileSync(path('edit.bin'),Buffer.from([0,1,2,4]));
  unlinkSync(path('lost.txt'));
  mkdirSync(path('extra'));
  const check=await compareReviewInputs(base);
  const observed=new Map(check.records.map(r=>[r.path,r.status]));
  assert.deepEqual(refs.map(name=>observed.get(path(name))),['changed','missing','unchanged','unavailable','unavailable','unchanged']);
  assert.equal(observed.has(join(up,'unassigned.txt')),false);
  assert.equal(observed.get(join(up,'export.txt')),'unchanged');
  assert.equal(observed.get(join(root,'other.txt')),'unavailable');
  assert.equal(check.omitted,0);
  assert.deepEqual(check.topLevelChanges.find(x=>x.root===primary),{root:primary,added:['extra/'],removed:['lost.txt']});
});

test('a later duty order detects same-name edits and removal of previous deliveries',async t=>{
  const root=project(t), ledger=join(root,'ticket-ledger'),other=join(root,'related');
  mkdirSync(ledger);mkdirSync(other);
  const net=join(ledger,'net.json'), saved=join(other,'saved.json'),first='{"floor":3}';
  writeFileSync(net,first);
  writeFileSync(saved,'{}');
  const baseline=await captureReviewInputs({roots:[ledger,other],workRoots:[ledger,other],
    inputPaths:[],task:'REFUND write refund.json',criteria:[]});
  writeFileSync(join(ledger,'refund.json'),'{"floor":6900}');
  const initial=await compareReviewInputs(baseline);
  assert.deepEqual(initial.records.map(r=>[r.path,r.status]),[[net,'unchanged'],[saved,'unchanged']]);
  assert.deepEqual(initial.topLevelChanges[0].added,['refund.json']);
  writeFileSync(net,'{"floor":9}');
  unlinkSync(saved);
  const altered=await compareReviewInputs(baseline);
  assert.deepEqual(altered.records.map(r=>[r.path,r.status]),[[net,'changed'],[saved,'missing']]);
  assert.equal(altered.records[0].before.bytes,altered.records[0].after.bytes);
});

test('explicit and upstream inputs retain priority and unobserved siblings are counted',async t=>{
  const root=project(t),work=join(root,'work'),up=join(root,'up');
  mkdirSync(work);mkdirSync(up);
  for(let i=0;i<30;i++)writeFileSync(join(work,'item-'+i),'input');
  writeFileSync(join(up,'product'),'from upstream');
  const baseline=await captureReviewInputs({roots:[work,up],inputPaths:['item-29'],
    task:'read item-27',criteria:[],upstream:[{artifacts:[join(up,'product')]}]});
  assert.equal(baseline.records.length,24);
  assert.deepEqual(baseline.records.slice(0,3).map(r=>r.path),['item-29','item-27'].map(n=>join(work,n)).concat(join(up,'product')));
  assert.equal(baseline.omitted,7);
});

test('a read-only acceptance command imports two ancestor packages without access to an unrelated sibling',async t=>{
  const root=project(t);
  for(const name of ['calendar','queue','desk','archive'])mkdirSync(join(root,name));
  writeFileSync(join(root,'calendar','index.mjs'),'export const finish = day => day + 2;');
  writeFileSync(join(root,'queue','index.mjs'),"import {finish} from '../calendar/index.mjs'; export const schedule = () => finish(2);");
  writeFileSync(join(root,'desk','index.mjs'),"export {schedule as dashboard} from '../queue/index.mjs';");
  writeFileSync(join(root,'archive','private.txt'),'not assigned');
  const cmd="import {dashboard} from './index.mjs'; import assert from 'node:assert/strict'; import fs from 'node:fs'; assert.equal(dashboard(),4); assert.throws(()=>fs.readFileSync('../archive/private.txt')); console.log('checked')";
  const cwd=join(root,'desk'), context={cwd,mode:'readOnly',signal:new AbortController().signal};
  const args={executable:'node',args:['--input-type=module','-e',cmd]};
  await assert.rejects(execute('run_command',args,{...context,reviewRoots:[cwd,join(root,'queue')]}));
  assert.match(await execute('run_command',args,{...context,reviewRoots:[cwd,join(root,'queue'),join(root,'calendar')]}),/checked/);
});

test('a reviewer can test a replacement policy using a disposable copy of the real module',async t=>{
  const root=project(t);
  writeFileSync(join(root,'policy.json'),'[3]');
  writeFileSync(join(root,'entry.cjs'),"module.exports=require('./policy.json')[0]");
  const args={executable:'node',args:['-e',`
    const fs=require('node:fs'), assert=require('node:assert/strict'),path=require('node:path');
    const scratch=process.env.TMPDIR;
    fs.copyFileSync('./entry.cjs',path.join(scratch,'entry.cjs'));
    fs.writeFileSync(path.join(scratch,'policy.json'),'[12]');
    assert.equal(require(path.join(scratch,'entry.cjs')),12);
    assert.equal(require('./entry.cjs'),3);
    assert.throws(()=>fs.writeFileSync('./policy.json','[]'));
    console.log(scratch);
  `]};
  const path=(await execute('run_command',args,{cwd:root,reviewRoots:[root],mode:'readOnly',signal:new AbortController().signal})).trim();
  assert.ok(path.includes('/sa-review-'));
  assert.equal(existsSync(path),false);
  assert.equal(readFileSync(join(root,'policy.json'),'utf8'),'[3]');
});

for (const scenario of ['reuse','rebuild','original-required']) {
  test('empty workspace recovery runs through independent reinspection: '+scenario,async t=>{
    const cwd=project(t), sibling=project(t), unrelated=project(t), end=Promise.withResolvers();
    t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
    const oldEntry=join(sibling,'entry.txt');
    if (scenario==='reuse') writeFileSync(oldEntry,'previous unique contents');
    const worker={id:'worker',title:'new',cwd,projectId:'games',turns:[]};
    const old={id:'old',cwd:sibling,projectId:'games',turns:[{id:'old-turn',items:[
      {type:'user',text:'需要离线运行'},{name:'write_file',status:'completed',args:{path:'entry.txt'}},
    ]}]};
    const store={state:{threads:{worker,old,elsewhere:{id:'unrelated',cwd:unrelated,projectId:'elsewhere',turns:[]}}},save(){}};
    const session=new Session(store,(type,event)=>{
      if (type==='turn/completed') end.resolve(event);
      assert.notEqual(event.item?.status,'waiting');
    });
    const coordinator=new Coordinator(store,session,{notify(){}});
    t.after(()=>{coordinator.stop();session.stopAll();});
    let round=0, step=0;
    const expected={reuse:'previous unique contents',rebuild:'new offline version','original-required':'supplied original'}[scenario];
    session.sampleTurn=async(_config,{thread})=>{
      if (!step++) {
        const feedback=JSON.parse(thread.turns[0].history.at(-1).content[0].text.split('\n').at(-1));
        assert.equal(feedback.originalRequest,'用户原始目标');
        if (scenario==='original-required') {
          assert.match(feedback.recovery.plan,/跳过/);
        }
        if (scenario==='reuse') return call('read_file',{path:oldEntry});
      }
      if (step===2 && scenario==='reuse') assert.match(thread.turns[0].history.at(-1).results[0].text,/previous unique/);
      if (scenario==='original-required') return answer('原件缺失，无法核验。');
      if (!existsSync(join(cwd,'entry.txt'))) return call('write_file',{path:'entry.txt',content:expected});
      return answer('交付已准备好');
    };
    session.start(worker,'continue project',null,config,{projectStages:stages,dispatchMode:'full',reviewExisting:true,
      originalRequest:'用户原始目标',criteria:[{kind:'inspect',path:'entry.txt',expect:expected}],
      recoverySources:()=>coordinator.recoverySources(worker,worker.turns[0].id),
      routeQuestion:async({sources})=>{
        assert.deepEqual(sources.candidates.map(s=>s.root),[cwd,sibling]);
        assert.deepEqual(sources.candidates[1].entries,scenario==='reuse'?['entry.txt']:[]);
        assert.deepEqual(sources.candidates[1].history[0].paths,['entry.txt']);
        return scenario==='original-required'?{action:'ask',text:'请提供需要核对的原件'}:{action:'answer',text:scenario};
      },
      assessDelivery:(input,signal)=>{
        round++;
        return reviewDelivery(config,{...input,signal},async(_config,{history})=>{
          if (!history.some(h=>h.kind==='results')) return call('read_file',{path:'entry.txt'});
          const record=JSON.parse(history.at(-1).results[0].text);
          const missing=round===1 || scenario==='original-required';
          if (missing) assert.ok(record.failed);
          else assert.ok(!record.failed && record.detail.includes(expected));
          return answer(JSON.stringify({status:missing?'blocked':'pass',summary:missing?'工作目录缺少原文件':'已核验',
            checks:[{met:!missing,evidence:record.id,finding:record.detail}]}));
        });
      }});
    if (scenario==='original-required') {
      assert.equal((await end.promise).status,'failed');
      assert.equal(worker.turns[0].acceptance.phase,'blocked');
      assert.equal(worker.turns[0].userDecisions,undefined);
      assert.equal(existsSync(join(cwd,'entry.txt')),false);
      return;
    }
    assert.equal((await end.promise).status,'completed');
    assert.deepEqual(worker.turns[0].acceptance.rounds.map(r=>r.status),['blocked','pass']);
    assert.equal(worker.turns[0].acceptance.repairs,1);
    assert.equal(readFileSync(join(cwd,'entry.txt'),'utf8'),expected);
  });
}

test('a long solo development turn continues twice, then goes through normal independent acceptance',async t=>{
  const cwd=project(t), worker={id:'long',title:'long',cwd,mode:'full',turns:[]};
  const finished=Promise.withResolvers();
  const session=new Session({save(){}},(method,event)=>{if(method==='turn/completed')finished.resolve(event);});
  let samples=0,reviews=0;
  session.sampleTurn=async()=>{
    samples++;
    return samples<=41 ? call('write_file',{path:'module.mjs',content:'export default '+samples}) : answer('实现完成');
  };
  session.start(worker,'实现并核验交付物',null,config,{projectStages:stages,criteria:[{kind:'test',expect:'41'}],
    assessDelivery:async()=>{
      assert.equal(readFileSync(join(cwd,'module.mjs'),'utf8'),'export default 41');reviews++;
      return {status:'pass',summary:'verified',checks:[],evidence:[]};
    }});
  const outcome=await finished.promise;
  assert.equal(outcome.status,'completed',outcome.error);
  assert.equal(reviews,1);
  const [turn]=worker.turns;
  assert.equal(turn.items.filter(i=>i.name==='continue_development').length,2);
  assert.equal(turn.acceptance.phase,'passed');
});

test('an exhausted remote investigation submits its real state for acceptance instead of dropping the task',async t=>{
  const cwd=project(t),worker={id:'remote-investigation',cwd,title:'remote',mode:'full',turns:[]};
  const done=Promise.withResolvers();let samples=0,reviews=0;
  const session=new Session({save(){}},(name,p)=>{if(name==='turn/completed')done.resolve(p);});
  session.sampleTurn=async()=>{samples++;return call('list_files',{});};
  session.start(worker,'核查部署',null,config,{projectStages:stages,criteria:[{kind:'test',expect:'远程验证'}],
    assessDelivery:async input=>{
      reviews++;assert.match(input.draft,/not a completion claim/);
      return {status:'blocked',summary:'没有远程验证回执',checks:[{met:false,evidence:null,finding:'缺少可核验结果'}],evidence:[]};
    },routeQuestion:async()=>({action:'close_blocked',text:'保留已完成记录，等待可验证的远程访问'})});
  assert.equal((await done.promise).status,'failed');
  assert.equal(samples,24);assert.equal(reviews,1);
  assert.equal(worker.turns[0].acceptance.phase,'blocked');
  assert.equal(worker.turns[0].items.filter(i=>i.name==='review_work_budget').length,1);
});

test('workspace tests can create temporary fixtures and the command cleans them up', async t=>{
  const root=project(t);
  const output=await execute('run_command',{executable:'node',args:['-e',
    "const fs=require('node:fs');const tmp=require('node:os').tmpdir();fs.mkdirSync(tmp+'/fixture');console.log(tmp);"]},
    {cwd:root,mode:'workspace',approve:async()=>true,signal:new AbortController().signal});
  assert.ok(output.trim().includes('/sa-command-'));
  assert.equal(existsSync(output.trim()),false);
});

test('read-only local service verification can restart its child and read a config example', {skip:process.platform!=='darwin'},async t=>{
  const cwd=project(t);
  writeFileSync(join(cwd,'.env.example'),'PORT=0');
  writeFileSync(join(cwd,'.env'),'private');
  const ctx={cwd,mode:'readOnly',reviewRoots:[cwd],signal:AbortSignal.timeout(15000)};
  const run=(executable,args,localHttp)=>execute('run_command',{executable,args},{...ctx,reviewLocalHttp:localHttp});
  const script=`const fs=require('node:fs'),assert=require('node:assert/strict'),http=require('node:http');
    assert.equal(fs.readFileSync('.env.example','utf8'),'PORT=0');
    assert.throws(()=>fs.readFileSync('.env'));
    assert.throws(()=>fs.writeFileSync('output.txt','x'));
    const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},5000)']);
    child.kill();
    const server=http.createServer((_,res)=>res.end('ok'));
    server.listen(0,'127.0.0.1',async()=>{assert.equal(await (await fetch('http://127.0.0.1:'+server.address().port)).text(),'ok');server.close();});`;
  assert.match(await run('npm',['--version'],true),/\d+\.\d+/);
  await run('node',['-e',script],true);
  await assert.rejects(run('node',['-e',"require('node:net').createServer().listen(0,'127.0.0.1')"],false),/EPERM|permission denied/i);
});

test('directory inspection accepts a real file read in the requested project and rejects a sibling with the same prefix',async t=>{
  const root=project(t);
  for(const name of ['desk','desk-archive']){
    mkdirSync(join(root,name));
    writeFileSync(join(root,name,'index.mjs'),'export default 42;');
  }
  const verdict=evidence=>answer(JSON.stringify({status:'pass',summary:'已检查接口',checks:[{evidence,finding:'读取当前实现'}]}));
  const steps=[call('read_file',{path:'desk-archive/index.mjs'}),verdict(1),
    call('read_file',{path:'desk/index.mjs'}),verdict(2)];
  const result=await reviewDelivery(config,{wholeGoal:true,task:'检查 desk 项目的实现',
    criteria:[{kind:'inspect',path:join(root,'desk'),expect:'实现导出'}],roots:[root],files:[],
    signal:new AbortController().signal},async()=>{assert.ok(steps.length,'insufficient directory evidence');return steps.shift();});
  assert.equal(steps.length,0);
  assert.equal(result.checks[0].evidence,2);
});

test('confirmation receipts identify the human answer and cannot pass an executable behavior criterion',async()=>{
  const items=[
    {type:'tool',name:'ask_user',id:'advisor',status:'completed',questionRoute:'advisor',text:'restrict'},
    {type:'tool',name:'ask_user',id:'waiting',status:'waiting',questionRoute:'human',text:''},
    {type:'tool',name:'ask_user',id:'human',status:'completed',questionRoute:'human',args:{question:'what policy?'},forwardedQuestion:'cascade or restrict?',text:'cascade',finishedAt:999},
  ];
  const legacy=confirmedDecisions('exhibit',{id:'one',items});
  assert.deepEqual(legacy,[{threadId:'exhibit',turnId:'one',itemId:'human',question:'cascade or restrict?',answer:'cascade',answeredAt:999}]);
  const saved={requestId:'r',itemId:'human',question:'cascade or restrict?',answer:'cascade',answeredAt:888};
  const userDecisions=confirmedDecisions('exhibit',{id:'two',items,userDecisions:[saved]});
  assert.deepEqual(userDecisions,[{threadId:'exhibit',turnId:'two',...saved}]);
  let attempts=0;
  const verdict=await reviewDelivery(config,{task:'确认政策并验收程序',criteria:[{kind:'answer',expect:'人类选择'},{kind:'test',expect:'程序行为'}],
    roots:[process.cwd()],draft:'restrict',files:['index.mjs'],userDecisions,signal:new AbortController().signal},async(_config,{history})=>{
    assert.deepEqual(JSON.parse(history[0].content[0].text).confirmedUserDecisions,{evidence:1,records:userDecisions});
    const valid=++attempts>1;
    return answer(JSON.stringify({status:valid?'blocked':'pass',summary:'确认真实选择',checks:[
      {met:true,evidence:1,finding:'cascade'},{met:!valid,evidence:valid?null:1,finding:'需要执行测试'}]}));
  });
  assert.equal(attempts,2);
  assert.equal(verdict.status,'blocked');
  assert.equal(verdict.evidence[1].tool,'confirmed_user_decisions');
});

test('the last evidence call can still produce a validated verdict after the tool budget ends',async t=>{
  const root=project(t);
  writeFileSync(join(root,'value.txt'),'delivered');
  let rounds=0;
  const verdict=await reviewDelivery(config,{task:'inspect value',criteria:[{kind:'inspect',path:'value.txt',expect:'实际交付'}],
    roots:[root],files:['value.txt'],signal:new AbortController().signal},async(_config,{tools})=>{
    if(++rounds<=10)return call('read_file',{path:'value.txt'});
    assert.equal(tools.length,0);
    return answer(JSON.stringify({status:'pass',summary:'已核实',checks:[{met:true,evidence:10,finding:'实际读取已交付文件'}]}));
  });
  assert.equal(rounds,11);
  assert.equal(verdict.evidence[10].tool,'read_file');
  assert.equal(verdict.status,'pass');
});

test('a protected workspace has independently citable inspection evidence outside the worker roots',async()=>{
  const inputComparison=[{projectId:'north',root:'/north/release',capturedAt:5,
    records:[{path:'/north/release/manifest',status:'unchanged'}],omitted:0,topLevelChanges:[{root:'/north/release',added:[],removed:[]}]}];
  const verdict=await reviewDelivery(config,{task:'only change south',wholeGoal:true,criteria:[{kind:'inspect',path:'/north/release',expect:'preserve north'}],
    roots:['/south/release'],files:[],inputComparison,signal:new AbortController().signal},async(_,{history})=>{
    const data=JSON.parse(history[0].content[0].text);
    assert.deepEqual(data.preservedProjects,[{id:1,projectId:'north',root:'/north/release'}]);
    return answer(JSON.stringify({status:'pass',summary:'已核对所列文件',checks:[{evidence:1,finding:'目录与已记录文件一致'}]}));
  });
  assert.equal(verdict.evidence[1].tool,'compare_preserved_project');
});

test('explicit layout acceptance detects an extra handoff even after a prose pass and rechecks corrected files live',async t=>{
  const root=project(t);
  writeFileSync(join(root,'index.mjs'),'export {}');
  const criteria=acceptancePlan([{kind:'layout',expect:'保留原项目文件结构'}]);
  const baseline=await captureReviewInputs({roots:[root],task:'preserve layout',inputPaths:[],criteria});
  writeFileSync(join(root,'HANDOFF.md'),'report');
  const comparison=await compareReviewInputs(baseline);
  const ask=async()=>answer(JSON.stringify({status:'pass',summary:'complete',checks:[{met:true,evidence:0,finding:'report delivered'}]}));
  const base={task:'preserve layout',criteria,roots:[root],files:['index.mjs'],signal:new AbortController().signal};
  const local=await reviewDelivery(config,{...base,inputComparison:comparison},ask);
  assert.equal(local.status,'revise');assert.match(local.checks[0].finding,/HANDOFF/);
  const whole={...base,wholeGoal:true,criteria:[{...criteria[0],threadId:'worker'}],executionTrace:[{threadId:'worker',projectRoot:root}],
    inputComparison:[{threadId:'worker',initialListing:baseline.listings,...comparison}]};
  assert.equal((await reviewDelivery(config,whole,ask)).status,'revise');
  unlinkSync(join(root,'HANDOFF.md'));
  const repaired=await reviewDelivery(config,whole,ask);
  assert.equal(repaired.status,'pass');assert.equal(repaired.evidence[repaired.checks[0].evidence].tool,'compare_project_layout');
});

test('a verified external blocker can close on the first supervisor decision without a repair loop',async t=>{
  const cwd=project(t),worker={id:'w',title:'检查原件',cwd,turns:[]};
  const end=Promise.withResolvers();
  const session=new Session({save(){}},(event,p)=>{if(event==='turn/completed')end.resolve(p);});
  let reviews=0;
  session.sampleTurn=async()=>{throw Error('unexpected second attempt');};
  session.start(worker,'检查原件',null,config,{projectStages:stages,dispatchMode:'full',reviewExisting:true,
    criteria:[{kind:'inspect',expect:'核对原件'}],recoverySources:async()=>({candidates:[]}),
    assessDelivery:async()=>{reviews++;return {status:'blocked',summary:'缺少原件',checks:[{met:false}],evidence:[]};},
    routeQuestion:async input=>{assert.equal(input.blockedReview,true);return {action:'close_blocked',text:'已核对目录，缺少原件。'};}});
  const result=await end.promise;
  assert.equal(result.status,'failed');
  assert.equal(result.error,'已核对目录，缺少原件。');
  assert.equal(reviews,1);
  assert.equal(worker.turns[0].acceptance.repairs,0);
});

test('acceptance can count a one-time publish receipt without replaying it or exposing command arguments',async t=>{
  const {commandReceipts}=await import('../src/delivery-review.js');
  const commands=commandReceipts({items:[
    {id:'publish',name:'run_command',args:{executable:'node',args:['publish.cjs']},status:'completed',finishedAt:123},
    {id:'inspect',name:'run_command',args:{executable:'node',args:['-e','private-body','private-value']},text:'private output',status:'completed'},
  ]});
  assert.equal(commands.total,2);
  assert.equal(commands.records[0].script,'publish.cjs');
  assert.doesNotMatch(JSON.stringify(commands),/private/);
  const root=project(t);
  for (const wholeGoal of [false,true]) {
    const job={threadId:'worker',turnId:'turn',commands};
    const verdict=await reviewDelivery(config,{wholeGoal,task:'确认已执行一次发布',criteria:[{kind:'answer',expect:'一次'}],
      executionTrace:wholeGoal?[job]:job,roots:[root],draft:'已发布',files:[],signal:new AbortController().signal},
      async(_config,{history})=>{
        const payload=JSON.parse(history[0].content[0].text);
        const [record]=payload.commandEvidence;
        assert.equal(record.commands.records.filter(row=>row.script==='publish.cjs').length,1);
        return answer(JSON.stringify({status:'pass',summary:'发布一次',checks:[{met:true,evidence:record.id,finding:'有一次已完成回执'}]}));
      });
    assert.equal(verdict.status,'pass');
    assert.equal(verdict.evidence[verdict.checks[0].evidence].tool,'inspect_command_receipts');
  }
});

test('a directory history check accepts its own command receipt while file checks need independent evidence',async t=>{
  const root=project(t),file=join(root,'release.json');
  writeFileSync(file,'{}');
  const trace={threadId:'w',turnId:'run',projectRoot:root,commands:{total:1,records:[{executable:'node',script:'publish.cjs',status:'completed'}]}};
  const criteria=[{kind:'inspect',expect:'项目内仅发布一次',threadId:'w',path:root},{kind:'execution',expect:'发布回执',threadId:'w'},
    {kind:'inspect',expect:'内容是 {}',path:file,threadId:'w'}];
  let step=0;
  const result=await reviewDelivery(config,{wholeGoal:true,criteria,task:'部署',roots:[root],files:[file],executionTrace:[trace],
    signal:new AbortController().signal},async()=>{
    step++;
    if(step===2)return call('read_file',{path:file});
    return answer(JSON.stringify({status:'pass',summary:'已核验',checks:criteria.map((_,i)=>({met:true,
      finding:'已核验',evidence:i===2 && step>2?2:1}))}));
  });
  assert.equal(step,3);
  assert.equal(result.status,'pass');
});

test('worker and goal reviewers can cite scoped, timestamped service checks from a saved turn',async()=>{
  const {serviceObservations}=await import('../src/service-observations.js');
  const make=(name,args,data)=>({type:'tool',id:name,name,args,status:'completed',finishedAt:1234,text:JSON.stringify(data)});
  const url='https://example.test/status?secret=sensitive';
  const items=[
    make('http_request',{url},{url,status:200,body:JSON.stringify({success:true,data:{version:'v1.2',token:'sensitive'}})}),
    make('browser',{action:'snapshot'},{address:'https://example.test/login',controls:[{tag:'input',name:'password',value:'sensitive'}]}),
    make('ssh_login',{host:'example.test'},{session_id:'ss',status:'running'}),
    make('write_stdin',{session_id:'ss',chars:'sensitive'},{status:'exited',output:'Running=true Status=running RestartPolicy=always Token=sensitive'}),
    make('write_stdin',{session_id:'different'},{output:'Running=false'}),
  ];
  const records=serviceObservations({items});
  assert.equal(records.length,3);
  assert.doesNotMatch(JSON.stringify(records),/sensitive|Running=false/);
  assert.deepEqual(records[2].containerState,['Running=true','Status=running','RestartPolicy=always']);
  assert.equal(records[0].version,'v1.2');
  assert.equal(records[0].at,1234);
  const trace={threadId:'worker',turnId:'actual',serviceObservations:records};
  for (const wholeGoal of [false,true]) {
    const result=await reviewDelivery(config,{wholeGoal,executionTrace:wholeGoal?[trace]:trace,
      task:'核对已有部署',criteria:[{kind:'test',expect:'接口和容器运行',threadId:'worker'}],roots:['/tmp'],draft:'已检查',files:[],
      signal:AbortSignal.timeout(2000)},async(_config,{history})=>{
      const input=JSON.parse(history[0].content[0].text);
      const receipt=input.serviceEvidence[0];
      assert.equal(receipt.turnId,'actual');
      return answer(JSON.stringify({status:'pass',summary:'已核实',checks:[{evidence:receipt.id,finding:'HTTP 200 及运行状态已核实'}]}));
    });
    assert.equal(result.status,'pass');
    assert.equal(result.evidence[result.checks[0].evidence].tool,'inspect_service_observations');
  }
  const failure=serviceObservations({items:[{...items[0],status:'failed',text:'sensitive'}]});
  assert.deepEqual(failure[0],{tool:'http_request',itemId:'http_request',at:1234,url:'https://example.test/status',outcome:'request failed'});
});
