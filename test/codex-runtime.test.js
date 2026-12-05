import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CodexRuntime} from '../src/codex-runtime.js';

test('official app-server multiplexes chats, interrupts only the requested turn, resumes and calls an app tool', {timeout:30000}, async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'sa-core-test-'));
  const runtime=new CodexRuntime(join(cwd,'core'));
  t.after(async()=>{runtime.close();await rm(cwd,{recursive:true,force:true,maxRetries:4,retryDelay:100});});
  const bodies=[];
  const slow=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async(_url,{body,signal})=>{
    const request=JSON.parse(body);bodies.push(request);
    const latest=request.messages.at(-1);
    if (JSON.stringify(latest).includes('slow-task')) {
      slow.resolve();
      await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    }
    const tool=request.tools?.find(v=>v.function.name==='app_fixture');
    const useTool=JSON.stringify(latest).includes('invoke-test-tool')&&latest.role==='user';
    const delta=useTool?{tool_calls:[{index:0,id:'call_abc',function:{name:tool.function.name,arguments:'{"value":"abc"}'}}]}:
      {content:latest.role==='tool'?'tool received':'done'};
    return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:useTool?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const a={id:'a',cwd}, b={id:'b',cwd}, stop=new AbortController();
  let calls=0;
  const run=(thread,prompt,signal=t.signal)=>runtime.run({thread,config:{provider:'compatible',baseUrl:'https://fixture.invalid/v1',model:'gpt-6-sol',auth:'none'},
    mode:'readOnly',team:false,tools:[{name:'app_fixture',description:'test',parameters:{type:'object',properties:{value:{type:'string'}}}}],
    developerInstructions:'test',signal,save(){},notify(){},respond(method,p){
      assert.equal(method,'item/tool/call');assert.equal(p.arguments.value,'abc');calls++;
      return {success:true,contentItems:[{type:'inputText',text:'fixture value is correct'}]};
    },input:()=>[{type:'text',text:prompt,text_elements:[]}]});
  const pending=run(a,'slow-task',stop.signal);
  const cancelled=assert.rejects(pending,/abort|停止|interrupt/i);
  await slow.promise;
  await run(b,'invoke-test-tool');
  const durable=b.codexThread.id;
  stop.abort();await cancelled;
  await run(b,'follow-up');
  assert.equal(b.codexThread.id,durable);
  assert.equal(calls,1);assert.equal(runtime.servers.size,1);
  assert.ok(bodies.at(-1).messages.some(m=>m.role==='tool' && m.content==='fixture value is correct'));
  assert.ok(!JSON.stringify(bodies.at(-1)).includes('slow-task'));
});

test('a new app-server resumes an Anthropic-backed thread, compacts it and continues', {timeout:30000},async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'sa-core-compact-'));
  const home=join(cwd,'core');
  let runtime=new CodexRuntime(home);
  t.after(async()=>{runtime.close();await rm(cwd,{recursive:true,force:true,maxRetries:4,retryDelay:100});});
  const sent=[], events=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.ok(String(url).endsWith('/v1/messages'));
    assert.equal(options.headers['x-api-key'],'fixture');
    sent.push(JSON.parse(options.body));
    const data=[
      {type:'message_start',message:{usage:{input_tokens:20,cache_read_input_tokens:4}}},
      {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
      {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'remember the blue house'}},
      {type:'content_block_stop',index:0},
      {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}},
      {type:'message_stop'}
    ];
    return new Response(data.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
  });
  const thread={id:'persistent',cwd};
  const options={thread,config:{provider:'anthropic',model:'claude-sonnet-4-6',baseUrl:'https://fixture.invalid/v1',key:'fixture'},
    mode:'readOnly',team:false,tools:[],signal:t.signal,save(){},notify(method,p){events.push({method,p});},respond(){throw Error('unexpected tool call');},
    developerInstructions:'Return a short answer.',input:()=>[{type:'text',text:'remember that the house is blue',text_elements:[]}]};
  await runtime.run(options);
  const durable=thread.codexThread.id;
  runtime.close();runtime=new CodexRuntime(home);
  await runtime.run({...options,compact:true});
  assert.ok(events.some(e=>e.method==='item/completed' && e.p.item.type==='contextCompaction'));
  await runtime.run({...options,input:()=>[{type:'text',text:'what color?',text_elements:[]}]});
  assert.equal(thread.codexThread.id,durable);
  assert.match(JSON.stringify(sent.at(-1).messages),/blue house/);
  const usage=events.findLast(e=>e.method==='thread/tokenUsage/updated').p.tokenUsage.last;
  assert.equal(usage.cachedInputTokens,4);assert.equal(usage.outputTokens,5);
});
