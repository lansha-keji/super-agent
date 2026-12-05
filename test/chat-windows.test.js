import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatWindows, appendedLines } from '../src/chat-windows.js';
import { Messaging } from '../src/messaging.js';

test('uses the first screen as baseline, follows the scrolling tail and resets on loss of overlap',()=>{
  assert.deepEqual(appendedLines(undefined,['旧记录']),[]);
  assert.deepEqual(appendedLines(['甲','乙'],['乙','丙']),['丙']);
  assert.deepEqual(appendedLines(['丙'],['甲','乙']),[]);
  assert.deepEqual(appendedLines([],['我刚发出的消息']),['我刚发出的消息']);
});

test('local mode opens its picker without creating a bot pairing session',()=>{
  const m=new Messaging({platforms:{qq:{},wechat:{}},hasSecret:()=>false});
  let opened=false;
  const tool=m.connectionTool(()=>assert.fail(),()=>{opened=true});
  tool.run({channels:['qq','wechat'],mode:'local_window'},{signal:new AbortController().signal});
  assert.ok(opened);
  assert.equal(m.state('qq').phase,'offline');
});

test('stop invalidates in-flight OCR and only fresh window text enters the inbox',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const w={channel:'qq',id:9,pid:22,width:500,height:300,title:'群聊'};
  let calls=0;
  const last=Promise.withResolvers(), delivered=[];
  const read=async ([op])=>{
    if (op==='list') return [w];
    calls++;
    if (calls===1) return ['原有文字'];
    if (calls===2) return ['原有文字','刚发出的文字'];
    return last.promise;
  };
  const win=new ChatWindows({receive:(...args)=>delivered.push(args)},()=>{},read);
  await win.list();
  await win.start(9,[0,0,1,0.7]);
  assert.equal(delivered.length,0);
  t.mock.timers.tick(2000); await new Promise(setImmediate);
  assert.equal(delivered[0][0],'qq-window');
  assert.equal(delivered[0][2][0].text,'刚发出的文字');
  t.mock.timers.tick(2000);
  win.close();last.resolve(['刚发出的文字','已停止']);await new Promise(setImmediate);
  assert.equal(delivered.length,1);
  assert.deepEqual(win.state(),[]);
});

test('scoped multiselect cancels only removed chats, including their outstanding reads',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const make=(id,channel)=>({id,channel,pid:123,width:500,height:300,title:'群 '+id});
  const a=make(11,'wechat'), b=make(12,'wechat'), q=make(21,'qq'), area=[0,0,1,0.8];
  const readCount=new Map(),messages=[];
  const pending=Promise.withResolvers();
  const read=async([op,,id])=>{
    if (op==='list') return [a,b,q];
    const count=1+(readCount.get(id)||0);readCount.set(id,count);
    if (count===2 && id===11) await pending.promise;
    return Array.from({length:count},(_,i)=>id+'-'+i);
  };
  const windows=new ChatWindows({receive:(ch,account,batch)=>messages.push(...batch.map(m=>m.text))},()=>{},read);
  await windows.list();
  const pick=(channels,ws)=>windows.select(channels,ws.map(window=>({window,area})));
  await pick(['wechat','qq'],[a,b,q]);
  await pick(['wechat'],[a,b]);
  assert.equal(readCount.get(12),1);
  t.mock.timers.tick(2000);await new Promise(setImmediate);
  await pick(['wechat'],[b]);pending.resolve();await new Promise(setImmediate);
  assert.deepEqual(windows.state().map(w=>w.id),[12,21]);
  assert.deepEqual(messages.sort(),['12-1','21-1']);
  await assert.rejects(pick(['wechat'],[q]),/所选窗口/);
  assert.deepEqual(windows.state().map(w=>w.id),[12,21]);
  await pick(['wechat'],[]);assert.deepEqual(windows.state().map(w=>w.id),[21]);
  windows.close();
});

test('sidebar follows selected labels across row reordering and drops unexpected previews',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const w={id:1,channel:'wechat',pid:11,title:'微信',width:800,height:600},area=[0,0,0.3,0.6];
  const readArgs=[],received=[];
  const win=new ChatWindows({receive:(_ch,_id,items)=>received.push(...items.map(m=>m.text))},()=>{},async args=>{
    if(args[0]==='list') return [w];
    if(args[0]==='names') return ['甲群','乙群'];
    readArgs.push(JSON.parse(args.at(-1)));
    return readArgs.length===1?{'甲群':'old','乙群':'x'}:{'乙群':'private','甲群':'new'};
  });
  await win.list();await win.names(w,area,2);
  const pick=names=>win.select(['wechat'],[{window:w,area,sidebar:{rows:2,names}}]);
  await assert.rejects(pick(['丙群']),/识别/);
  await pick(['甲群']);
  t.mock.timers.tick(2000);await new Promise(setImmediate);
  assert.deepEqual(received,['甲群 · new']);
  assert.deepEqual(readArgs,[['甲群'],['甲群']]);
  win.close();
});
