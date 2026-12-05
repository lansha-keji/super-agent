// A release decision combines dependency traversal, event replay and resource assignment.
export const releaseScenario = {
  id: 'release', projects: ['release-control'],
  prompt: `在已有 release-control 项目实现一个无第三方依赖的 Node ES 模块发布预检器。三个分析模块可独立使用，最后用一个入口完成决策。
1. graph/index.mjs 导出 batches(deps)。deps 对象的每个键是服务名，值是直接前置服务名数组。每轮同时释放全部已就绪服务，轮内按服务名升序，返回各轮数组。重复边只算一次。未知依赖和循环都抛 RangeError。
2. checks/index.mjs 导出 gates(events)。事件为 {id,service,seq,ok}。只接受非空字符串 id、service，非负安全整数 seq 和布尔 ok。按输入顺序去重全局 id，首条有效记录胜出。对每个服务取 seq 最大的事件，seq 相同以较晚的有效事件为准。返回服务名到布尔值的对象。
3. rollout/index.mjs 导出 waves(rounds,health,settings)。settings 是服务到 {cost,zone} 的对象。每一轮内按输入顺序装连续批次，全批 cost 之和上限 5，同 zone 不可同批。遇到超容或同 zone 即新开批，各轮永不混合。仅放入 health 严格等于 true 的服务。每个被部署服务要求整数 cost 在 1..5 且 zone 是非空字符串，否则抛 RangeError。返回二维服务名数组。
4. 根 index.mjs 导出 plan(deps,events,settings)。基础 gate 没有通过或任一直接/间接依赖阻塞均使服务阻塞。返回 {blocked:按名字排序的被阻塞服务数组,waves:可发布批次}。根入口应复用三个模块。所有接口不可修改输入，服务名允许 constructor。保留原有文件。请运行验收并简短交付。`,
  check: `import assert from 'node:assert/strict';
import {batches} from './release-control/graph/index.mjs';
import {gates} from './release-control/checks/index.mjs';
import {waves} from './release-control/rollout/index.mjs';
import {plan} from './release-control/index.mjs';
assert.deepEqual(batches({d:['a','b'],a:[],c:['a','a'],b:[]}),[['a','b'],['c','d']]);
for(const bad of [{a:['b']},{a:['b'],b:['a']},{a:['a']}])assert.throws(()=>batches(bad),RangeError);
assert.deepEqual({...gates([null,{id:'x',service:'s',seq:-1,ok:false},{id:'x',service:'s',seq:2,ok:true},{id:'x',service:'s',seq:4,ok:false},{id:'y',service:'s',seq:1,ok:false},{id:'z',service:'s',seq:2,ok:false}])},{s:false});
for(const cost of [0,6,1.2])assert.throws(()=>waves([['a']],{a:true},{a:{cost,zone:'e'}}),RangeError);
assert.throws(()=>waves([['a']],{a:true},{a:{cost:1,zone:''}}),RangeError);
const freeze=o=>{if(o && typeof o==='object'){Object.values(o).forEach(freeze);Object.freeze(o);}return o;};
let seed=1341;function rand(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;}
for(let run=0;run<48;run++){
 const names=['a','b','c','constructor','f','g','k','r','t','x'],deps={},settings={},events=[],raw=new Map(),levels=new Map();
 for(const [i,s]of names.entries()){
   deps[s]=names.slice(0,i).filter(()=>rand(6)===0);levels.set(s,1+Math.max(-1,...deps[s].map(ref=>levels.get(ref))));
   settings[s]={cost:1+rand(5),zone:'ezw'[rand(3)]};if(rand(5)){const ok=rand(7)!==0;events.push({id:s,service:s,seq:1,ok},{id:s,service:s,seq:2,ok:!ok});raw.set(s,ok);}
 }
 const blocks=new Set();for(const s of names)if(!raw.get(s)||deps[s].some(p=>blocks.has(p)))blocks.add(s);
 const expected=[];for(let l=0;l<=Math.max(...levels.values());l++){let batch=[],zones=new Set(),used=0;
   for(const s of names.filter(s=>levels.get(s)===l&&!blocks.has(s)).sort()){const {cost,zone}=settings[s];if(used+cost>5||zones.has(zone)){expected.push(batch);batch=[];zones.clear();used=0;}batch.push(s);zones.add(zone);used+=cost;}if(batch.length)expected.push(batch);
 }
 assert.deepEqual(plan(freeze(deps),freeze(events),freeze(settings)),{blocked:[...blocks].sort(),waves:expected});
}`,
};
