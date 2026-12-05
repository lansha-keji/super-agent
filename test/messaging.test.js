import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localSecrets } from '../src/local-secrets.js';
import { MessageInbox } from '../src/message-inbox.js';
import { Messaging } from '../src/messaging.js';
import { loginWechat, receiveWechat, qqSocket } from '../src/messaging-platforms.js';
import { chatCommands, messageCommand } from '../public/chat-commands.js';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'sa-messaging-'));
  t.after(() => rmSync(path, {force:true,recursive:true}));
  return path;
}
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await delay(10); }
  assert.fail('timed out');
}
const idle = signal => new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));

test('connection shortcuts work in both agent modes and only intercept standalone requests', () => {
  for (const cmd of ['请帮我连接我的微信', '/wechat', '连接微信！', '我想连接微信', '请帮我自动绑定一下我的微信账号']) assert.equal(messageCommand(cmd),'wechat');
  assert.equal(messageCommand('连接 QQ 机器人'),'qq');
  assert.equal(messageCommand('我要连接QQ'),'qq');
  for (const cmd of ['我不想连接QQ','我想知道怎么连接微信','写个连接QQ的程序']) assert.equal(messageCommand(cmd),undefined);
  assert.equal(messageCommand('/inbox'),'inbox');
  assert.equal(messageCommand('请介绍如何连接微信'),undefined);
  for (const kind of ['coordinator','ordinary']) {
    const actions = chatCommands({chat:()=>({kind,turns:[]}),usage:()=>({}),busy:()=>false})().map(a=>a.alias);
    for (const alias of ['qq','wechat','inbox']) assert.ok(actions.includes(alias));
  }
});

test('WeChat pairs using the phone code on the authorized redirect host', async t => {
  const results = [{qrcode:'ticket',qrcode_img_content:'https://example.test/pair'},
    {status:'scaned_but_redirect',redirect_host:'sh.ilinkai.weixin.qq.com'}, {status:'need_verifycode'},
    {status:'confirmed',ilink_bot_id:'bot',bot_token:'fake',ilink_user_id:'owner'}];
  const requests = [];
  t.mock.method(globalThis,'fetch', async (url,init) => { requests.push([new URL(url),init]); return Response.json(results.shift()); });
  const auth = await loginWechat({signal:new AbortController().signal,showQR:async()=>{},status(){},verify:async()=>'0123'});
  assert.equal(auth.host,'https://sh.ilinkai.weixin.qq.com');
  assert.equal(requests[0][1].method,'POST');
  assert.equal(requests.at(-1)[0].searchParams.get('verify_code'),'0123');
  assert.equal(requests.at(-1)[1].headers.Authorization,undefined);
});

test('WeChat sync preserves distinct uint64 ids, forwards owner text and skips bot echoes', async t => {
  const controller = new AbortController(), auth = {host:'https://ilinkai.weixin.qq.com',owner:'owner',token:'dummy'};
  const msg = {message_type:1,message_id:'ID',from_user_id:'owner',item_list:[{text_item:{text:'计划有变'}}]};
  const payload = JSON.stringify({msgs:[msg, msg, {...msg,message_type:2}, {...msg,from_user_id:'other'}], get_updates_buf:'next'})
    .replace('"ID"','18446744073709551612').replace('"ID"','18446744073709551613');
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(init.headers.Authorization,'Bearer dummy'); assert.equal(JSON.parse(init.body).get_updates_buf,'previous');
    return new Response(payload);
  });
  await receiveWechat(auth,{signal:controller.signal,cursor:'previous',status(){},deliver(messages,cursor) {
    assert.deepEqual(messages.map(m=>m.id),['18446744073709551612','18446744073709551613']);
    assert.equal(cursor,'next'); controller.abort();
  }});
});

test('QQ gateway identifies, resumes, and only commits authorized inbound text alongside the sequence', async () => {
  for (const resume of [false,true]) {
    const controller = new AbortController(), sent = [], deliveries = [];
    const ws = {send:data=>sent.push(JSON.parse(data)),close(){}};
    const run = qqSocket(ws,'dummy','acct',{signal:controller.signal,cursor:resume?{session:'socket',seq:3}:null,
      status(){},deliver:(messages,cursor)=>deliveries.push({messages,cursor})});
    const push = (op,d,t,s) => ws.onmessage({data:JSON.stringify({op,d,t,s})});
    push(10,{heartbeat_interval:45000});
    assert.equal(sent[0].op,resume?6:2);
    push(0,resume?{}:{session_id:'socket'},resume?'RESUMED':'READY',4);
    const msg = {author:{user_openid:'u',member_openid:'u'},id:'id',content:'下周一提测'};
    push(0,msg,'C2C_MESSAGE_CREATE',5); push(0,msg,'GROUP_AT_MESSAGE_CREATE',6);
    push(0,msg,'GROUP_MESSAGE_CREATE',7);
    push(0,{...msg,author:{bot:true}},'GROUP_AT_MESSAGE_CREATE',8);
    assert.deepEqual(deliveries.map(d=>d.messages.length),[0,1,1,0,0]);
    assert.deepEqual(deliveries.at(-1).cursor,{session:'socket',seq:8});
    push(9,false);
    await assert.rejects(run);
    assert.equal(deliveries.at(-1).cursor,null);
  }
});

test('raw text stays queued without a model, resumes after restart, and a retry cannot duplicate a digest', async t => {
  const path = directory(t); let selection, fail = true;
  const reviewed = [], notified = [];
  const options = {selection:()=>selection, config:s=>s, notify:c=>notified.push(c),
    async review(model,body) {
      assert.equal(model,'small'); reviewed.push(body);
      if (fail) { fail = false; throw Error('failure'); }
      return body === 'private-urgent' ? '周五交付' : null;
    }};
  let inbox = new MessageInbox(path, options);
  const messages = [{id:'1',text:'private-urgent'},{id:'2',text:'private-quiet'}];
  inbox.receive('wechat','owner',messages,'cursor');
  inbox.receive('wechat','owner',messages,'cursor');
  assert.equal(inbox.pending().count,2); assert.equal(reviewed.length,0); inbox.close();
  inbox = new MessageInbox(path,options); t.after(()=>inbox.close());
  assert.equal(inbox.cursor('wechat','owner'),'cursor');
  selection = 'small'; inbox.modelChanged();
  await until(()=>inbox.pending().retrying === 1);
  assert.equal(inbox.list().length,0);
  inbox.pump(); await until(()=>inbox.pending().count === 1);
  inbox.modelChanged(); await until(()=>inbox.pending().count === 0);
  inbox.receive('wechat','owner',messages,'next');
  assert.deepEqual(notified,['wechat']);
  assert.equal(inbox.list()[0].summary,'周五交付');
  assert.deepEqual(inbox.list({after:inbox.list()[0].id}),[]);
  assert.ok(!readFileSync(join(path,'message-inbox.sqlite')).includes('private-'));
  assert.deepEqual(reviewed,['private-urgent','private-quiet','private-urgent']);
});

test('cancelled login and in-flight review cannot publish after disconnect, saved authorization resumes once', async t => {
  const path = directory(t), secret = localSecrets(path), pending = Promise.withResolvers(), login = Promise.withResolvers();
  let attempts = 0, listeners = 0;
  const inbox = new MessageInbox(path,{selection:()=>true,config:()=>({}),notify:()=>assert.fail(),review:()=>pending.promise});
  const platforms = {qq:{async login(){attempts++;return login.promise;},async receive(cred,ctx){
    assert.equal(cred.secret,'credential-test');listeners++;ctx.status('online');
    ctx.deliver([{id:'x',text:'unreviewed'}],{seq:1});await idle(ctx.signal);
  }}};
  const messaging = new Messaging({inbox,platforms,...secret});
  messaging.connect('qq'); messaging.connect('qq'); assert.equal(attempts,1);
  messaging.disconnect('qq'); login.resolve({id:'bot',secret:'credential-test'}); await delay(5);
  assert.equal(secret.hasSecret('inbox-qq'),false);assert.equal(listeners,0);
  messaging.connect('qq'); await until(()=>messaging.overview().channels.qq.phase==='online');
  assert.ok(!readFileSync(join(path,'credentials-v1','inbox-qq')).includes('credential-test'));
  assert.ok(!JSON.stringify(messaging.overview()).includes('unreviewed'));
  messaging.close();
  const restoredInbox = new MessageInbox(path,{selection:()=>true,config:()=>({}),review:()=>pending.promise,notify:()=>assert.fail()});
  const restored = new Messaging({inbox:restoredInbox,platforms,...secret});
  await until(()=>restored.overview().channels.qq.phase === 'online');
  assert.equal(attempts,2);assert.equal(listeners,2);
  restored.disconnect('qq'); pending.resolve('obsolete'); await delay(5);
  assert.equal(secret.hasSecret('inbox-qq'),false);
  assert.deepEqual(restored.overview().important,[]);assert.equal(restored.overview().count,0);
  restored.close();
});

test('legacy QQ login pairs locally, queues owner commands in the actual coordinator and replies to the original DM', async t=>{
  const {createService}=await import('../src/service.js');
  const {messagingPlatforms}=await import('../src/messaging-platforms.js');
  const dir=directory(t), secrets=localSecrets(dir), posts=[];
  secrets.writeSecret('inbox-qq',JSON.stringify({id:'bot',secret:'fixture'}));
  let gateway;
  const ownerTools=[], reviewedTools=[];
  t.mock.method(messagingPlatforms.qq,'receive',async(_cred,ctx)=>{
    gateway=ctx;ctx.status('online');await idle(ctx.signal);
  });
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const address=String(url);
    if (address==='https://bots.qq.com/app/getAppAccessToken') return Response.json({access_token:'fixture-token'});
    if (address.startsWith('https://api.sgroup.qq.com/')) {
      assert.equal(init.headers.Authorization,'QQBot fixture-token');
      posts.push({address,...JSON.parse(init.body)});
      return Response.json({id:'reply-'+posts.length});
    }
    assert.ok(address.startsWith('https://fixture.test/'));
    if (!init.body) return Response.json({data:[]});
    const body=JSON.parse(init.body);
    let delta={content:'已经记下发布窗口'};
    if (body.messages[0].content.startsWith('Independently check')) {
      const content=body.messages.at(-1).content;
      reviewedTools.push(JSON.parse(typeof content==='string'?content:content[0].text).availableTools);
      delta={content:JSON.stringify({pass:true,finding:'已执行'})};
    } else if (JSON.stringify(body.messages.at(-1)).includes('记住发布窗口')) {
      ownerTools.push(...body.tools.map(t=>t.function.name));
      delta={tool_calls:[{index:0,id:'mem',function:{name:'save_memory',arguments:JSON.stringify({key:'发布时间',note:'周五'})}}]};
    }
    return new Response('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const service=createService({directory:dir,...secrets,emit(){}});
  t.after(()=>service.stop());
  const rpc=(...args)=>service.request(...args);
  await rpc('models/save',{name:'Fixture',provider:'compatible',baseUrl:'https://fixture.test/v1',auth:'none',model:'test',models:['test'],makeDefault:true});
  const post=(id,to,text,group=false)=>gateway.deliver([{id,text,reply:{to,group,messageId:id}}],{seq:1});
  const panel=()=>rpc('messaging/read');
  const code=(await panel()).channels.qq.ownerCode;
  assert.match(code,/^[a-f0-9]{16}$/);
  post('group','room','绑定 '+code,true);
  post('unknown','someone','不应启动');
  assert.equal((await panel()).qqDialog.length,0);
  const privateCode=(await panel()).channels.qq.ownerCode;
  assert.notEqual(code,privateCode);
  post('bind','mine','绑定 '+privateCode);
  post('work','mine','记住发布窗口是周五');
  post('work','mine','记住发布窗口是周五');
  for (let i=0;i<120 && posts.length<2;i++) await delay(60);
  assert.deepEqual(posts.map(p=>[p.msg_id,p.address]),['bind','work'].map(id=>[id,'https://api.sgroup.qq.com/v2/users/mine/messages']));
  assert.ok(posts.every(p=>Number.isInteger(p.msg_seq) && p.msg_seq>=3 && p.msg_seq<=65535));
  assert.equal(posts[1].content,'已经记下发布窗口');
  for (const name of ['dispatch_task','connect_messaging',...(process.platform==='darwin'?['mac_app']:[])]) {
    assert.ok(ownerTools.includes(name));
    assert.ok(reviewedTools.at(-1).includes(name));
  }
  const state=JSON.parse(readFileSync(join(dir,'state.json')));
  const thread=state.threads['super-agent'];
  assert.equal(thread.turns.filter(v=>v.qqOrigin).length,2);
  assert.ok(thread.turns.at(-1).items.some(i=>i.name==='save_memory' && i.status==='completed'));
  assert.ok(thread.memory.some(m=>m.note==='周五'));
  assert.ok(!JSON.stringify(thread).includes(code));
  assert.equal((await panel()).channels.qq.ownerBound,true);
  assert.equal((await panel()).qqDialog[0].phase,'sent');
});

test('QQ dispatch replies follow their initiating turn, survive restart and record rejected sends',async t=>{
  const {dispatchedResult}=await import('../src/qq-dialog.js');
  const dir=directory(t), turns=[], thread={turns,heartbeats:[]}, sent=[];
  let busy=true, starts=0, reject=false;
  const options={selection:()=>false,dialog:{
    lookup:id=>turns.find(r=>r.id===id),dispatch:(id,seen)=>dispatchedResult(thread,id,seen),notify(){},
    start(prompt,id){if(busy) return false;starts++;turns.push({id,status:'completed',goalReview:{phase:'waiting'},items:[{type:'assistant',text:'已派工'}]});
      thread.heartbeats.push({dispatchTurnId:id,dispatchKey:'job'});return true;},
    async reply(_channel,_acct,to,text){if(reject) throw Error('HTTP 403');sent.push([to.seq,text]);}
  }};
  let inbox=new MessageInbox(dir,options);
  const msg={id:'input',text:'运行任务',ownerCommand:true,reply:{to:'mine',group:false}};
  inbox.receive('qq','bot',[msg],{});assert.equal(starts,0);
  busy=false;await inbox.qqDialog.tick();assert.deepEqual(sent,[[1,'已派工']]);
  inbox.close();inbox=new MessageInbox(dir,options);t.after(()=>inbox.close());
  inbox.receive('qq','bot',[msg],{});
  const id=turns[0].id;
  turns[0].goalReview.phase='passed';
  turns.push({id:'goal-other-passed-1',assignmentReport:{dispatchTurnId:'other'},items:[{type:'assistant',text:'其他对话'}]});
  await inbox.qqDialog.tick();assert.equal(sent.length,1);
  thread.backgroundReviews=[{turns:[{id:'goal-'+id+'-passed-1',status:'completed',assignmentReport:{dispatchTurnId:id,label:'整体验收通过'},items:[{type:'assistant',text:'检查完毕'}]}]}];
  await inbox.qqDialog.tick();await inbox.qqDialog.tick();
  assert.deepEqual(sent,[[1,'已派工'],[2,'整体验收通过\n检查完毕']]);
  assert.equal(starts,1);
  reject=true;inbox.receive('qq','bot',[{...msg,id:'denied'}],{});
  await until(()=>inbox.qqDialog.recent()[0].error);
  assert.equal(inbox.qqDialog.recent()[0].phase,'watching');
  assert.match(inbox.qqDialog.recent()[0].error,/403/);
});

test('Mac button presses require a control from the current inspection', async()=>{
  const {desktopTool}=await import('../src/mac-desktop.js');
  const calls=[];
  const tool=desktopTool(async args=>{
    calls.push(args);
    return args[0]==='inspect' ? {controls:[{control:'seven',label:'7'}]} : {status:'ok'};
  });
  const action=(action, control)=>tool.run({action,application:'Calculator',control},{signal:new AbortController().signal});
  await assert.rejects(action('press','seven'),/先检查/);
  await action('inspect');
  await action('press','seven');
  await assert.rejects(action('press','seven'),/先检查/);
  assert.deepEqual(calls,[['inspect','Calculator'],['press','Calculator','seven']]);
});

test('QQ waits for the matching desktop answer across a missing turn and sends all of its text exactly once',async t=>{
  const dir=directory(t), sent=[], turns=new Map();
  let starts=0, id;
  const inbox=new MessageInbox(dir,{selection:()=>false,dialog:{
    start(_text,key){id=key;starts++;return true;},lookup:key=>turns.get(key),dispatch:()=>undefined,
    async reply(_channel,_account,to,text){sent.push({seq:to.seq,text})},notify(){},
  }});
  t.after(()=>inbox.close());
  const message={id:'follow-up',text:'完成时叫我',ownerCommand:true,reply:{to:'owner',group:false}};
  inbox.receive('qq','account',[message],{});
  await inbox.qqDialog.tick();
  turns.set(id,{status:'queued'});
  await inbox.qqDialog.tick();
  turns.set(id,{status:'running',items:[{type:'assistant',text:'未定稿'}]});
  await inbox.qqDialog.tick();
  assert.deepEqual(sent,[]);
  const finalText='已设好提醒。'+'测试🙂'.repeat(800);
  turns.set(id,{status:'completed',items:[{type:'assistant',text:finalText}]});
  inbox.receive('qq','account',[message],{});
  await until(()=>inbox.qqDialog.recent()[0].phase==='sent');
  assert.equal(starts,1);
  assert.deepEqual(sent.map(v=>v.seq),[1,2]);
  assert.equal(sent.map(v=>v.text).join(''),finalText);
});

test('QQ follow-up forwards only notifications associated with its own desktop reminder',async()=>{
  const {dispatchedResult}=await import('../src/qq-dialog.js');
  const beat={id:'beat',sourceTurnId:'qq-followup',dispatchTurnId:'desktop-job',dispatchKey:'job',state:'pending'};
  const thread={heartbeats:[beat],turns:[]};
  assert.deepEqual(dispatchedResult(thread,'qq-followup'),{pending:true});
  thread.turns.push({id:'other',reminderSource:'other-qq',status:'completed',items:[{type:'assistant',text:'其他项目'}]});
  thread.turns.push({id:'report',reminderSource:'qq-followup',status:'completed',items:[{type:'assistant',text:'需要补充信息'}]});
  assert.deepEqual(dispatchedResult(thread,'qq-followup'),{text:'需要补充信息',reportId:'report'});
  assert.deepEqual(dispatchedResult(thread,'qq-followup',['report']),{pending:true});
  beat.state='checked';
  assert.equal(dispatchedResult(thread,'qq-followup',['report']),undefined);
});

test('a second app cannot open the same profile until its owner exits',async t=>{
  const {lockProfile}=await import('../src/profile-lock.js');
  const dir=directory(t), owner=lockProfile(dir);
  try {assert.throws(()=>lockProfile(dir),/另一个 Super Agent/)} finally {owner.close()}
  lockProfile(dir).close();
});

test('a lost handoff and a rejected progress receipt do not suppress the blocker, heartbeat or final conclusion',async t=>{
  const {dispatchedResult}=await import('../src/qq-dialog.js');
  const dir=directory(t), accepted=[], attempted=[], turns=[], thread={turns,heartbeats:[]};
  const options={selection:()=>false,dialog:{
    lookup:id=>turns.find(row=>row.id===id),dispatch:(id,seen)=>dispatchedResult(thread,id,seen),notify(){},
    start(text,id){turns.push({id,status:'completed',goalReview:{phase:'waiting'},items:[{type:'assistant',text:'handoff'}]});
      thread.heartbeats.push({dispatchTurnId:id,dispatchKey:'worker'});return true;},
    async reply(_channel,_account,_target,text){attempted.push(text);if(['handoff','阶段进展\nstart'].includes(text))throw Error('HTTP 400');accepted.push(text);}
  }};
  let inbox=new MessageInbox(dir,options);
  inbox.receive('qq','account',[{id:'deployment',text:'deploy',ownerCommand:true,reply:{to:'owner',group:false}}],{});
  await until(()=>inbox.qqDialog.recent()[0].error);
  const source=turns[0];
  const report=(id,label,text)=>turns.push({id,status:'completed',assignmentReport:{dispatchTurnId:source.id,label},items:[{type:'assistant',text}]});
  report('progress','阶段进展','start');
  report('wait','等待答复','请确认部署目标');
  await inbox.qqDialog.tick();
  inbox.close();inbox=new MessageInbox(dir,options);t.after(()=>inbox.close());
  turns.push({id:'beat',status:'completed',heartbeatDispatch:source.id,items:[{type:'assistant',text:'仍在等待确认'}]});
  await inbox.qqDialog.tick();await inbox.qqDialog.tick();
  source.goalReview.phase='blocked';
  report('goal-'+source.id+'-blocked-1','整体验收未完成','尚未部署');
  await inbox.qqDialog.tick();await inbox.qqDialog.tick();
  assert.deepEqual(accepted,['等待答复\n请确认部署目标','仍在等待确认','整体验收未完成\n尚未部署']);
  assert.equal(attempted.length,5);
});

test('QQ receives one final blocker after a burst of internal reviews and stale heartbeats',async()=>{
  const {dispatchedResult}=await import('../src/qq-dialog.js');
  const id='source',source={id,goalReview:{phase:'waiting'}};
  const thread={turns:[source],heartbeats:[{dispatchTurnId:id,dispatchKey:'worker'}]};
  const push=(reportId,label,props={})=>thread.turns.push({id:reportId,assignmentReport:{dispatchTurnId:id,label},
    status:'completed',items:[{type:'assistant',text:label}],...props});
  push('probe','验收工具报错');push('retry','开始返工');push('decision','主 Agent 已答复');
  push('heartbeat','心跳回访',{decision:true,heartbeatDispatch:id});
  assert.deepEqual(dispatchedResult(thread,id),{pending:true});
  push('stage','阶段进展');
  push('goal-source-blocked-0','整体验收未完成');
  source.goalReview.phase='blocked';
  const final=dispatchedResult(thread,id);
  assert.equal(final.reportId,'goal-source-blocked-0');
  assert.equal(dispatchedResult(thread,id,[final.reportId]),undefined);
});
