// Independent interval arithmetic and allocation libraries with an existing CLI consumer.
const input = {end:10,busy:[[2,5]],jobs:[{id:'a',size:4},{id:'b',size:2},{id:'c',size:2}]};
const cli = 'booking-desk/cli.mjs';
const expected = [{id:'a',start:5},{id:'b',start:0},{id:'c',start:null}];
export const bookingScenario = {
  id:'booking', projects:['room-calendar','room-queue','booking-desk','booking-archive'],
  requiredHandoffs:{'room-calendar':[], 'room-queue':[], 'booking-desk':['room-calendar','room-queue']},
  checkProjectWrites:true,
  seed:{
    'room-calendar/index.mjs':'export const free=(end,busy)=>[[0,end]];\n',
    'room-queue/index.mjs':'export const assign=(windows,jobs)=>[];\n',
    'booking-desk/index.mjs':'export const book=request=>[];\n',
    [cli]:"import fs from 'node:fs';\nimport {book} from './index.mjs';\nconsole.log(JSON.stringify(book(JSON.parse(fs.readFileSync(0,'utf8')))));\n",
    'booking-archive/v1.txt':'archived\n',
  },
  preserve:[cli,'booking-archive/v1.txt'],
  prompt:`升级房间预订系统。room-calendar 和 room-queue 是独立库，可并行开发。各自在原有 index.mjs 实现、验证并在对话中汇报。两库分别通过验收后，booking-desk 在自己的 index.mjs 做集成验收。原 CLI 和 booking-archive 保持原样，不添加依赖。
room-calendar 导出 free(end,busy)。end 是非负安全整数，否则抛 RangeError。有效占用为两个安全整数构成的半开区间 [start,stop)，start<stop。忽略非法项，把有效占用裁到 [0,end)，合并重叠与相接区间，返回剩余最大连续空档的升序数组。注意大数端点，避免按分钟展开。
room-queue 导出 assign(windows,jobs)。windows 是升序且互不相接的非负整数半开空档。jobs 按输入顺序处理，有效项要求非空字符串 id、正安全整数 size。全局保留首条有效 id；即使放不下，也占用该 id。对每条有效任务找最早能连续放下它的空档，从空档左端消耗 size，不能拆分，放不下不消耗。返回 [{id,start}]，放不下 start 为 null。输入不可变。
booking-desk 导出 book({end,busy,jobs})，调用两个已交付的库，把 free 的实际结果和 jobs 交给 assign，返回其结果。通过既有标准输入 CLI 验证从请求到输出。保持调用方输入不变。`,
  check:`import assert from 'node:assert/strict';
import fs from 'node:fs';
import {free} from './room-calendar/index.mjs';
import {assign} from './room-queue/index.mjs';
import {book} from './booking-desk/index.mjs';
assert.deepEqual(fs.readdirSync('booking-archive'),['v1.txt']);
const max=Number.MAX_SAFE_INTEGER;
for(const bad of [-1,1.5,'3',NaN,Infinity,max+1]) assert.throws(()=>free(bad,[]), RangeError);
assert.deepEqual(free(12,[[2,5],[4,8],[8,9],[-2,1],[10,50]]),[[1,2],[9,10]]);
const invalidJobs=[{id:17,size:1},{id:'n',size:-1},{id:'n',size:1.5},{id:'n',size:'2'},
  {id:'n',size:Infinity},{id:'n',size:max+1},{id:'n',size:2}];
assert.deepEqual(assign([[1,3]],invalidJobs),[{id:'n',start:1}]);
assert.deepEqual(free(max,[[0,max-5],[max-2,max]]),[[max-5,max-2]]);
assert.deepEqual(assign([[max-1,max]],[{id:'too',size:2},{id:'last',size:1}]),[{id:'too',start:null},{id:'last',start:max-1}]);
const freeze=obj=>{if(obj && typeof obj==='object'){Object.values(obj).forEach(freeze);Object.freeze(obj);}return obj;};
let state=1987;
const rand=n=>{state=(Math.imul(1664525,state)+1013904223)>>>0;return (state>>>8)%n;};
for(let k=0;k<64;k++){
  const end=rand(28),busy=[null,['1',8],[0,1,2],[5,4],[1.5,5]];
  const occupied=Array(end).fill(false);
  for(let i=0;i<5;i++){
    const a=rand(end+8)-4,b=a+rand(6);
    busy.push([a,b]);
    for(let t=Math.max(0,a);t<Math.min(end,b);t++)occupied[t]=true;
  }
  const windows=[];
  for(let i=0;i<end;i++)if(!occupied[i]){
    const start=i;while(i+1<end && !occupied[i+1])i++;
    windows.push([start,i+1]);
  }
  assert.deepEqual(free(end,freeze(busy)),windows);
  const jobs=[null,{id:'a',size:0},{id:'',size:1},{id:'a',size:28},{id:'a',size:1},{id:'constructor',size:1}];
  for(let i=0;i<10;i++)jobs.push({id:'q'+rand(7),size:1+rand(6)});
  const seen=new Set(),expected=[];
  for(const job of jobs){
    if(!job || !job.id || !job.size || seen.has(job.id))continue;
    seen.add(job.id);
    let start=null;
    for(let i=0;i+job.size<=end;i++)if(occupied.slice(i,i+job.size).every(v=>!v)){
      start=i;occupied.fill(true,i,i+job.size);break;
    }
    expected.push({id:job.id,start});
  }
  assert.deepEqual(assign(freeze(windows),freeze(jobs)),expected);
  assert.deepEqual(book(freeze({end,busy,jobs})),expected);
}`,
  cliCases:[{entry:cli,input,expected}],
  variants:[{
    changes:{
      'room-calendar/index.mjs':"export function free(end,busy){if(end!==10||busy[0][1]!==5)throw Error('wrong calendar input');return [[41,45]];}\n",
      'room-queue/index.mjs':"export function assign(w,j){if(w[0][0]!==41||j[0].id!=='a')throw Error('wrong handoff');return [{id:'probe',start:w[0][1]}];}\n",
    },
    check:"import assert from 'node:assert/strict';import {book} from './booking-desk/index.mjs';assert.deepEqual(book("+JSON.stringify(input)+"),[{id:'probe',start:45}]);",
    cliCases:[{entry:cli,input,expected:[{id:'probe',start:45}]}],
  }],
};
