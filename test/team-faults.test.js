import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Session } from '../src/session.js';
import { sample } from '../src/providers.js';

const stream = 'data: {"choices":[{"delta":{"content":"verified"}}]}\n\ndata: [DONE]\n\n';
async function endpoint(t, reply) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    reply(JSON.parse(body), res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { provider: 'compatible', model: 'fixture', auth: 'none', baseUrl: 'http://127.0.0.1:' + server.address().port };
}

function sampleOnce(config, signal, onText = () => {}) {
  return sample(config, { instructions: 'check', history: [], tools: [], signal, onText });
}
function reject(res, status, after = '0') {
  res.writeHead(status, { 'retry-after': after });
  res.end('temporary fixture failure');
}
function success(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(stream);
}

test('a child recovers from one HTTP 429 and its dependent receives its report', async t => {
  const attempts = [];
  const config = await endpoint(t, (body, res) => {
    const goal = JSON.parse(body.messages.at(-1).content[0].text);
    attempts.push(goal.assignment);
    if (attempts.length === 1) return reject(res, 429);
    if (goal.assignment === 'verify' && goal.reports[0]?.report !== 'verified') return reject(res, 400);
    success(res);
  });
  const session = new Session({ save() {} }, () => {});
  const result = await session.delegate({
    args: {tasks: [{key:'read',role:'source',task:'read'},{key:'check',role:'reviewer',task:'verify',depends_on:['read']}]},
    state: { agentsStarted:0, turn:{items:[{text:'核验项目'}]} }, config, thread:{cwd:process.cwd()},
    item:{}, post() {}, instructions:'test', signal:new AbortController().signal,
  });
  assert.deepEqual(JSON.parse(result).map(r => r.status), ['completed','completed']);
  assert.deepEqual(attempts, ['read','read','verify']);
});

for (const [status, expected] of [[401,1],[429,5],[503,5]]) {
  test('HTTP ' + status + ' stops after ' + expected + ' request(s)', async t => {
    let attempts = 0;
    const config = await endpoint(t, (_, res) => { attempts++; reject(res, status); });
    await assert.rejects(sampleOnce(config, AbortSignal.timeout(5000)), new RegExp('HTTP ' + status));
    assert.equal(attempts, expected);
  });
}
test('a provider cooldown outliving the deadline is surfaced without polling early', async t => {
  let attempts = 0;
  const config = await endpoint(t, (_, res) => { attempts++; reject(res, 429, '120'); });
  await assert.rejects(sampleOnce(config, AbortSignal.timeout(180)), /HTTP 429/);
  assert.equal(attempts, 1);
});
test('cancelling a rate-limited request interrupts backoff without a second request', async t => {
  let attempts = 0;
  const controller = new AbortController();
  const config = await endpoint(t, (_, res) => {
    attempts++; reject(res, 429, '3'); setTimeout(() => controller.abort(), 70);
  });
  await assert.rejects(sampleOnce(config, controller.signal), { name:'AbortError' });
  assert.equal(attempts, 1);
});
test('a disconnected stream retries once when it produced no partial output', async t => {
  let attempts = 0, text = '';
  const config = await endpoint(t, (_, res) => {
    if (++attempts === 1) {
      res.writeHead(200, { 'content-type':'text/event-stream' });
      return res.end();
    }
    success(res);
  });
  assert.equal((await sampleOnce(config, AbortSignal.timeout(5000), chunk => { text += chunk; })).text, 'verified');
  assert.equal(text, 'verified');
  assert.equal(attempts, 2);
});

test('a pre-response connection reset retries once without duplicating output', async t => {
  let attempts = 0, text = '';
  const config = await endpoint(t, (_, res) => {
    if (++attempts === 1) return res.socket.destroy();
    success(res);
  });
  assert.equal((await sampleOnce(config, AbortSignal.timeout(5000), chunk => { text += chunk; })).text, 'verified');
  assert.equal(text, 'verified');
  assert.equal(attempts, 2);
});

test('a persistent connection reset is bounded to four retries', async t => {
  let attempts = 0;
  const config = await endpoint(t, (_, res) => { attempts++; res.socket.destroy(); });
  await assert.rejects(sampleOnce(config, AbortSignal.timeout(10000)), /模型接口连接失败/);
  assert.equal(attempts, 5);
});

test('a child recovers from two 503s and unblocks its dependent', async t => {
  let attempts = 0;
  const config = await endpoint(t, (_, res) => {
    if (++attempts <= 2) return reject(res, 503);
    success(res);
  });
  const session = new Session({ save() {} }, () => {});
  const result = JSON.parse(await session.delegate({
    args: {tasks: [{key:'read',role:'source',task:'read'},
      {key:'verify',role:'reviewer',task:'verify',depends_on:['read']}]},
    state: {agentsStarted:0, turn:{items:[{text:'multi-stage check'}]}}, config,
    thread:{cwd:process.cwd()}, item:{}, post() {}, instructions:'test', signal:new AbortController().signal,
  }));
  assert.deepEqual(result.map(entry => entry.status), ['completed','completed']);
  assert.equal(result[0].retries, 2);
  assert.equal(result[1].retries ?? 0, 0);
  assert.equal(attempts, 4);
});

test('a cancelled child stops promptly during a provider cooldown', async t => {
  let requests=0;
  const started=Promise.withResolvers(), controller=new AbortController();
  const config=await endpoint(t,(_,res)=>{requests++;reject(res,429,'120');});
  const session=new Session({save(){}},()=>{}), item={};
  const work=session.delegate({args:{tasks:[{key:'read',role:'source',task:'read'}]},
    state:{agentsStarted:0,turn:{items:[{text:'check'}]}},config,thread:{cwd:process.cwd()},item,
    post(){if(item.agents?.[0].retries) started.resolve();},instructions:'',signal:controller.signal});
  await started.promise;
  controller.abort();
  await assert.rejects(work,{name:'AbortError'});
  assert.equal(requests,1);
  assert.equal(item.agents[0].retries,1);
});

test('a child that already wrote a file is never replayed after a later model error', async t => {
  const session = new Session({save() {}}, () => {});
  const cwd = await realpath(await mkdtemp(join(tmpdir(),'agent-write-retry-')));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  const item = {}, history = [];
  const config = await endpoint(t, (body, res) => {
    history.push(body.messages.at(-1).role);
    if (history.length > 1) return reject(res, 503);
    const call = {index:0,id:'file-call',function:{name:'write_file',
      arguments:JSON.stringify({path:'owned/result.json',content:'{"ok":true}'})}};
    const event = {choices:[{delta:{tool_calls:[call]},finish_reason:'tool_calls'}]};
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n');
  });
  const reports = JSON.parse(await session.delegate({args:{tasks:[
    {key:'writer',role:'writer',task:'create result',write_directory:'owned'},
    {key:'consumer',role:'consumer',task:'check result',depends_on:['writer']},
  ]},state:{agentsStarted:0,turn:{items:[{text:'write then verify'}]}},config,
  thread:{cwd},item,post(){},instructions:'',signal:AbortSignal.timeout(5000),writable:true}));
  assert.deepEqual(history, ['user','tool','tool','tool','tool','tool']);
  assert.equal(await readFile(join(cwd,'owned/result.json'),'utf8'), '{"ok":true}');
  assert.deepEqual(item.agents[0].entries.filter(e=>e.name === 'write_file').map(e=>e.status), ['completed']);
  assert.deepEqual(reports.map(report=>[report.status,report.retries ?? 0]), [['failed',4],['skipped',0]]);
  assert.equal(reports[1].blocked_by, 'writer');
});

test('overlapping dependency failures stay isolated while an eight-node graph drains', async t => {
  const session = new Session({save() {}}, () => {});
  const active = {count:0, maximum:0}, attempts = new Map();
  const config = await endpoint(t, (body, res) => {
    const {assignment} = JSON.parse(body.messages.at(-1).content[0].text);
    attempts.set(assignment, (attempts.get(assignment) ?? 0) + 1);
    active.count++;
    active.maximum = Math.max(active.maximum, active.count);
    setTimeout(() => {
      active.count--;
      if (assignment === 'parse east') reject(res, 503);
      else success(res);
    }, 25);
  });
  const tasks = [
    {key:'intake-a',role:'intake',task:'parse east'},
    {key:'normalize-a',role:'normalize',task:'normalize east',depends_on:['intake-a']},
    {key:'report-a',role:'report',task:'east report',depends_on:['normalize-a']},
    {key:'intake-b',role:'intake',task:'parse west'},
    {key:'intake-c',role:'intake',task:'parse north'},
    {key:'normalize-c',role:'normalize',task:'normalize north',depends_on:['intake-c']},
    {key:'join',role:'join',task:'combine east and west',depends_on:['intake-a','intake-b']},
    {key:'independent',role:'report',task:'independent audit'},
  ];
  const reports = JSON.parse(await session.delegate({args:{tasks},state:{agentsStarted:0,turn:{items:[{text:'stress graph'}]}},
    config,thread:{cwd:process.cwd()},item:{},post(){},instructions:'',signal:AbortSignal.timeout(5000)}));
  assert.ok(active.maximum >= 2 && active.maximum <= 4);
  assert.deepEqual(Object.fromEntries(attempts), {'parse east':5,'parse west':1,'parse north':1,'independent audit':1,'normalize north':1});
  assert.deepEqual(reports.map(({key,status,blocked_by})=>[key,status,blocked_by]), [
    ['intake-a','failed',undefined], ['normalize-a','skipped','intake-a'], ['report-a','skipped','normalize-a'],
    ['intake-b','completed',undefined], ['intake-c','completed',undefined], ['normalize-c','completed',undefined],
    ['join','skipped','intake-a'], ['independent','completed',undefined],
  ]);
});

test('interrupted stream never replays partial model output', async t => {
  let attempts = 0, text = '';
  const config = await endpoint(t, (_, res) => {
    attempts++;
    res.writeHead(200, { 'content-type':'text/event-stream' });
    res.end(stream.split('data: [DONE]')[0]);
  });
  await assert.rejects(sampleOnce(config, AbortSignal.timeout(5000), d => { text += d; }), /中断/);
  assert.equal(text, 'verified');
  assert.equal(attempts, 1);
});

test('a dispatched worker resumes an interrupted tool proposal from its committed write', async t => {
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'sa-worker-stream-')));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const requests=[];
  const config=await endpoint(t,(body,res)=>{
    requests.push(body.messages);
    if (requests.length===3) return success(res);
    res.writeHead(200,{'content-type':'text/event-stream','retry-after':'0'});
    const first=requests.length===1;
    const call={index:0,id:first?'committed':'abandoned',function:{name:'write_file',
      arguments:JSON.stringify({path:first?'answer.txt':'extra.txt',content:'ready'})}};
    const delta={tool_calls:[call],...(!first && {reasoning_content:'pending draft',content:'uncommitted'})};
    res.write('data: '+JSON.stringify({choices:[{delta,...(first && {finish_reason:'tool_calls'})}]})+'\n\n');
    if (first) res.end('data: [DONE]\n\n');
    else setTimeout(()=>res.destroy(),25);
  });
  const originalFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,options)=>String(url).endsWith('/models')?Response.json({data:[]}):originalFetch(url,options));
  const thread={id:'worker',cwd,title:'worker',mode:'workspace',turns:[]}, done=Promise.withResolvers();
  const session=new Session({save(){}},(type,event)=>{if(type==='turn/completed')done.resolve(event);});
  session.start(thread,'write one file',null,config,{dispatchMode:'full',
    projectStages:[{name:'write',seconds:40,risk:'delivery'}],criteria:[{kind:'answer',expect:'done'}],
    assessDelivery:async()=>({status:'pass',summary:'ok',checks:[],evidence:[]})});
  const event=await done.promise;
  assert.equal(event.status,'completed',event.error);
  assert.equal(requests.length,3);
  assert.deepEqual(requests[1],requests[2]);
  const items=thread.turns[0].items;
  assert.deepEqual(items.filter(i=>i.name==='write_file').map(i=>i.args.path),['answer.txt']);
  assert.equal(await readFile(join(cwd,'answer.txt'),'utf8'),'ready');
  await assert.rejects(readFile(join(cwd,'extra.txt')),{code:'ENOENT'});
  assert.deepEqual(items.filter(i=>i.type==='assistant').map(i=>i.text),['verified']);
  assert.equal(items.some(i=>i.text==='pending draft'),false);
  assert.equal(items.filter(i=>i.name==='resume_request').length,1);
});

for (const phase of ['empty','partial','finished']) {
  test('a socket reset in the ' + phase + ' response phase respects delivery state', async t => {
    let requests = 0, text = '';
    const config = await endpoint(t, (_, res) => {
      if (++requests > 1) return success(res);
      res.writeHead(200, {'content-type':'text/event-stream','retry-after':'0'});
      const choices = [{delta:{content:'once'}, ...(phase === 'finished' && {finish_reason:'stop'})}];
      res.write(phase === 'empty' ? ': ping\n\n' : 'data: '+JSON.stringify({choices})+'\n\n');
      setTimeout(() => res.destroy(), 50);
    });
    const reply = sampleOnce(config, AbortSignal.timeout(5000), chunk => { text += chunk; });
    if (phase === 'partial') await assert.rejects(reply);
    else assert.equal((await reply).text, phase === 'empty' ? 'verified' : 'once');
    assert.equal(text, phase === 'empty' ? 'verified' : 'once');
    assert.equal(requests, phase === 'empty' ? 2 : 1);
  });
}

for (const partial of [false, true]) {
  test('stream rate limit ' + (partial ? 'preserves partial output without replay' : 'before any output retries once'), async t => {
    let attempts = 0, text = '';
    const config = await endpoint(t, (_, res) => {
      if (++attempts > 1) return success(res);
      res.writeHead(200, {'content-type':'text/event-stream', 'retry-after':'0'});
      if (partial) res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      res.end('data: {"error":{"message":"Rate limit exceeded"}}\n\n');
    });
    const reply = sampleOnce(config, AbortSignal.timeout(5000), chunk => { text += chunk; });
    if (partial) {
      await assert.rejects(reply, /Rate limit/);
      assert.equal(text, 'partial');
      assert.equal(attempts, 1);
    } else {
      assert.equal((await reply).text, 'verified');
      assert.equal(attempts, 2);
    }
  });
}

function controlRequestDeadline(t) {
  const schedule=globalThis.setTimeout;
  let expire;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if (ms===180_000 || ms===600_000) expire=fn;
    return schedule(fn,ms,...args);
  });
  return ()=>expire();
}

test('a timed-out writer resumes after its committed tool receipt and releases its dependent', async t=>{
  const expire=controlRequestDeadline(t);
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'sa-checkpoint-')));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const history=[];
  const config=await endpoint(t,(body,res)=>{
    history.push(body.messages.at(-1));
    if (history.length===1) {
      const call={index:0,id:'once',function:{name:'write_file',arguments:JSON.stringify({path:'backend/api.txt',content:'ready'})}};
      res.writeHead(200,{'content-type':'text/event-stream'});
      return res.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[call]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');
    }
    if (history.length===2) {
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('data: {"choices":[{"delta":{"content":"unfinished"}}]}\n\n');
      return setTimeout(expire,25);
    }
    success(res);
  });
  const session=new Session({save(){}},()=>{}), item={};
  const result=JSON.parse(await session.delegate({args:{tasks:[
    {key:'backend',role:'backend',task:'create file',write_directory:'backend'},
    {key:'portal',role:'portal',task:'verify',depends_on:['backend']}]},
    state:{agentsStarted:0,turn:{items:[{text:'deliver'}]}},config,thread:{cwd},item,
    post(){},instructions:'test',signal:AbortSignal.timeout(5000),writable:true}));
  assert.deepEqual(history.map(m=>m.role),['user','tool','tool','user']);
  assert.deepEqual(history[1],history[2]);
  assert.deepEqual(result.map(r=>r.status),['completed','completed']);
  assert.deepEqual(item.agents[0].entries.filter(e=>e.type==='tool').map(e=>e.name),['write_file','resume_request']);
  assert.equal(await readFile(join(cwd,'backend/api.txt'),'utf8'),'ready');
  assert.equal(result[0].report,'verified');
});

for (const outcome of ['recovered','timeout','cancelled']) {
  test('foreground model timeout recovery: '+outcome,async t=>{
    const expire=controlRequestDeadline(t);
    let count=0,session;
    const config=await endpoint(t,(_body,res)=>{
      count++;
      if (count===2 && outcome==='recovered') return success(res);
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('data: {"choices":[{"delta":{"content":"unfinished"}}]}\n\n');
      setTimeout(outcome==='cancelled'?()=>session.stop('main'):expire,25);
    });
    // Session startup also queries the provider's model list.
    const originalFetch=globalThis.fetch;
    t.mock.method(globalThis,'fetch',(url,options)=>String(url).endsWith('/models')?Response.json({data:[]}):originalFetch(url,options));
    const thread={id:'main',cwd:process.cwd(),title:'main',mode:'readOnly',turns:[]},done=Promise.withResolvers();
    session=new Session({save(){}},(type,event)=>{if(type==='turn/completed')done.resolve(event);});
    session.start(thread,'test timeout',null,config);
    const event=await done.promise;
    const turn=thread.turns[0];
    assert.equal(count,outcome==='cancelled'?1:outcome==='recovered'?2:5);
    assert.equal(turn.items.filter(i=>i.name==='resume_request').length,outcome==='cancelled'?0:outcome==='recovered'?1:4);
    if (outcome==='recovered') {
      assert.equal(event.status,'completed');
      assert.deepEqual(turn.items.filter(i=>i.type==='assistant').map(i=>i.text),['verified']);
    } else if (outcome==='cancelled') assert.equal(event.status,'interrupted');
    else { assert.equal(event.status,'failed');assert.match(event.error,/分钟没有返回新进展/); }
  });
}

for(const outcome of ['pass','revise']){
  test('exhausted idle retries after a write lead to a real file verdict: '+outcome,async t=>{
    const expire=controlRequestDeadline(t);
    const cwd=await realpath(await mkdtemp(join(tmpdir(),'sa-orphan-write-')));
    t.after(()=>rm(cwd,{recursive:true,force:true}));
    let requests=0, reviews=0;
    const config=await endpoint(t,(_body,res)=>{
      requests++;
      if(requests===1 || requests===7){
        const value=requests===1 && outcome==='revise'?'incomplete':'ready';
        const call={index:0,id:'write-'+requests,function:{name:'write_file',arguments:JSON.stringify({path:'answer.txt',content:value})}};
        res.writeHead(200,{'content-type':'text/event-stream'});
        return res.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[call]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');
      }
      if(requests>=2 && requests<=6){
        res.writeHead(200,{'content-type':'text/event-stream'});res.write(': waiting\n\n');
        return setTimeout(expire,10);
      }
      success(res);
    });
    const nativeFetch=globalThis.fetch;
    t.mock.method(globalThis,'fetch',(url,options)=>String(url).endsWith('/models')?Response.json({data:[]}):nativeFetch(url,options));
    const thread={id:'desk',cwd,title:'desk',mode:'workspace',turns:[]};
    const done=Promise.withResolvers();
    const session=new Session({save(){}},(method,e)=>{if(method==='turn/completed')done.resolve(e);});
    session.start(thread,'write the verified result',null,config,{dispatchMode:'full',projectStages:[{name:'build',seconds:30,risk:'timeout'}],
      criteria:[{kind:'inspect',expect:'file contains ready'}],assessDelivery:async(input)=>{
        const value=await readFile(join(cwd,'answer.txt'),'utf8');
        if(++reviews===1) assert.match(input.draft,/timed out/);
        return {status:value==='ready'?'pass':'revise',summary:value==='ready'?'验收已通过':'补齐内容',
          checks:[{met:value==='ready',finding:value}],evidence:[]};
      }});
    const event=await done.promise;
    assert.equal(event.status,'completed',event.error);
    const turn=thread.turns[0], items=turn.items;
    assert.equal(items.filter(i=>i.name==='review_interrupted_work').length,1);
    assert.equal(items.filter(i=>i.name==='write_file').length,outcome==='pass'?1:2);
    assert.deepEqual(turn.acceptance.rounds.map(r=>r.status),outcome==='pass'?['pass']:['revise','pass']);
    if(outcome==='pass') assert.equal(items.at(-1).text,'验收已通过');
  });
}

for (const outcome of ['recovered','exhausted','cancelled']) {
  test('answer review deadline retries only the saved draft: '+outcome,async t=>{
    const nativeTimeout=AbortSignal.timeout;
    let deadline;
    t.mock.method(AbortSignal,'timeout',ms=>{
      if(ms!==90000)return nativeTimeout(ms);
      deadline=new AbortController();
      return deadline.signal;
    });
    t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
    const done=Promise.withResolvers();
    const session=new Session({save(){}},(name,event)=>{if(name==='turn/completed')done.resolve(event);});
    let drafts=0,checks=0;
    t.mock.method(session,'sampleTurn',async()=>{
      drafts++;
      return {kind:'assistant',text:'fixture answer',calls:[]};
    });
    const thread={id:'main',title:'main',mode:'readOnly',turns:[]};
    const config={provider:'compatible',auth:'none',baseUrl:'http://fixture.invalid',model:'test'};
    session.start(thread,'review fixture',null,config,{coordinator:{tools:[],instructions:'',reviewAnswer(_turn,draft,signal){
      checks++;
      assert.equal(draft,'fixture answer');
      if(checks===2 && outcome==='recovered')return {pass:true,finding:'ok'};
      if(outcome==='cancelled')session.stop(thread.id);
      else deadline.abort(new DOMException('timed out','TimeoutError'));
      signal.throwIfAborted();
    }}});
    const event=await done.promise;
    assert.equal(drafts,1);
    assert.equal(checks,outcome==='cancelled'?1:2);
    assert.equal(event.status,{cancelled:'interrupted',recovered:'completed',exhausted:'failed'}[outcome]);
    if(outcome==='exhausted')assert.match(event.error,/答复复核连续两次超时/);
  });
}
test('an unclassified fetch connection failure retries before accepting a reply',async t=>{
  let requests=0;
  t.mock.method(globalThis,'fetch',async()=>{
    if(++requests===1)throw new TypeError('fetch failed');
    return new Response(stream,{headers:{'content-type':'text/event-stream'}});
  });
  const config={provider:'compatible',auth:'none',baseUrl:'http://fixture.invalid',model:'test'};
  assert.equal((await sampleOnce(config,AbortSignal.timeout(5000))).text,'verified');
  assert.equal(requests,2);
});

test('a reviewed worker recovers two connection resets after a write without replaying it',async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'sa-reset-after-write-')));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  let requests=0,reviews=0;
  const config=await endpoint(t,(body,res)=>{
    requests++;
    if(requests===1){
      const call={index:0,id:'write-once',function:{name:'write_file',arguments:JSON.stringify({path:'result.txt',content:'committed'})}};
      res.writeHead(200,{'content-type':'text/event-stream'});
      return res.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[call]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');
    }
    assert.ok(body.messages.some(m=>m.role==='tool' && m.tool_call_id==='write-once'));
    if(requests<=3)return res.socket.destroy();
    success(res);
  });
  const nativeFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,options)=>String(url).endsWith('/models')?Response.json({data:[]}):nativeFetch(url,options));
  const thread={id:'worker',cwd,title:'worker',mode:'workspace',turns:[]};
  const done=Promise.withResolvers();
  const session=new Session({save(){}},(method,event)=>{if(method==='turn/completed')done.resolve(event);});
  session.start(thread,'write and verify',null,config,{dispatchMode:'full',projectStages:[{name:'write',seconds:30,risk:'connection reset'}],criteria:[{kind:'inspect',expect:'committed file'}],
    assessDelivery:async()=>{
      reviews++;
      assert.equal(await readFile(join(cwd,'result.txt'),'utf8'),'committed');
      return {status:'pass',summary:'verified',checks:[{met:true,finding:'committed'}],evidence:[]};
    }});
  const event=await done.promise;
  assert.equal(event.status,'completed',event.error);
  assert.equal(requests,4);
  assert.equal(reviews,1);
  assert.equal(thread.turns[0].items.filter(i=>i.name==='write_file').length,1);
  assert.equal(thread.turns[0].items.filter(i=>i.name==='resume_request').length,2);
});

test('foreground resumes after reset, 503, cooldown and a broken stream in one step',async t=>{
  const requests=[],retryEvents=[],removed=[],received=[];
  const config=await endpoint(t,(body,res)=>{
    requests.push({at:Date.now(),messages:body.messages});
    if (requests.length===1) return res.socket.destroy();
    if (requests.length===2) return reject(res,503);
    if (requests.length===3) return reject(res,429,'6');
    if (requests.length===4) {
      res.writeHead(200,{'content-type':'text/event-stream','retry-after':'0'});
      res.write('data: {"choices":[{"delta":{"content":"obsolete draft","tool_calls":[{"index":0,"id":"discard","function":{"name":"write_file","arguments":"{"}}]}}]}\n\n');
      return setTimeout(()=>res.destroy(),40);
    }
    success(res);
  });
  const fetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,opts)=>String(url).endsWith('/models') ? Response.json({data:[]}) : fetch(url,opts));
  const thread={id:'main',cwd:process.cwd(),title:'main',mode:'readOnly',turns:[]};
  const done=Promise.withResolvers();
  const session=new Session({save(){}},(method,p)=>{
    if (method==='turn/modelRetry' && p.label) retryEvents.push(p.label);
    if (method==='item/textDelta') received.push(p);
    if (method==='item/removed') removed.push(p.id);
    if (method==='turn/completed') done.resolve(p);
  });
  session.start(thread,'test reconnect',null,config);
  const event=await done.promise;
  assert.equal(event.status,'completed',event.error);
  assert.equal(requests.length,5);
  assert.ok(requests[3].at-requests[2].at>=6000);
  assert.ok(requests.every(req=>JSON.stringify(req.messages)===JSON.stringify(requests[0].messages)));
  assert.match(retryEvents[2],/HTTP 429.*6 秒.*3\/4/);
  assert.equal(retryEvents.length,4);
  assert.deepEqual(removed,received.filter(r=>r.delta==='obsolete draft').map(r=>r.id));
  assert.deepEqual(thread.turns[0].items.filter(i=>i.type==='assistant').map(i=>i.text),['verified']);
  assert.ok(!thread.turns[0].items.some(i=>i.name==='write_file'));
});

test('Super Agent xhigh keeps a slow Responses stream alive across multiple idle windows', async t=>{
  // Accelerate the real watchdog, including its refresh() and clearTimeout() behavior.
  const schedule=globalThis.setTimeout, windows=[];
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if (ms===180_000 || ms===600_000) {
      windows.push(ms);
      return schedule(fn,ms/1000,...args);
    }
    return schedule(fn,ms,...args);
  });
  let requests=0;
  const config=await endpoint(t,(_body,res)=>{
    requests++;
    const frame=e=>res.write('data: '+JSON.stringify(e)+'\n\n');
    const events=[
      {type:'response.created'},
      {type:'response.reasoning_summary_text.delta',output_index:0,summary_index:0,delta:'reviewing'},
      {type:'response.output_item.added',output_index:1,item:{type:'function_call',call_id:'next',name:'read_chat',arguments:''}},
      {type:'response.function_call_arguments.delta',output_index:1,delta:'{}'},
      {type:'response.completed',response:{output:[{type:'function_call',call_id:'next',name:'read_chat',arguments:'{}'}]}},
    ];
    function emitNext(){
      if (res.destroyed) return;
      frame(events.shift());
      if(events.length) schedule(emitNext,260);else res.end();
    }
    schedule(()=>{res.writeHead(200,{'content-type':'text/event-stream'});emitNext();},300);
  });
  Object.assign(config,{provider:'openai',model:'gpt-6-astra',effort:'xhigh'});
  const thread={id:'super-agent',kind:'coordinator',turns:[{id:'slow',items:[],history:[]}]};
  const reply=await new Session({save(){}},()=>{}).sampleTurn(config,{thread,instructions:'test',tools:[],
    signal:AbortSignal.timeout(5000),save(){},onCompact(){},onUsage(){},onText(){}});
  assert.deepEqual(windows,[600_000]);
  assert.equal(requests,1);
  assert.deepEqual(reply.calls,[{id:'next',name:'read_chat',arguments:'{}'}]);
});

test('keepalive comments and ping events do not mask a stalled model',async t=>{
  const config=await endpoint(t,(_,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream'});
    const beat=()=>res.write(': ping\n\ndata: {"type":"ping"}\n\n');
    beat();
    const timer=setInterval(beat,15);
    res.on('close',()=>clearInterval(timer));
  });
  await assert.rejects(sample(config,{history:[],instructions:'test',tools:[],onText(){},
    idleTimeoutMs:120,signal:AbortSignal.timeout(3000)}),{code:'MODEL_STEP_TIMEOUT'});
});
