// Each project starts with its deployed CLI and an example payload, but no implementation.
const cli = "import fs from 'node:fs';\nimport {run} from './index.mjs';\ntry { console.log(JSON.stringify(run(JSON.parse(fs.readFileSync(0,'utf8'))))); } catch(e) { console.error(e.message); process.exitCode=1; }\n";
function project(id,spec,sample,expected,check) {
  return {id,projects:[id],soloDevelopment:true,requiredHandoffs:{[id]:[]},
    seed:{[id+'/cli.mjs']:cli,[id+'/example.json']:JSON.stringify(sample)},preserve:[id+'/cli.mjs',id+'/example.json'],
    prompt:'在已有 '+id+' 项目只用一位执行 Agent 独立开发。原有 cli.mjs 和 example.json 要保留。用无依赖 Node ES 模块，index.mjs 导出同步 run(input)。交付完整实现、README.md 与 node test.mjs 可重跑的回归测试，自行调试并通过原 CLI 验收。\n'+spec,
    cliCases:[{entry:id+'/cli.mjs',input:sample,expected}],check:"import assert from 'node:assert/strict';import fs from 'node:fs';import {run} from './"+id+"/index.mjs';\nfor(const name of ['README.md','test.mjs'])assert.ok(fs.statSync('./"+id+"/'+name).size);\n"+check};
}
const sample={version:1,items:[['old','Old',[]],['b','Bee',['old']]],aliases:[['old','a']]};
export const catalogMigration=project('catalog-migration',
  `开发依赖目录迁移工具，从 v1 旧数据迁到 v2，能对 v2 再执行且结果相同。
v1 输入 {version:1,items:[[id,label,requires数组],...],aliases:[[old,new],...]}。标识和 label 均为非空字符串；可假定结构及类型合法。aliases 的来源唯一，可多对一并成链。解析每个 id 和依赖到别名链末端。任何别名环（即使无条目引用）抛 Error('alias cycle')。同一规范 id 的多个条目 label 必须相同，否则抛 Error('label conflict')，依赖取并集并剔除规范化后的自引用。没有条目的依赖抛 Error('missing dependency')，剩余依赖环抛 Error('dependency cycle')。错误优先级即上述顺序。
输出 {version:2,nodes:[{id,label,deps}],waves:[[id,...],...]}。nodes 按 id、deps 按字符串 JS 升序，waves 每一层同时取尽依赖已满足的节点，层内升序。v2 输入使用相同输出结构，重算 waves，规范排序且不改变调用方输入。保证 v2 的 nodes 来自合法 v1 输出，仅顺序和缓存 waves 可失准。键可以为 constructor/__proto__，至少支持 12000 层链且避免栈溢出。CLI 对错误须以非零退出并保留错误标识。请自行验证合并、可重复迁移、规模与错误优先级。`,sample,
  {version:2,nodes:[{id:'a',label:'Old',deps:[]},{id:'b',label:'Bee',deps:['a']}],waves:[['a'],['b']]},
  `for(let n=1;n<=64;n++){
 const nodes=Array.from({length:n},(_,i)=>{const id=i===0?'__proto__':i===1?'constructor':'p'+i;return {id,label:'L'+i,deps:[]};});
 const levels=[];const height=[];
 for(let i=0;i<n;i++){const parents=i?[Math.floor((i-1)/2),...(i>4?[i-4]:[])]:[];nodes[i].deps=[...new Set(parents.map(p=>nodes[p].id))].sort();height[i]=parents.length?1+Math.max(...parents.map(p=>height[p])):0;(levels[height[i]]??=[]).push(nodes[i].id);}
 const items=nodes.flatMap((v,i)=>[['old'+i,v.label,v.deps],['alias'+i,v.label,[v.id,...v.deps]]]).reverse();
 const aliases=nodes.flatMap((v,i)=>[['alias'+i,'old'+i],['old'+i,v.id]]);
 const expected={version:2,nodes:[...nodes].sort((a,b)=>a.id<b.id?-1:1),waves:levels.map(v=>v.sort())};
 for(const input of [{version:1,items,aliases},{version:2,nodes:[...nodes].reverse(),waves:[['stale']]}]){
 const copy=structuredClone(input);assert.deepEqual(run(input),expected);assert.deepEqual(input,copy);}
}
const cases=[[[['x','x',['missing']]], [['z','y'],['y','z']],'alias cycle'],
 [[['a','X',['missing']],['b','Y',[]]],[['b','a']],'label conflict'],
 [[['a','A',['b']],['b','B',['a','missing']]],[],'missing dependency'],
 [[['a','A',['b']],['b','B',['a']]],[],'dependency cycle']];
for(const [items,aliases,error] of cases)assert.throws(()=>run({version:1,items,aliases}),{message:error});
const size=12000;
const items=Array.from({length:size},(_,i)=>['k'+i,'x',i?['k'+(i-1)]:[]]);
const long=run({version:1,items,aliases:[]});
assert.deepEqual(long.waves,items.map(([id])=>[id]));
const aliases=Array.from({length:size},(_,i)=>['alias'+i,'alias'+(i+1)]);
const canonical=run({version:1,items:[['alias0','root',[]],['a','dependent',['alias5']]],aliases});
assert.deepEqual(canonical.waves,[['alias12000'],['a']]);
assert.deepEqual(canonical.nodes,[{id:'a',label:'dependent',deps:['alias12000']},{id:'alias12000',label:'root',deps:[]}]);`);
catalogMigration.cliCases.push({entry:'catalog-migration/cli.mjs',input:{version:1,items:[],aliases:[['a','a']]},expectedError:'alias cycle'});

export const capacityPlan=project('capacity-optimizer',
  `开发生产线排产优化器。输入 {slots:[{id,capacity,price}],jobs:[{id,units,earliest,latest,penalty}]}。slot 顺序即时间先后，窗口是从 0 开始、两端包含的数组下标。每个作业可按整数单位拆到窗口内不同 slot，各 slot 容量全局共享。每排一单位付对应 price，未排一单位付作业 penalty。所有数均为非负安全整数，窗口有效，id 各自在本类中唯一，允许 __proto__。测试输入保证所有乘积、成本和总成本为安全整数。每个输入至多 50 个作业和 50 个时段，units、capacity 可达 100 万。求全局最小总成本，不能展开每个单位，也不能用局部贪心替代全局优化。成本相同的最优解可任选。
返回 {cost,allocations:[{job,slot,units}],unfilled:[{job,units}]}，仅列正数，同一 job/slot 只出现一次，allocations 按输入作业顺序再按输入时段顺序，unfilled 按输入作业顺序。请按职责拆分模型、求解与结果校验；实现并导出 verify(input,plan)，对任意给定 plan 检查结构、排序、完整用量、窗口、容量和成本自洽性并返回布尔（不必证明最优）。输入不可修改。自测包含小规模穷举对照、局部贪心反例与大数。`,
  {slots:[{id:'a',capacity:1,price:1},{id:'b',capacity:1,price:2}],jobs:[{id:'flex',units:1,earliest:0,latest:1,penalty:10},{id:'fixed',units:1,earliest:0,latest:0,penalty:9}]},
  {cost:3,allocations:[{job:'flex',slot:'b',units:1},{job:'fixed',slot:'a',units:1}],unfilled:[]},
  `import {verify} from './capacity-optimizer/index.mjs';
function validate(input,plan) {
  const remaining=input.jobs.map(job=>job.units);
  const available=input.slots.map(slot=>slot.capacity);
  let previous=-1,cost=0;
  for (const allocation of plan.allocations) {
    const jobIndex=input.jobs.findIndex(job=>job.id===allocation.job);
    const slotIndex=input.slots.findIndex(slot=>slot.id===allocation.slot);
    const job=input.jobs[jobIndex];
    assert.ok(job && slotIndex>=job.earliest && slotIndex<=job.latest);
    assert.ok(Number.isSafeInteger(allocation.units) && allocation.units>0);
    const position=jobIndex*input.slots.length+slotIndex;
    assert.ok(position>previous);
    previous=position;
    remaining[jobIndex]-=allocation.units;
    available[slotIndex]-=allocation.units;
    cost+=allocation.units*input.slots[slotIndex].price;
  }
  assert.ok([...remaining,...available].every(n=>n>=0));
  const unfilled=input.jobs.flatMap((job,i)=>remaining[i]?[{job:job.id,units:remaining[i]}]:[]);
  assert.deepEqual(plan.unfilled,unfilled);
  for (const [i,units] of remaining.entries()) cost+=units*input.jobs[i].penalty;
  assert.equal(plan.cost,cost);
}
// Unit-by-unit enumeration is intentionally independent of the production solver.
function optimum(input) {
  const free=input.slots.map(slot=>slot.capacity);
  function search(jobIndex,units) {
    if(jobIndex===input.jobs.length)return 0;
    if(!units)return search(jobIndex+1,input.jobs[jobIndex+1]?.units);
    const job=input.jobs[jobIndex];
    let best=job.penalty+search(jobIndex,units-1);
    for(let i=job.earliest;i<=job.latest;i++){
      if(!free[i])continue;
      free[i]--;
      best=Math.min(best,input.slots[i].price+search(jobIndex,units-1));
      free[i]++;
    }
    return best;
  }
  return search(0,input.jobs[0]?.units);
}
let state=213;const r=n=>((state=(Math.imul(state,1664525)+1013904223)>>>0)>>>8)%n;
for(let k=0;k<96;k++){const slots=Array.from({length:3},(_,i)=>({id:i===0?'__proto__':'s'+i,capacity:r(4),price:r(7)}));
 const jobs=Array.from({length:3},(_,i)=>{const earliest=r(3);return {id:i===0?'constructor':'j'+i,units:r(4),earliest,latest:earliest+r(3-earliest),penalty:r(10)};});
 const x={jobs,slots},copy=structuredClone(x),p=run(x);validate(x,p);assert.equal(p.cost,optimum(x));assert.equal(verify(x,p),true);for(const bad of [null,{...p,cost:p.cost+1},{...p,allocations:[...p.allocations,{job:'unknown',slot:'bad',units:1}]}])assert.equal(verify(x,bad),false);assert.deepEqual(x,copy);}
const fixture={slots:[{id:'s',price:2,capacity:2},{id:'t',price:3,capacity:2}],
 jobs:[{id:'a',units:2,earliest:0,latest:0,penalty:9},{id:'b',units:2,earliest:0,latest:1,penalty:7}]};
const a={job:'a',slot:'s',units:2}, b={job:'b',slot:'t',units:2};
const feasible={cost:10,allocations:[a,b],unfilled:[]};
assert.equal(verify(fixture,feasible),true);
assert.equal(verify(fixture,{cost:32,allocations:[],unfilled:[{job:'a',units:2},{job:'b',units:2}]}),true);
for(const invalid of [
 {...feasible,allocations:[b,a]},
 {...feasible,allocations:[{...a,units:1},{...a,units:1},b]},
 {cost:12,allocations:[{...a,slot:'t'},b],unfilled:[]},
 {cost:8,allocations:[a,{...b,slot:'s'}],unfilled:[]},
 {cost:11,allocations:[{...a,slot:'t'},{...b,slot:'s',units:1},{...b,units:1}],unfilled:[]},
 {...feasible,unfilled:[{job:'a',units:0}]},
 {...feasible,allocations:[a,{...b,units:1}]},
 {cost:32,allocations:[],unfilled:[{job:'b',units:2},{job:'a',units:2}]},
])assert.equal(verify(fixture,invalid),false);
const slots=Array.from({length:50},(_,i)=>({id:'s'+i,price:i,capacity:1000000}));
const jobs=slots.map((s,i)=>({id:'j'+i,earliest:i,latest:49,units:1000000,penalty:1000}));const x={slots,jobs},p=run(x);validate(x,p);assert.equal(p.cost,1225000000);assert.equal(verify(x,p),true);`);
