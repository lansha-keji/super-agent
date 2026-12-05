// These are product contracts. The generated programs only see the public prompt and the existing client.
const cli = "import fs from 'node:fs';\nimport {run} from './index.mjs';\nconsole.log(JSON.stringify(run(JSON.parse(fs.readFileSync(0,'utf8')))));\n";

const transferExample = {legs:[
  {id:'ab',from:'A',to:'B',depart:1,arrive:3},{id:'bc',from:'B',to:'C',depart:4,arrive:7},
  {id:'direct',from:'A',to:'C',depart:5,arrive:9}],
  updates:[],queries:[{from:'A',to:'C',at:0,change:1,maxLegs:2}]};
export const transitScenario = {
  id:'transit-planner',projects:['transit-planner'],soloDevelopment:true,requiredHandoffs:{'transit-planner':[]},
  seed:{'transit-planner/cli.mjs':cli},preserve:['transit-planner/cli.mjs'],
  prompt:`在既有 transit-planner 项目由一名执行 Agent 独立开发离线时刻表规划器，全程自己实现、调试、写并运行 Node 回归测试后交付。保留现有 CLI，无第三方依赖。index.mjs 导出同步 run({legs,updates,queries})，返回每个查询的结果数组。按职责拆分时刻表更新、搜索与公共入口。
legs 为无序有效直达班次 {id,from,to,depart,arrive}，id 唯一，时间为非负整数分钟且 arrive>depart。updates 按顺序重放 {id,seq,cancelled,delay}，仅已知班次、非负安全整数 seq 和 delay、布尔 cancelled 有效。每班次取最大 seq，同 seq 后到者胜；delay 是基于原时刻的绝对延误，更新可恢复取消班次。禁止修改输入。
查询 {from,to,at,change,maxLegs} 全部有效，maxLegs 取 0..8。首班 depart>=at，每次换乘须 depart>=上一班 arrive+change；可等待，最多坐 maxLegs 班。优先选最早到达，再选班次数最少，再按班次 id 序列逐项按 JS 字符串升序。输出 {arrive,ids:[班次id]}，不可达返回 null，起终点相同返回 {arrive:at,ids:[]}。需要能处理大量具有相同到达时刻的候选线路，避免枚举全部路径。验证改点、取消恢复、班次并列、边界、既有 CLI 和多查询。项目内保留可重跑的 test.mjs，用 node test.mjs 执行。`,
  cliCases:[{entry:'transit-planner/cli.mjs',input:transferExample,expected:[{arrive:7,ids:['ab','bc']}]}],
  check:`import assert from 'node:assert/strict';
import {run} from './transit-planner/index.mjs';
import fs from 'node:fs';assert.ok(fs.statSync('transit-planner/test.mjs').size>0);
function oracle({legs,updates,queries}){
 const timetable=legs.flatMap(leg=>{
   const edit=updates.filter(u=>u && u.id===leg.id && Number.isSafeInteger(u.seq) && u.seq>=0 &&
     Number.isSafeInteger(u.delay) && u.delay>=0 && typeof u.cancelled==='boolean').sort((a,b)=>a.seq-b.seq).at(-1);
   return edit?.cancelled?[]:[{...leg,depart:leg.depart+(edit?.delay??0),arrive:leg.arrive+(edit?.delay??0)}];
 });
 return queries.map(q=>{
  const options=[];
  function visit(stop,time,ids){
   if(stop===q.to){options.push({arrive:time,ids});return;}
   if(ids.length===q.maxLegs)return;
   for(const leg of timetable)if(leg.from===stop && leg.depart>=time+(ids.length?q.change:0))visit(leg.to,leg.arrive,[...ids,leg.id]);
  }
  visit(q.from,q.at,[]);
  return options.sort((a,b)=>{const n=a.arrive-b.arrive || a.ids.length-b.ids.length;if(n)return n;
   const i=a.ids.findIndex((id,i)=>id!==b.ids[i]);return i<0?0:a.ids[i]<b.ids[i]?-1:1;})[0]??null;
 });
}
let state=717;const random=n=>((state=(Math.imul(state,1664525)+1013904223)>>>0)>>>8)%n;
for(let k=0;k<72;k++){
 const stops=['A','B','C','constructor'];const legs=Array.from({length:18},(_,i)=>{const depart=random(11);return {id:'s'+i,from:stops[random(4)],to:stops[random(4)],depart,arrive:depart+1+random(4)};});
 const updates=Array.from({length:14},()=>({id:'s'+random(20),seq:random(4),delay:random(5)-1,cancelled:!!random(2)}));
 const queries=Array.from({length:7},()=>({from:stops[random(4)],to:stops[random(4)],at:random(4),change:random(3),maxLegs:random(5)}));
 const input={legs,updates:[null,...updates],queries};const original=JSON.stringify(input);
 assert.deepEqual(run(input),oracle(input));assert.equal(JSON.stringify(input),original);
}
const legs=[];for(let i=0;i<8;i++)for(let j=0;j<12;j++)legs.push({id:i+'-'+j,from:String(i),to:String(i+1),depart:i*2,arrive:i*2+1});
assert.deepEqual(run({legs,updates:[],queries:[{from:'0',to:'8',at:0,change:1,maxLegs:8}]}),[{arrive:15,ids:Array.from({length:8},(_,i)=>i+'-0')}]);`,
};

const initial = {stock:{A:4},events:[{id:'a',at:0,op:'hold',order:'x',ttl:2,lines:[['A',3]]},{id:'b',at:2,op:'ship',order:'x'}]};
export const reservationScenario = {
  id:'reservation-ledger',projects:['reservation-ledger'],soloDevelopment:true,requiredHandoffs:{'reservation-ledger':[]},
  seed:{'reservation-ledger/cli.mjs':cli},preserve:['reservation-ledger/cli.mjs'],
  prompt:`在 reservation-ledger 由一名执行 Agent 独立交付可从快照续跑的库存预留系统。保留已有标准输入 CLI，使用无依赖 Node ES 模块。拆分状态转换、快照与兼容入口，并在项目保留 node test.mjs 可重跑测试。
index.mjs 同步导出 run({stock,events})、open(stock)、restore(snapshot)。open/restore 返回具有 apply(event)、view()、snapshot() 的实例。snapshot 任意可 JSON 往返的格式，恢复后继续执行要与未中断执行完全一致；同一快照能恢复两次独立使用。run 返回 {results:各 apply 的返回值数组,view:最终 view()}。view() 返回 {now,available:普通对象,holds:[{order,expires,lines}]}，holds 按 order 字符串升序，每个 lines 为按 SKU 升序的 [sku,qty] 数组。输入 stock 的键须始终保留，初始化 now=0。
事件格式为 {op,id,order,at}，op 取 hold、ship 或 cancel。hold 另含 ttl 与 lines。所有事件给出非空 id/order 与非负安全整数 at，按 at 不降序。先更新时间到 at，并释放 expires<=at 的全部活动预留，重复投递也推进时钟。随后若 id 已成功过返回 'duplicate'。hold 有正安全整数 ttl 和非空 lines，每行要求恰好 [已有非空 SKU,正安全整数数量]，同 SKU 先合计，不足、行非法、ttl/总量溢出或订单已活动则整单拒绝。hold 成功扣减可用，expires=at+ttl。ship 仅移除活动预留，cancel 同时归还库存；已结束的订单号可以再次预留。未知操作或无对应活动预留均拒绝。成功返回 'ok' 并记录 id，失败返回 'rejected' 且不占用 id。sku、订单和幂等键允许 constructor、__proto__。不得更改调用方输入，返回视图与快照不能影响内部状态。自己通过 CLI、重投、超时、原子回滚以及快照恢复测试再交付。`,
  cliCases:[{entry:'reservation-ledger/cli.mjs',input:initial,expected:{results:['ok','rejected'],view:{now:2,available:{A:4},holds:[]}}}],
  check:`import assert from 'node:assert/strict';import {run,open,restore} from './reservation-ledger/index.mjs';import fs from 'node:fs';assert.ok(fs.statSync('reservation-ledger/test.mjs').size>0);
const stock=Object.fromEntries([['__proto__',5],['constructor',7],['A',9]]);
let seed=18;const random=n=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)>>>8)%n;
function reference(events){
 let now=0;const holds=new Map(),seen=new Set(),free=new Map(Object.entries(stock));
 function release(h){for(const [k,v] of h.lines)free.set(k,free.get(k)+v);holds.delete(h.order);}
 const results=events.map(e=>{
  now=e.at;for(const h of holds.values())if(h.expires<=now)release(h);
  if(seen.has(e.id))return 'duplicate';
  const current=holds.get(e.order);
  if(e.op==='hold'){
   if(current || !Number.isSafeInteger(e.ttl)||e.ttl<=0||!Number.isSafeInteger(e.at+e.ttl)||!e.lines?.length)return 'rejected';
   const totals=new Map();for(const row of e.lines){if(!Array.isArray(row)||row.length!==2)return 'rejected';const [k,v]=row;if(!free.has(k)||!Number.isSafeInteger(v)||v<=0)return 'rejected';totals.set(k,(totals.get(k)??0)+v);}
   for(const [k,v]of totals)if(v>free.get(k))return 'rejected';
   for(const [k,v]of totals)free.set(k,free.get(k)-v);
   holds.set(e.order,{order:e.order,expires:e.at+e.ttl,lines:[...totals].sort(([a],[b])=>a<b?-1:1)});
  }else if(current && e.op==='ship')holds.delete(e.order);else if(current && e.op==='cancel')release(current);else return 'rejected';
  seen.add(e.id);return 'ok';
 });
 return {results,view:{now,available:Object.fromEntries(free),holds:[...holds.values()].sort((a,b)=>a.order<b.order?-1:1)}};
}
for(let i=0;i<32;i++){
 let at=0;const keys=Object.keys(stock);
 const events=Array.from({length:45},()=>({id:['__proto__','constructor','id'+random(19)][random(3)],order:['__proto__','constructor','q'+random(5)][random(3)],at:at+=random(2),op:['hold','hold','cancel','ship'][random(4)],ttl:1+random(6),lines:Array.from({length:1+random(3)},()=>[keys[random(keys.length)],1+random(4)])}));
 const orig=JSON.stringify({stock,events});const expected=reference(events);assert.deepEqual(run({stock,events}),expected);
 let engine=open(stock);
 for(const [n,e] of events.entries()){
  assert.equal(engine.apply(e),expected.results[n]);assert.deepEqual(engine.view(),reference(events.slice(0,n+1)).view);
  if(n%7===0){const snap=JSON.parse(JSON.stringify(engine.snapshot()));const fork=restore(snap);fork.apply({id:'fork-only',at:e.at+1000,op:'ship',order:'unused'});engine=restore(snap);
   const leaked=engine.view();leaked.available.A=-500;leaked.holds.length=0;assert.deepEqual(engine.view(),reference(events.slice(0,n+1)).view);}
 }
 assert.equal(JSON.stringify({stock,events}),orig);
}
const hold={id:'bad',op:'hold',at:1,order:'o',ttl:5,lines:[['A',2],['A',9]]};const events=[hold,{...hold,lines:[['A',3]]},{...hold,at:7},{...hold,id:'overflow',at:8,ttl:Number.MAX_SAFE_INTEGER}];assert.deepEqual(run({stock,events}),reference(events));`,
};
