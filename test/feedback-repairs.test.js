import test from 'node:test';
import assert from 'node:assert/strict';
import {realpathSync,mkdtempSync,rmSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {MessageInbox} from '../src/message-inbox.js';
import {eventHost} from '../src/event-host.js';
import {replyWechat,replyQQ} from '../src/messaging-platforms.js';

test('a reviewed fault repairs the bound working file, survives restart, and replies to its source once',async t=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'sa-feedback-'))),root=join(directory,'project');
  mkdirSync(root);writeFileSync(join(root,'site.txt'),'closed\n');
  const host=eventHost({data:{},directory,save(){},repairRoot:()=>root,config:()=>({provider:'compatible',model:'test',baseUrl:'https://model.test/v1'})});
  host.register({id:'p',name:'site',files:[{path:'site.txt',text:'stale'}]});
  t.mock.method(globalThis,'fetch',async(_u,opts)=>{
    if(!opts.body)return Response.json({data:[]});
    const {messages}=JSON.parse(opts.body);
    const index=messages.findLastIndex(m=>m.role==='user'), goal=JSON.stringify(messages[index].content);
    const previous=messages.slice(index).some(m=>m.role==='tool');
    const verify=goal.includes('只读复核实际修复'),inspect=goal.includes('只读核实');
    const call=(name,args)=>({tool_calls:[{index:0,id:'tool',function:{name,arguments:JSON.stringify(args)}}]});
    let delta;
    if (verify||inspect) delta=previous?{content:JSON.stringify({verdict:'confirmed',path:'site.txt',quote:verify?'open':'closed',reason:'核对开关'})}:call('read_file',{path:'site.txt'});
    else delta=previous?{content:'fixed'}:call('write_file',{path:'site.txt',content:'open\n'});
    return new Response('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const sent=[], notices=[];
  const options={selection:()=>true,config:()=>({}),notify(){},review:async()=>({fault:true,summary:'网站被关停'}),
    repair:{binding:()=> 'p',route:args=>host.router.incident(args),receipt:k=>host.router.receipt(k),
      reply:async(...args)=>sent.push(args),notify:(...args)=>notices.push(args)}};
  let inbox=new MessageInbox(directory,options);
  t.after(async()=>{inbox.close();await host.router.stop();rmSync(directory,{recursive:true,force:true})});
  inbox.receive('qq','account',[{id:'123',text:'页面坏了',reply:{group:false,to:'original',messageId:'123'}}]);
  while(inbox.active)await delay(5);
  await inbox.repairs.tick();host.router.pump();await Promise.all(host.router.active.values());
  assert.equal(host.router.report().groups[0].state,'completed',JSON.stringify(host.router.report().groups));
  assert.equal(readFileSync(join(root,'site.txt'),'utf8'),'open\n');
  await inbox.repairs.tick();assert.equal(notices.length,1);
  inbox.close();inbox=new MessageInbox(directory,options);
  await inbox.repairs.tick();await inbox.repairs.tick();
  assert.equal(sent.length,1);assert.deepEqual(sent[0].slice(0,3),['qq','account',{group:false,to:'original',messageId:'123'}]);
  assert.equal(inbox.repairs.list()[0].phase,'sent');
});

test('platform follow-ups retain the original group message and WeChat context',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(u,init)=>{calls.push([String(u),JSON.parse(init.body)]);return Response.json(String(u).includes('getAppAccessToken')?{access_token:'token'}:{id:'accepted',ret:0});});
  const signal=new AbortController().signal;
  await replyQQ({id:'app',secret:'x'},{group:true,to:'GROUP',messageId:'msg'},'已处理','7',signal);
  await replyWechat({host:'https://ilinkai.weixin.qq.com',owner:'user',token:'x'},{to:'user',context:'ctx'},'已处理','7',signal);
  assert.match(calls[1][0],/groups\/GROUP\/messages$/);assert.equal(calls[1][1].msg_id,'msg');
  assert.equal(calls[2][1].msg.to_user_id,'user');assert.equal(calls[2][1].msg.context_token,'ctx');
});
