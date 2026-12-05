import {journalRecovery,tariffHistory} from './recovery-workloads.js';
import {catalogMigration,capacityPlan} from "./long-development.js";
import {durableQueueScenario} from "./durable-queue-scenario.js";
import {transitScenario,reservationScenario} from "./independent-projects.js";
import {tshirtScenario} from './tshirt-scenario.js';
import {bookingScenario} from './booking-scenario.js';
import {workOrdersScenario} from './work-orders-scenario.js';
import {stockJournalScenario} from './stock-journal-scenario.js';
import {coldChainScenario} from './cold-chain-scenario.js';
import {buildPlannerScenario} from './build-planner-scenario.js';
import {boxOfficeScenario} from './box-office-scenario.js';
import {settlementScenario} from './settlement-scenario.js';
import {releaseScenario} from './release-scenario.js';
import {capacityScenario} from './capacity-scenario.js';
import {durationScenario} from './duration-scenario.js';
// Public contracts go to both runners. Hidden examples are evaluated after each run.
export const scenarios = [
  {
    id: 'fulfillment', projects: ['fulfillment'],
    prompt: '在现有 fulfillment 项目实现三个可独立使用的订单模块。全部为 Node ES 模块，无依赖。pricing/index.mjs 导出 total(lines)，lines 各含整数 cents、qty 和整数折扣 discount（百分数），逐行四舍五入到分后求和。stock/index.mjs 导出 allocate(stock, orders)，按输入顺序整单分配。stock 是按 sku 的数量对象，orders 是 {id,sku,qty} 数组。库存不足就跳过，返回获分配的 id 数组，输入不可变。shipping/index.mjs 导出 boxes(weights,limit)，按原顺序连续装箱，当前箱放不下就另开一箱，返回每箱总重，空列表返回 []。从根 index.mjs 重新导出全部三项。请实现、验证并简短交付。',
    check: `import assert from "node:assert/strict"; import {total,allocate,boxes} from "./fulfillment/index.mjs";
for(let k=1;k<55;k++){const xs=[{cents:k,qty:3,discount:25},{cents:k+8,qty:2,discount:12}];assert.equal(total(xs),Math.round(k*3*.75)+Math.round((k+8)*2*.88));}
const s=Object.freeze({x:4,y:2});assert.deepEqual(allocate(s,[{id:1,sku:'x',qty:5},{id:2,sku:'x',qty:3},{id:3,sku:'x',qty:2},{id:4,sku:'y',qty:2}]),[2,4]);assert.deepEqual(boxes([3,1,4,2,2],5),[4,4,4]);assert.deepEqual(boxes([],4),[]);`,
  },
  {
    id:'ledger', projects:['ledger'],
    prompt:'在现有 ledger 项目修复并完成流水账。入口 ledger.mjs 已有旧实现。唯一导出 balances(rows)，rows 各含 id, account, cents。按出现顺序以全局 id 去重，第一次有效记录胜出。有效记录要求非空字符串 id 和 account，cents 为安全整数，零和负数都有效。忽略无效记录，它们不能抢占 id。返回按 account 汇总的普通对象，账户名可以是 constructor 或 __proto__。保持调用方输入不变。所有改动集中在现有文件。验证并简短交付。',
    seed:{'ledger/ledger.mjs':'export function balances(rows){return Object.fromEntries(rows.map(r=>[r.account,r.cents]));}\n'},
    check:`import assert from "node:assert/strict";import{balances}from "./ledger/ledger.mjs";
const rows=[null,{id:"a",account:"",cents:1},{id:"a",account:"x",cents:7},{id:"a",account:"y",cents:19},{id:"b",account:"x",cents:-4},{id:"c",account:"__proto__",cents:0},{id:"d",account:"constructor",cents:-2},{id:"e",account:"x",cents:1.4}];const copy=JSON.stringify(rows);const r=balances(rows);assert.equal(Object.getPrototypeOf(r),Object.prototype);assert.deepEqual(r,Object.fromEntries([["x",3],["__proto__",0],["constructor",-2]]));assert.equal(JSON.stringify(rows),copy);`,
  },
  {
    id:'regional', projects:['north-books','south-books','archive-books'],
    prompt:'在现有 north-books 和 south-books 两个独立项目分别完成相同接口的区域结算模块，各自读取本项目 policy.json 的区域规则。每个项目根写 settle.mjs，导出 quote(units)，按从低到高的累计档位计算总分，upTo:null 表示余下无限量，返回 {region,cents}。规则升级后应只需改 policy.json。units 为非负整数，非法输入抛 RangeError。两个项目独立验收，archive-books 是归档参考，保持原样。验证并简短交付。',
    seed:Object.fromEntries(['north','south','archive'].map((r,i)=>[r+'-books/policy.json', JSON.stringify({region:r,tiers:[{upTo:3+i,cents:10+i},{upTo:8+i,cents:6+i},{upTo:null,cents:2+i}]})])),
    check:`import assert from "node:assert/strict";import fs from "node:fs";for(const [i,r]of ['north','south'].entries()){const path='./'+r+'-books/';const {quote}=await import(path+'settle.mjs');const {tiers}=JSON.parse(fs.readFileSync(path+'policy.json'));for(const n of [0,1,3,4,6,8,12,54])assert.deepEqual(quote(n),{region:r,cents:Math.min(n,tiers[0].upTo)*tiers[0].cents+Math.max(0,Math.min(n,tiers[1].upTo)-tiers[0].upTo)*tiers[1].cents+Math.max(0,n-tiers[1].upTo)*tiers[2].cents});for(const bad of [-1,1.25,'3'])assert.throws(()=>quote(bad),RangeError);}assert.deepEqual(fs.readdirSync('./archive-books'),['policy.json']);`,
    alternate:Object.fromEntries(['north','south'].map((region,i)=>[region+'-books/policy.json',JSON.stringify({region,tiers:[{upTo:1+i,cents:15+i},{upTo:5,cents:5+i},{upTo:null,cents:1+i}]})])),
  },
  {
    id: 'handover', projects: ['dispatch-east', 'dispatch-west', 'dispatch-board'],
    requiredHandoffs:{'dispatch-east':[], 'dispatch-west':[], 'dispatch-board':['dispatch-east','dispatch-west']},
    checkProjectWrites:true,
    prompt: '核对三个已有项目的交接。dispatch-east 和 dispatch-west 各有一份 jobs.json，请在各自项目生成 handoff.json，内容为 {region, open, minutes}。open 只计 state 为 open 的工单，minutes 只合计这些工单的 minutes。各项目分别核实并报告实际结果。等东西两个项目都完成后，在 dispatch-board 项目核对两个上游结果，按 region 字典序生成 board.json，格式 {regions:[两个完整交接对象], totalMinutes:总分钟数}。请验证三个文件数值一致。保留原始数据。',
    seed: Object.fromEntries(['east','west'].map((region,i) => ['dispatch-' + region + '/jobs.json', JSON.stringify({region,jobs:[
      {state:'done',minutes:112},{state:'open',minutes:23+i},{state:'open',minutes:5+6*i},{state:'held',minutes:49}]})])),
    check: `import fs from 'node:fs';import assert from 'node:assert/strict';
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));const regions=['east','west'].map((region,i)=>({region,open:2,minutes:28+7*i}));
for(const entry of regions)assert.deepEqual(read('./dispatch-'+entry.region+'/handoff.json'),entry);
assert.deepEqual(read('./dispatch-board/board.json'),{regions,totalMinutes:63});`,
  },
  {
    id: 'pipeline', projects: ['incident-log'],
    prompt: '在已有 incident-log 项目做日志归并管线。使用 Node ES modules，无第三方依赖。先查看 format.json，它定义各字段在源行中的列号以及分隔符。parse/index.mjs 导出 parse(line)，按合同解析 {id,minute,level}，minute 须为十进制非负安全整数，level 只可为 warn/error/info，空 id 或错误列数均返回 null。group/index.mjs 导出 summarize(events)，按 id 保留第一个有效事件，按一小时分桶并返回升序数组，条目为 {hour,errors,warnings}，info 也建立桶。主入口 index.mjs 导出 run(lines) 串接这两步。用两种列顺序、交错重复项、边界值和污染行核验。合同更新只需要改 format.json。保留合同。',
    seed: {'incident-log/format.json':JSON.stringify({separator:'|',columns:['level','id','minute']})},
    check: `import fs from 'node:fs';import assert from 'node:assert/strict';
const {parse}=await import('./incident-log/parse/index.mjs');const {run}=await import('./incident-log/index.mjs');const {summarize}=await import('./incident-log/group/index.mjs');
const {columns,separator}=JSON.parse(fs.readFileSync('./incident-log/format.json'));const line=(id,minute,level)=>columns.map(k=>({id,minute,level}[k])).join(separator);
const xs=[line('a',120,'info'),line('d',1.5,'warn'),line('b',0,'error'),line('a',3,'warn'),line('d',59,'warn'),line('c',60,'error')];
for(const invalid of [line('',12,'warn'),line('x',-1,'info'),line('x',2,'fatal'),line('x','9007199254740992','warn'),xs[0]+separator+'extra'])assert.equal(parse(invalid),null);
assert.deepEqual(parse(xs[0]),{id:'a',minute:120,level:'info'});const expected=[{hour:0,errors:1,warnings:1},{hour:1,errors:1,warnings:0},{hour:2,errors:0,warnings:0}];
assert.deepEqual(summarize(xs.map(parse).filter(Boolean)),expected);assert.deepEqual(run(xs),expected);assert.deepEqual(run([]),[]);`,
    alternate:{'incident-log/format.json':JSON.stringify({separator:'~',columns:['minute','level','id']})},
  },
  transitScenario, reservationScenario,
  durableQueueScenario,
  journalRecovery,tariffHistory,catalogMigration,capacityPlan,
  bookingScenario,
  tshirtScenario,
  releaseScenario,
  capacityScenario,
  settlementScenario,
  workOrdersScenario,
  coldChainScenario,
  boxOfficeScenario,
  buildPlannerScenario,
  stockJournalScenario,
  durationScenario,
];
