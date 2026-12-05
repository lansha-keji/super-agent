import test from 'node:test';
import { sample } from '../src/providers.js';
import assert from 'node:assert/strict';
import { prepareContext, userText } from '../src/context.js';
import { Session } from '../src/session.js';
import { usageMetrics } from '../public/context-metrics.js';

const config = { model: 'fixture', provider: 'compatible', baseUrl: 'http://localhost/v1', auth: 'none', contextWindow: 4096 };
const modelSource = ['', config.provider, config.baseUrl, config.model];
const assistant = (text, calls = []) => ({ kind: 'assistant', text, calls });
const turn = (id, history, status = 'completed') => ({ id, status, modelSource, history, items: [] });
const prepare = (thread, overrides = {}) => prepareContext({ thread, config, tools: [], instructions: 'current project rules',
  signal: new AbortController().signal, onCompact() {}, sample: async () => { throw new Error('unexpected compaction'); }, ...overrides });

test('a supervised task can read prior messages after native CLI compaction', async () => {
  const previous=turn('previous',[userText('existing requirement'),assistant('prior conclusion')]);
  const current=turn('current',[userText('continue')],'running');
  const {history}=await prepare({turns:[previous,current],compaction:{engine:'codex',count:1,manual:{after:previous.id}}});
  assert.deepEqual(history,[...previous.history,...current.history]);
});

test('coordinator retrieves old read transcripts on demand without discarding requests, dispatches or current receipts',async()=>{
  const oldCall={id:'old-read',name:'read_chat',arguments:JSON.stringify({threadId:'worker',turnId:'work'})};
  const old=turn('old',[userText('保留用户约束'),{...assistant('已经查看',[oldCall]),responses:[{type:'reasoning',encrypted_content:'opaque'.repeat(2000)}]},
    {kind:'results',results:[{id:oldCall.id,text:'old-evidence'.repeat(1000),failed:false}]},
    assistant('',[{id:'dispatch',name:'dispatch_task',arguments:'{}'}]),
    {kind:'results',results:[{id:'dispatch',text:'dispatch-receipt'.repeat(200),failed:false}]}]);
  const current=turn('now',[userText('继续'),assistant('',[{...oldCall,id:'new-read'}]),
    {kind:'results',results:[{id:'new-read',text:'current-evidence'.repeat(200),failed:false}]}],'running');
  const thread={kind:'coordinator',turns:[old,current]};
  const before=structuredClone(thread);
  const large={...config,contextWindow:100000};
  const {history}=await prepare(thread,{config:large});
  const results=history.flatMap(h=>h.results||[]);
  const marker=JSON.parse(results.find(r=>r.id==='old-read').text);
  assert.equal(marker.turnId,'old');assert.equal(marker.threadId,'super-agent');
  assert.equal(marker.archived,true);
  assert.equal(results.find(r=>r.id==='dispatch').text,old.history[4].results[0].text);
  assert.equal(results.find(r=>r.id==='new-read').text,current.history[2].results[0].text);
  assert.equal(history[0].content[0].text,'保留用户约束');
  assert.equal(history[1].responses,undefined);
  assert.deepEqual(thread,before);
  const ordinary=await prepare({...thread,kind:undefined},{config:large});
  assert.equal(ordinary.history[2].results[0].text,old.history[2].results[0].text);
});

test('worker continuation retains committed facts without replaying old opaque reasoning',async()=>{
  const call={id:'written',name:'write_file',arguments:'{"path":"result.txt"}'};
  const opaque=[{type:'reasoning',encrypted_content:'old-opaque'.repeat(1000)}];
  const old=turn('old',[userText('preserve business data'),{...assistant('write committed',[call]),responses:opaque},
    {kind:'results',results:[{id:call.id,text:'one write, checked',failed:false}]}]);
  const current=turn('now',[userText('continue'),{...assistant('current decision'),responses:opaque}],'running');
  const thread={turns:[old,current]},before=structuredClone(thread);
  const {history}=await prepare(thread,{config:{...config,contextWindow:100000}});
  assert.equal(history[1].responses,undefined);
  assert.equal(history[1].text,'write committed');
  assert.deepEqual(history[1].calls,[call]);
  assert.deepEqual(history[2],old.history[2]);
  assert.deepEqual(history.at(-1).responses,opaque);
  assert.deepEqual(thread,before);
});

test('restores stopped legacy tool batches, partial replies and history older than twelve turns', async () => {
  const stopped = turn('old', [userText('只用内联 SVG'), assistant('', [
    { id: 'a', name: 'write_file', arguments: '{}' }, { id: 'b', name: 'run_command', arguments: '{}' },
  ])], 'interrupted');
  stopped.items = [{ type: 'tool', name: 'write_file', text: 'done', status: 'completed' },
    { type: 'tool', name: 'run_command', status: 'interrupted' }];
  const partial = turn('partial', [userText('next')], 'failed');
  partial.items.push({ type: 'assistant', text: 'partial visible answer', status: 'failed' });
  const thread = { turns: [stopped, partial, ...Array.from({ length: 14 }, (_, i) => turn(i, [userText(String(i)), assistant('ok')])),
    turn('now', [userText('继续')], 'running')] };
  const { history } = await prepare(thread);
  assert.equal(history[0].content[0].text, '只用内联 SVG');
  assert.deepEqual(history[2].results.map(({ id, failed }) => [id, failed]), [['a', false], ['b', true]]);
  assert.equal(history[2].results[0].text, 'done');
  assert.ok(history.some(item => item.text === 'partial visible answer'));
  assert.equal(history.at(-1).content[0].text, '继续');
});

test('compacts a large tool batch within the current turn and reuses the checkpoint after restart', async () => {
  const request = userText('生成独立 HTML，保留原始要求');
  const tool = assistant('checking', [{ id: 'a', name: 'read_file', arguments: '{}' }]);
  const thread = { turns: [turn('now', [request, tool, { kind: 'results', results: [{ id: 'a', text: '字'.repeat(12000) + 'END', failed: false }] }], 'running')] };
  const chunks = [];
  const result = await prepare(thread, { sample: async options => {
    assert.equal(options.tools.length, 0);
    chunks.push(options.history[0].content[0].text);
    return assistant('路径已检查；待完成 HTML。');
  } });
  assert.ok(chunks.length > 1);
  assert.ok(chunks.at(-1).includes('END'));
  assert.equal(result.history.at(-1), request);
  assert.ok(result.estimated < config.contextWindow);
  thread.compaction = result.checkpoint;
  thread.turns[0].status = 'completed';
  thread.turns[0].history.push(assistant('done'));
  thread.turns.push(turn('later', [userText('下一步')], 'running'));
  const reopened = await prepare(structuredClone(thread));
  assert.equal(reopened.history.filter(item => item.content?.[0].text === request.content[0].text).length, 1);
  assert.ok(reopened.history.some(item => item.text === 'done'));
  assert.equal(reopened.history.at(-1).content[0].text, '下一步');
  assert.equal(reopened.compactions, 1);
});

test('keeps raw history when a summary fails', async () => {
  const thread = { turns: [turn('old', [userText('过'.repeat(10000))]), turn('new', [userText('继续')])] };
  const original = structuredClone(thread);
  await assert.rejects(prepare(thread, { sample: async () => { throw new Error('offline'); } }), /offline/);
  assert.deepEqual(thread, original);
});

test('sends the native compact result only to the originating Responses route', async t => {
  const openai = { ...config, provider: 'openai', baseUrl: 'https://api.openai.com/v1' };
  const thread = { turns: [turn('old', [userText('task'), assistant('a'.repeat(18000))]), turn('now', [userText('继续')])] };
  for (const entry of thread.turns) entry.modelSource = ['', 'openai', openai.baseUrl, 'fixture'];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses/compact');
    assert.equal(JSON.parse(options.body).input.at(-1).role, 'assistant');
    return Response.json({ output: [{ type: 'compaction', encrypted_content: 'opaque-fixture' }] });
  });
  const result = await prepare(thread, { config: openai });
  assert.equal(result.history[0].kind, 'compacted');
  thread.compaction = result.checkpoint;
  thread.turns.push(turn('other', [userText('update')]));
  const switched = await prepare(thread, { config: { ...config, contextWindow: 32000 } });
  assert.ok(switched.history.some(item => item.content?.[0].text === 'task'));
  assert.ok(switched.history.every(item => item.kind !== 'compacted'));
});

test('retries a server context overflow with a smaller request and saves the metrics', async t => {
  const thread = { turns: [turn('previous', [userText('inline SVG'), assistant('previous work')]), turn('current', [userText('继续')], 'running')] };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (requests.length === 1) return new Response('context_length_exceeded', { status: 400 });
    const text = body.max_tokens ? '保留原要求，生成内联 SVG' : '已续接';
    const data = { choices: [{ delta: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 750 } } };
    return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const session = new Session({ save() {} }, () => {});
  await session.sampleTurn(config, { thread, instructions: 'rules', tools: [], signal: new AbortController().signal,
    save() {}, onCompact() {}, onUsage() {}, onText() {} });
  assert.equal(requests.length, 3);
  assert.ok(requests.at(-1).messages.some(message => JSON.stringify(message).includes('保留原要求')));
  assert.equal(requests.at(-1).messages.at(-1).content[0].text, '继续');
  assert.equal(requests.at(-1).stream_options.include_usage, true);
  assert.equal(thread.compaction.count, 1);
  assert.equal(thread.turns.at(-1).metrics.used, 1050);
  assert.equal(thread.turns.at(-1).metrics.cached, 750);
  assert.ok(thread.turns.at(-1).metrics.tps > 0);
});

test('reports cache reads against total input across protocols and distinguishes absent data from zero', () => {
  const anthropic = usageMetrics('anthropic', { input_tokens: 100, cache_read_input_tokens: 700, cache_creation_input_tokens: 200, output_tokens: 60 }, 2000, 900);
  assert.equal(anthropic.cached / anthropic.input, 0.7);
  assert.equal(anthropic.used, 1060);
  assert.equal(anthropic.tps, 30);
  assert.equal(usageMetrics('openai', { input_tokens: 100, input_tokens_details: { cached_tokens: 0 } }, 500, 50).cached, 0);
  const empty = usageMetrics('compatible', {}, 500, 82);
  assert.equal(empty.used, 82);
  assert.equal(empty.cached, null);
  assert.equal(empty.tps, null);
});

test('uses official API windows and model-specific triggers, including when switching providers', async () => {
  const { contextLimits } = await import('../public/model-context.js');
  const gpt = contextLimits({ model: 'gpt-6-astra', contextWindow: 272000 });
  assert.equal(gpt.window, 1050000);
  assert.equal(gpt.limit, 922000);
  assert.match(gpt.source, /developers.openai.com/);
  const claude = contextLimits({ model: 'claude-sonnet-4-6', provider: 'anthropic' });
  assert.equal(claude.window, 1000000);
  assert.equal(claude.limit, 150000);
  assert.equal(claude.rule, '官方默认压缩阈值');
  const gateway = contextLimits({ model: 'gpt-6-astra', reportedLimits: { window: 120000, threshold: 100000 } });
  assert.equal(gateway.window, gpt.window);
  assert.equal(gateway.limit, 100000);
  assert.equal(contextLimits({ model: 'kimi-k2.7-code' }).window, 262144);
  assert.equal(contextLimits({ model: 'kimi-k3' }).window, 1048576);
});

test('compacts when the calibrated input reaches the official Claude threshold', async () => {
  const thread = { turns: [turn('previous', [userText('original goal'), assistant('a'.repeat(190000))]), turn('now', [userText('continue')])] };
  const settings = { config: { ...config, model: 'claude-sonnet-4-6', contextWindow: undefined } };
  const { estimated } = await prepare(thread, settings);
  const calibration = { estimated, input: 149999, checkpoint: 0 };
  thread.turns[0].metrics = calibration;
  assert.equal((await prepare(thread, settings)).checkpoint, undefined);
  calibration.input++;
  const compacted = await prepare(thread, { ...settings, sample: async () => assistant('preserved goal') });
  assert.ok(compacted.checkpoint);
  assert.equal(compacted.history.at(-1).content[0].text, 'continue');
});

test('unknown model has no fabricated capacity or percentage-based trigger', async () => {
  const thread = { turns: [turn('old', [userText('a'.repeat(175000))]), turn('now', [userText('next')])] };
  const prepared = await prepare(thread, { config: { ...config, contextWindow: undefined } });
  assert.equal(prepared.limits.window, null);
  assert.equal(prepared.limits.limit, null);
  assert.equal(prepared.compactions, 0);
});

test('reads validated model-specific limits from the deployment and caches the model list', async t => {
  const { deploymentLimits } = await import('../src/providers.js');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [
    { id: 'one', max_model_len: 16384, max_input_tokens: 15000, auto_compact_token_limit: 12000 },
    { id: 'two', context_length: 65536, compact_threshold: -1, max_input_tokens: null },
  ] }));
  const lookup = model => deploymentLimits({ ...config, model }, new AbortController().signal);
  assert.deepEqual(await lookup('one'), { window: 16384, maxInput: 15000, threshold: 12000 });
  assert.deepEqual(await lookup('two'), { window: 65536 });
  assert.equal(await lookup('unlisted'), undefined);
  assert.equal(fetch.mock.callCount(), 1);
});

test('manual compaction saves the final exchange and leaves the visible turns intact', async t => {
  const session = new Session({ save() {} }, () => {});
  const thread = { turns: [turn('last', [userText('用户目标'), assistant('已完成检查')])] };
  const original = structuredClone(thread.turns);
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (!options.body) return Response.json({ data: [] });
    const request = JSON.parse(options.body);
    assert.match(JSON.stringify(request.messages), /已完成检查/);
    const data = { choices: [{ delta: { content: '检查已完成' } }] };
    return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  await session.compact(thread, config);
  assert.deepEqual(thread.turns, original);
  assert.equal(thread.compaction.turnId, 'last');
  assert.equal(thread.compaction.index, 1);
  await assert.rejects(session.compact(thread, config), /没有新增内容/);
  assert.equal(session.active.size, 0);
  const reopened = structuredClone(thread);
  reopened.turns.push(turn('new', [userText('继续')]));
  const next = await prepare(reopened);
  assert.equal(next.compactions, 1);
  assert.match(next.history[0].content[0].text, /检查已完成/);
});

for (const message of ['Unable to forward upstream stream','Upstream service temporarily unavailable'])
test(message+' retries one uncommitted review without duplicating a tool call or visible text',async t=>{
  const failed={error:{message}};
  const partial={choices:[{delta:{tool_calls:[{index:0,id:'old',function:{name:'read_file',arguments:'{'}}]}}]};
  const visible={choices:[{delta:{content:'partial'}}]};
  const success={choices:[{delta:{tool_calls:[{index:0,id:'new',function:{name:'read_file',arguments:'{}'}}]},finish_reason:'tool_calls'}]};
  const streams=[[partial,failed],[success],[visible,failed],...Array.from({length:5},()=>[failed])];
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(
    streams.shift().map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),
    {headers:{'content-type':'text/event-stream','retry-after':'0'}}));
  const opts={history:[userText('review')],instructions:'review',tools:[],signal:new AbortController().signal,onText(){}};
  const accepted=await sample(config,{...opts,discardPartialOnRetry:true});
  assert.deepEqual(accepted.calls,[{id:'new',name:'read_file',arguments:'{}'}]);
  let seen='';
  await assert.rejects(sample(config,{...opts,onText:text=>seen+=text}),{message});
  assert.equal(seen,'partial');
  assert.equal(fetch.mock.callCount(),3);
  await assert.rejects(sample(config,{...opts,discardPartialOnRetry:true}),{message});
  assert.equal(fetch.mock.callCount(),8);
});

test('Responses extends the same wire prefix across tools, completed turns and a restart', async t=>{
  const requests=[];
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    requests.push({body:JSON.parse(options.body),headers:options.headers});
    const output=[{type:'reasoning',summary:[],encrypted_content:'opaque'},
      {type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'OK'}]}];
    return new Response('data: '+JSON.stringify({type:'response.completed',response:{output}})+'\n\n',
      {headers:{'content-type':'text/event-stream','x-codex-turn-state':'route-'+requests.length}});
  });
  const cfg={...config,provider:'openai',contextWindow:100000};
  const session=new Session({file:'/profile/test',save(){}},()=>{});
  let thread={id:'super-agent',turns:[]};
  const source=['',cfg.provider,cfg.baseUrl,cfg.model];
  async function send(){
    const last=thread.turns.at(-1);
    last.history.push(await session.sampleTurn(cfg,{thread,instructions:'fixed',tools:[],signal:AbortSignal.timeout(2000),
      onUsage(){},save(){},onText(){},onCompact(){}}));
  }
  function start(id){
    thread.turns.push({id,modelSource:source,status:'running',items:[],history:[{...userText('prompt'),runtimeContext:'clock '+id}]});
  }
  start('a');await send();
  thread.turns[0].history.push(userText('continue'));await send();
  thread.turns[0].status='completed';thread=structuredClone(thread);start('b');await send();
  const [a,b,c]=requests;
  for(const {body,headers} of requests){
    assert.ok(body.prompt_cache_key);
    assert.equal(body.prompt_cache_key,a.body.prompt_cache_key);
    assert.equal(headers['session-id'],body.prompt_cache_key);
    assert.equal(headers['thread-id'],body.prompt_cache_key);
  }
  assert.equal(a.headers['x-codex-turn-state'],undefined);
  assert.equal(b.headers['x-codex-turn-state'],'route-1');
  assert.equal(c.headers['x-codex-turn-state'],undefined);
  assert.deepEqual(c.body.input.slice(0,b.body.input.length),b.body.input);
  assert.ok(c.body.input.some(i=>i.phase==='final_answer'));
  assert.match(c.body.input.at(-1).content.at(-1).text,/clock b/);
  assert.notEqual(session.cacheKey({...thread,id:'another'}),a.body.prompt_cache_key);
});

test('Anthropic cache control and compatible route fallback preserve usage and unsupported-field semantics',async t=>{
  const bodies=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const b=JSON.parse(options.body);bodies.push(b);
    if(url.endsWith('/messages'))return new Response('data: {"type":"message_stop"}\n\n',{headers:{'content-type':'text/event-stream'}});
    if(b.prompt_cache_key) return new Response('unknown parameter prompt_cache_key',{status:400});
    return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const options={instructions:'stable',tools:[],history:[userText('ok')],signal:AbortSignal.timeout(3000),onText(){}};
  await sample({...config,provider:'anthropic',promptCacheKey:'test'},options);
  for(let i=0;i<2;i++) await sample({...config,model:'unsupported-cache-fixture',promptCacheKey:'test'},options);
  assert.deepEqual(bodies[0].cache_control,{type:'ephemeral'});
  assert.equal(bodies[0].prompt_cache_key,undefined);
  assert.equal(bodies.length,4);
  assert.deepEqual(bodies.slice(1).map(b=>b.prompt_cache_key),['test',undefined,undefined]);
});

test('cache display distinguishes a real zero, a small hit, pending metering and missing usage',async()=>{
  const {cacheDisplay}=await import('../public/context-metrics.js');
  assert.equal(cacheDisplay({input:4000,cached:0}).label,'0%');
  assert.equal(cacheDisplay({input:4000,cached:1}).label,'<0.1%');
  assert.equal(cacheDisplay({input:4000,cached:null},{input:20,cached:10}).label,'—');
  assert.equal(cacheDisplay({pending:true},{input:4000,cached:3000}).label,'上次 75%');
});
