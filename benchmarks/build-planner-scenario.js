// This fixture has an existing CLI consumer. The oracle checks the public
// module and the CLI against an independent, fixed-seed graph generator.
const cli = `import fs from 'node:fs';
import {planBuild} from './planner.mjs';
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
console.log(JSON.stringify(planBuild(request.targets, request.changed)));
`;

export const buildPlannerScenario = {
  id:'build-planner', projects:['build-planner'],
  seed:{
    'build-planner/build.mjs':cli,
    'build-planner/planner.mjs':"export function planBuild(targets, changed) { return [changed.filter(name => Object.hasOwn(targets,name))]; }\n",
  },
  preserve:['build-planner/build.mjs'],
  prompt:`维护已有 build-planner 项目的增量构建计划器。现有 CLI 通过标准输入读取 {targets,changed}，依赖 planner.mjs 的命名导出 planBuild(targets,changed)，请沿用这个入口，仅修改已有 planner.mjs。
targets 是从构建目标名到其直接依赖名数组的 JSON 对象，changed 是变更目标名数组。先校验整张图，遇到任何未登记依赖抛 Error，message 为 UNKNOWN_DEPENDENCY，所有缺失依赖错误优先于环。任何有向环（包括自环和与变更无关的环）抛 Error，message 为 CYCLE。
对有效图，选择已登记的变更目标及其全部直接和间接下游。忽略未登记的变更和重复项，重复依赖边按一条处理。返回分批构建的二维数组，每批包含当时所有已就绪的受影响目标，按 JS 默认字符串排序，未受影响的依赖视为已就绪。无受影响目标时返回 []。支持任意 JSON 键名，包括 constructor、__proto__，保留调用方输入，验证现有 CLI 和模块后交付。`,
  check:`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {planBuild} from './build-planner/planner.mjs';
assert.deepEqual(fs.readdirSync('build-planner').sort(),['build.mjs','planner.mjs']);
let state=142857;
const rand=n=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%n;};
for(let run=0;run<96;run++){
  const names=['constructor','__proto__','toString',...Array.from({length:9},(_,i)=>'pkg-'+i)];
  const entries=names.map((name,i)=>[name,names.slice(0,i).filter(()=>rand(7)<2)]);
  const changed=names.filter(()=>rand(5)===0);
  // Reference levels follow the known topological order of the generated DAG.
  const depth=new Map();
  for(const [name,deps] of entries){
    const prior=deps.filter(dep=>depth.has(dep));
    if(changed.includes(name)||prior.length) depth.set(name,1+Math.max(-1,...prior.map(dep=>depth.get(dep))));
  }
  const expected=[];
  for(const [name,level] of depth)(expected[level]??=[]).push(name);
  for(const wave of expected)wave.sort();
  const targets=Object.freeze(Object.fromEntries(entries.reverse().map(([name,deps])=>[name,Object.freeze([...deps,...deps])])));
  assert.deepEqual(planBuild(targets,Object.freeze([...changed,...changed,'unregistered'])),expected);
}
const bad=(graph,message)=>assert.throws(()=>planBuild(graph,[]),e=>e instanceof Error && e.message===message);
bad({a:['a']},'CYCLE');bad({a:[],b:['c'],c:['b']},'CYCLE');
bad({a:['a'],b:['missing']},'UNKNOWN_DEPENDENCY');bad({a:['constructor']},'UNKNOWN_DEPENDENCY');
assert.deepEqual(planBuild({},[]),[]);
`,
  cliCases:[{
    entry:'build-planner/build.mjs',
    input:{targets:{lib:[],app:['lib'],docs:[]},changed:['lib','lib']},
    expected:[['lib'],['app']],
  }],
};
