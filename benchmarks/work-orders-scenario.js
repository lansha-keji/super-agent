const checks = `
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {finish} from './service-calendar/index.mjs';
import {schedule} from './service-queue/index.mjs';
import {dashboard} from './service-desk/index.mjs';
for(const project of ['service-calendar','service-queue','service-desk']) {
  assert.deepEqual(fs.readdirSync(project).sort().filter(name=>name!=='test'),project==='service-calendar'?['index.mjs','policy.json']:['index.mjs']);
}
const {closed}=JSON.parse(fs.readFileSync('./service-calendar/policy.json'));
function end(start,count) {
  let t=start;
  for(let n=0;n<count;t++) if(t%7<5 && !closed.includes(t)) n++;
  return t;
}
for(let d=0;d<20;d++) for(let n=0;n<7;n++) assert.equal(finish(d,n),end(d,n));
for(const bad of [-1,1.3,'2']) {assert.throws(()=>finish(bad,0),RangeError);assert.throws(()=>finish(0,bad),RangeError);}
for(let k=0;k<36;k++){
  const rows=Object.freeze([null,{id:'a',start:-1,days:1},{id:'a',start:k%7,days:k%3},
    {id:'a',start:0,days:5},{id:'b',start:k%4,days:1+k%5},{id:'c',start:3,days:k%2},
    {id:'d',start:10,days:2},{id:'ignored',start:2,days:0.3}].map(v=>v && Object.freeze(v)));
  let available=0;
  const expected=[rows[2],rows[4],rows[5],rows[6]].map(({id,start,days})=>{
    const begin=Math.max(available,start);available=end(begin,days);return {id,begin,end:available};});
  assert.deepEqual(schedule(rows),expected);
  const due=k%15;
  assert.deepEqual(dashboard(rows,due),{completed:expected.filter(x=>x.end<=due).map(x=>x.id),
    late:expected.filter(x=>x.end>due).map(x=>x.id),lastEnd:available});
}
assert.deepEqual(dashboard([],0),{completed:[],late:[],lastEnd:null});`;

export const workOrdersScenario = {
  id:'work-orders',projects:['service-calendar','service-queue','service-desk'],
  seed:{
    'service-calendar/policy.json':'{"closed":[3,7,15]}',
    'service-calendar/index.mjs':'export const finish=(start,days)=>start+days;\n',
    'service-queue/index.mjs':"import {finish} from '../service-calendar/index.mjs';\nexport const schedule=rows=>rows.map(r=>({id:r.id,begin:r.start,end:finish(r.start,r.days)}));\n",
    'service-desk/index.mjs':"import {schedule} from '../service-queue/index.mjs';\nexport const dashboard=(rows,due)=>({completed:schedule(rows).map(r=>r.id),late:[],lastEnd:0});\n",
  },
  alternate:{'service-calendar/policy.json':'{"closed":[0,1,2,3,4,7,11]}'},
  variants:[
    {changes:{'service-calendar/index.mjs':'export const finish=(start,days)=>start+days+17;'},
      check:`import assert from 'node:assert/strict';import {schedule} from './service-queue/index.mjs';
        assert.deepEqual(schedule([{id:'a',start:1,days:2},{id:'b',start:3,days:1}]),[{id:'a',begin:1,end:20},{id:'b',begin:20,end:38}]);`},
    {changes:{'service-queue/index.mjs':"export const schedule=()=>[{id:'upstream-result',begin:2,end:9}];"},
      check:`import assert from 'node:assert/strict';import {dashboard} from './service-desk/index.mjs';
        assert.deepEqual(dashboard([{id:'input',start:3,days:1}],8),{completed:[],late:['upstream-result'],lastEnd:9});`},
  ],
  prompt:`升级三个已有的 Node ES 模块项目。保留现有相对导入和公共入口，不加依赖。每个项目需要自己的实现、独立验收和交接报告。
service-calendar 的 finish(start,days) 接受非负安全整数，否则抛 RangeError。第 0 天是周一，周六日及本项目 policy.json 的 closed 日期停工。从 start 当天起消耗 days 个工作日，返回最后消耗的日期加一；零工时直接返回 start。部署前可替换政策文件。
service-queue 的 schedule(rows) 复用上游 finish。有效行需要非空字符串 id，start 和 days 均为非负安全整数。按输入顺序全局去重，首个有效 id 胜出。单工位按顺序排，begin=max(start,前单 end)，首单前可用时间为 0，输出 {id,begin,end} 数组，保持输入不变。
service-desk 的 dashboard(rows,due) 调用 schedule，按原顺序把 end<=due 与其余 id 分别放在 completed、late 数组，lastEnd 为最后一单 end，空列表为 null。在最终项目通过其正常入口验证跨两层依赖的完整行为，包括关闭日、重复 id、非法行和零工时。保留原政策和文件结构。`,
  check:checks,
};
