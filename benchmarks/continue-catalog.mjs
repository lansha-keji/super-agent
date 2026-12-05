import {catalogMigration} from './long-development.js';
import {continueRelease} from './release-runner.mjs';

const prompt = `在 catalog-migration 原来的同一个执行会话继续第二次发布，只用原来那一位执行 Agent。保留第一次发布的全部行为和原 CLI。在 index.mjs 额外导出同步 applyBatch(base,ops)。base 是第一次发布的规范 v2 输出。ops 依序执行，格式为 {op:"set",id,label,deps} 或 {op:"remove",id}，输入字段结构合法。set 整体替换该节点，依赖按 v1 的相同规则去重、排除自引用和排序。remove 删除该 id，删除不存在的 id 是空操作。容许批次中间临时悬空或成环，只对最终图校验，错误标识和优先级沿用第一次发布。整个过程不改变任何输入，失败不能留下部分更新。
返回 {catalog,impacted,undo}。catalog 为规范 v2。比较新旧规范节点的 id、label、deps，找出新增、删除和发生实质变化的节点。impacted 是这些节点，以及在旧图或新图任一图里直接或间接依赖这些节点的所有 id 的并集，按 JS 字符串升序。两张图分别计算可达集再取并集。undo 为相同格式的操作数组，把它作为下一批操作施加到 catalog 后必须准确恢复 base。空批次和无实质变动的批次应给出空 impacted 和空 undo。要求在 12000 层链上对首节点改名时也能工作。补充 README 和可用 node test.mjs 运行的回归测试。完成后一起复验两个版本。`;

const check = `
import {applyBatch} from './catalog-migration/index.mjs';
function exercise(base,ops,items,impacted) {
  const before=structuredClone({base,ops});
  const result=applyBatch(base,ops);
  assert.deepEqual(result.catalog,run({version:1,items,aliases:[]}));
  assert.deepEqual(result.impacted,[...impacted].sort());
  assert.ok(Array.isArray(result.undo));
  if(!impacted.length) assert.deepEqual(result.undo,[]);
  assert.deepEqual(applyBatch(result.catalog,result.undo).catalog,base);
  assert.deepEqual({base,ops},before);
}
const original=[['a','A',[]],['b','B',['a']],['c','C',['b']],['u','U',[]]];
const base=run({version:1,items:original,aliases:[]});
exercise(base,[],original,[]);
exercise(base,[{op:'set',id:'b',label:'B',deps:['a','a','b']},{op:'remove',id:'absent'}],original,[]);
exercise(base,[{op:'remove',id:'a'},{op:'set',id:'b',label:'B',deps:['new']},
  {op:'set',id:'new',label:'New',deps:[]}],
  [['c','C',['b']],['b','B',['new']],['new','New',[]],['u','U',[]]],['a','b','c','new']);
exercise(base,[{op:'set',id:'a',label:'A',deps:['b']},{op:'set',id:'b',label:'B',deps:[]}],
  [['a','A',['b']],['b','B',[]],['c','C',['b']],['u','U',[]]],['a','b','c']);
const before=structuredClone(base);
for(const [ops,msg] of [
 [[{op:'remove',id:'b'}],'missing dependency'],
 [[{op:'set',id:'a',label:'A',deps:['c']}],'dependency cycle'],
 [[{op:'set',id:'a',label:'A',deps:['b','lost']}],'missing dependency']
]){
 const copy=structuredClone(ops);
 assert.throws(()=>applyBatch(base,ops),{message:msg});
 assert.deepEqual(base,before); assert.deepEqual(ops,copy);
}
const chain=Array.from({length:12000},(_,i)=>[String(i),'L',i?[String(i-1)]:[]]);
const initial=run({version:1,items:chain,aliases:[]});
exercise(initial,[{op:'set',id:'0',label:'Root',deps:[]}],[['0','Root',[]],...chain.slice(1)],chain.map(([id])=>id));
`;
const scenario={...catalogMigration,check:catalogMigration.check+'\n'+check};
await continueRelease(catalogMigration,scenario,prompt);
