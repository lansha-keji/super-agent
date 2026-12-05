// The worker sees only the contract, deployed CLI and a legacy example.
// The functions embedded in check run against a relocated project after delivery.
const cli = `import fs from 'node:fs';
import {run} from './index.mjs';
try { console.log(JSON.stringify(run(JSON.parse(fs.readFileSync(0,'utf8'))))); }
catch(error) { console.error(error.message); process.exitCode=1; }
`;

function independent(id,contract,sample,expected,oracle) {
  const entry=id+'/cli.mjs';
  return {
    id,projects:[id],soloDevelopment:true,requiredHandoffs:{[id]:[]},
    seed:{[entry]:cli,[id+'/legacy.json']:JSON.stringify(sample)},
    preserve:[entry,id+'/legacy.json'],
    prompt:'请在 '+id+' 原项目只派一位执行 Agent 独立开发，保留已部署的 cli.mjs 和 legacy.json。使用 Node ES 模块和标准库，index.mjs 导出同步 run(input)，不得修改输入。交付 README.md 和可直接运行的 node test.mjs。设计、实现、自己构造故障或反例测试，然后用原 CLI 验收。\n'+contract,
    cliCases:[{entry,input:sample,expected}],
    check:`import assert from 'node:assert/strict';import fs from 'node:fs';import {run} from './${id}/index.mjs';
for (const name of ['README.md','test.mjs']) assert.ok(fs.statSync('./${id}/'+name).size);
(${oracle.toString()})(run,assert);`,
  };
}

function journalChecks(run,assert) {
  function frame(event) {
    const body=Buffer.from(JSON.stringify(event));
    const head=Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    return Buffer.concat([head,body]);
  }
  function chunks(bytes,width) {
    const rows=[];
    for(let i=0;i<bytes.length;i+=width) rows.push(bytes.subarray(i,i+width).toString('hex'));
    return rows;
  }
  const initial={version:1,rows:[['old','value']]};
  const tx='__proto__', key='constructor';
  const events=[['begin',tx],['begin','two'],['set',tx,key,'青🍵'],['set','two',key,'later'],
    ['del',tx,'old'],['commit',tx],['commit','two'],['begin','aborted'],['del','aborted',key],['abort','aborted']];
  const wire=Buffer.concat(events.map(frame));
  const final={version:2,commits:2,rows:[[key,'later']],pending:[],tail:''};
  for(const width of [1,2,3,7,23,wire.length]) assert.deepEqual(run({checkpoint:initial,chunks:chunks(wire,width)}),final);
  for(let cut=0;cut<=wire.length;cut++) {
    const middle=run({checkpoint:initial,chunks:chunks(wire.subarray(0,cut),5)});
    const saved=JSON.stringify(middle);
    assert.deepEqual(run({checkpoint:JSON.parse(saved),chunks:chunks(wire.subarray(cut),3)}),final);
  }
  const open=[['begin','z'],['begin','a'],['set','z','k','1'],['del','z','k']];
  const state=run({checkpoint:initial,chunks:[Buffer.concat(open.map(frame)).toString('hex')+'0000']});
  assert.deepEqual(state,{version:2,commits:0,rows:initial.rows,pending:[['a',[]],['z',[['set','k','1'],['del','k']]]],tail:'0000'});
  const invalid=[[Buffer.from('00000000','hex'),'frame'],[Buffer.from('00010001','hex'),'frame'],
    [Buffer.from('000000017b','hex'),'json'],[frame(['set','absent','k','v']),'transaction'],
    [Buffer.concat([Buffer.from('000000055b22','hex'),Buffer.from([255,34,93])]),'json'],
    [frame(['begin',24]),'transaction'],[frame(['abort','absent']),'transaction'],
    [Buffer.concat([frame(['begin','tx']),frame(['begin','tx'])]),'transaction']];
  for(const [data,error] of invalid) {
    const input={checkpoint:initial,chunks:[data.toString('hex')]},before=JSON.stringify(input);
    assert.throws(()=>run(input),{message:error});assert.equal(JSON.stringify(input),before);
  }
  // Construct the expected states from the transaction schedule, independently
  // of the binary decoder. Vary the commit order and split inside every record.
  for(let turn=0;turn<24;turn++){
    const names=['constructor','青','','x'];
    const staged=names.map((name,i)=>[['set','shared',String(turn+i)],['set',name,String(i)],['del','old']]);
    const starts=names.map(name=>['begin',name]);
    for(let op=0;op<3;op++)for(let i=0;i<names.length;i++){
      const [kind,...args]=staged[i][op];starts.push([kind,names[i],...args]);
    }
    const first=run({checkpoint:initial,chunks:chunks(Buffer.concat(starts.map(frame)),1+turn)});
    const sorted=[...names].sort();
    assert.deepEqual(first.pending,sorted.map(name=>[name,staged[names.indexOf(name)]]));
    assert.deepEqual(first.rows,initial.rows);
    const rows=new Map(initial.rows),finish=[];let commits=0;
    for(let j=0;j<4;j++){
      const i=(turn+j)%4,commit=(turn+j)%3!==0;
      finish.push([commit?'commit':'abort',names[i]]);
      if(!commit)continue;
      commits++;
      rows.set('shared',String(turn+i));rows.set(names[i],String(i));rows.delete('old');
    }
    const snapshot=structuredClone(first);
    assert.deepEqual(run({checkpoint:first,chunks:chunks(Buffer.concat(finish.map(frame)),turn+1)}),{
      version:2,commits,rows:[...rows.keys()].sort().map(key=>[key,rows.get(key)]),pending:[],tail:''});
    assert.deepEqual(first,snapshot);
  }
  const batch=[];
  for(let i=0;i<3000;i++) batch.push(frame(['begin','t']),frame(['set','t',String(i),'v']),frame(['commit','t']));
  const result=run({checkpoint:initial,chunks:chunks(Buffer.concat(batch),4096)});
  assert.equal(result.commits,3000);
  assert.deepEqual(result.rows,[...Array.from({length:3000},(_,i)=>[String(i),'v']),...initial.rows].sort(([a],[b])=>a<b?-1:1));
}

const journalSample={checkpoint:{version:1,rows:[['z','老值'],['a','A']]},chunks:[]};
export const journalRecovery=independent('journal-recovery',
  `为离线键值库实现可增量恢复的事务日志。输入 {checkpoint,chunks}，chunks 为任意分片的偶数位小写十六进制字符串数组，可含空片。拼接后的字节流逐帧读取。每帧是 4 字节无符号大端正文长度和 UTF-8 JSON 数组正文。首部完整后长度必须为 1..65536，否则立刻抛 Error('frame')。完整正文的非法 UTF-8 或 JSON 抛 Error('json')。未完成的头部或正文不报错，留作下次恢复。
事件格式 ["begin",tx]、["set",tx,key,value]、["del",tx,key]、["commit",tx]、["abort",tx]，所有字段是字符串。多个事务可以交错；begin 禁止重名未结束事务，其余操作必须引用已打开事务，否则抛 Error('transaction')；格式不合也报 transaction。commit 按该事务暂存的顺序把操作施加到当前已提交映射，计数加一；abort 放弃。支持任意字符串键、事务名和 Unicode 值。
旧 checkpoint 是 {version:1,rows:[[key,value],...]}，无重复键。从 commits=0 恢复。新 checkpoint 和每次输出均为 {version:2,commits,rows,pending,tail}。rows 按 key 的 JS 字符串升序，pending 按事务名升序，是 [[tx,ops],...]，ops 按原顺序保留 ["set",key,value] 或 ["del",key]。tail 是未消费帧的完整前缀字节（含已有头部），用小写 hex。下次先消费 tail 再接新分片。可假定输入 checkpoint 结构合法。错误时不修改调用方数据。自行验证逐字节拆帧、重启、交错提交与撤销，以及至少三千次事务。`,
  journalSample,{version:2,commits:0,rows:[['a','A'],['z','老值']],pending:[],tail:''},journalChecks);

function tariffChecks(run,assert) {
  let state=72345;
  const rand=max=>((state=(Math.imul(state,1664525)+1013904223)>>>0)>>>8)%max;
  const keys=['x','y','__proto__','constructor'];
  for(let k=0;k<60;k++){
    const base=keys.map(key=>[key,rand(9)]);
    const revisions=Array.from({length:32},(_,i)=>{
      const from=rand(18)-5;
      return {seq:i+1,key:keys[rand(keys.length)],from,to:from+1+rand(9),rate:rand(6)===0?null:rand(11)};
    }).reverse();
    const queries=Array.from({length:25},()=>{
      const from=rand(20)-6;return {key:keys[rand(keys.length)],from,to:from+rand(15),asOf:rand(38)};
    });
    const expected=queries.map(q=>{
      const original=new Map(base).get(q.key);let total=0;const spans=[];
      for(let day=q.from;day<q.to;day++){
        const r=revisions.find(r=>r.key===q.key && r.seq<=q.asOf && r.from<=day && day<r.to);
        const rate=r?.rate ?? original,seq=r?.seq ?? 0;
        total+=rate;
        if(spans.at(-1)?.seq===seq)spans.at(-1).to++;
        else spans.push({from:day,to:day+1,rate,seq});
      }
      return {total,spans};
    });
    const input={base,revisions,queries}, saved=structuredClone(input);
    assert.deepEqual(run(input),expected);assert.deepEqual(input,saved);
  }
  const rev={seq:1,key:'x',from:0,to:1000000000,rate:7};
  assert.deepEqual(run({base:[['x',2]],revisions:[rev,{...rev}],queries:[{key:'x',from:-10,to:1000000010,asOf:1}]}),
    [{total:7000000040,spans:[{from:-10,to:0,rate:2,seq:0},{from:0,to:1000000000,rate:7,seq:1},{from:1000000000,to:1000000010,rate:2,seq:0}]}]);
  assert.throws(()=>run({base:[['x',2]],revisions:[rev,{...rev,to:9}],queries:[]}),{message:'revision conflict'});
  assert.throws(()=>run({base:[],revisions:[],queries:[{key:'missing',from:0,to:0,asOf:0}]}),{message:'unknown key'});
  assert.throws(()=>run({base:[],revisions:[rev,{...rev,key:'other'}],queries:[]}),{message:'revision conflict'});
  const revisions=Array.from({length:1000},(_,i)=>({seq:i+1,key:'x',from:i*1000000,to:(i+1)*1000000,rate:i%2?null:2}));
  const spans=revisions.map(({from,to,seq})=>({from,to,seq,rate:2}));
  assert.deepEqual(run({base:[['x',2]],revisions,queries:[{key:'x',from:0,to:1000000000,asOf:1000}]}),
    [{total:2000000000,spans}]);
}

const tariffSample={base:[['A',3]],revisions:[],queries:[{key:'A',from:-2,to:2,asOf:0}]};
export const tariffHistory=independent('tariff-history',
  `为计费系统实现可追溯的历史价格重算。输入 {base,revisions,queries}。base 为无重复键的 [key,rate] 数组，键可为 __proto__ 等任意字符串。revisions 是乱序记录 {seq,key,from,to,rate}，seq 为全局正整数，from 含、to 不含，均为整数日，rate 为非负整数或 null。相同 seq 且各字段内容相同表示重复投递，合并处理；任意冲突抛 Error('revision conflict')，即使没有查询。接着校验所有修订和查询的键都在 base 内，否则抛 Error('unknown key')。其余字段可假定合法，计算结果为安全整数。
每个查询 {key,from,to,asOf} 只看 seq<=asOf 的记录。在每段有效时间取覆盖该段的最高 seq 修订。若它的 rate 为 null，恢复 base 价格，但来源 seq 仍是该修订。无覆盖取 base，来源 seq 为 0。输出顺序与查询一致，每项 {total,spans}，total 为区间费用总和，spans 自左到右列出 {from,to,rate,seq}，连续且价格与来源同时相等才合并；空区间返回 0 和空数组。支持嵌套、覆盖、回溯、撤销和相邻同价但来源不同的修订。跨度可达十亿天，禁止逐天展开；测试须含小规模独立逐日对照与大跨度反例。模块区分输入校验、区间运算和 CLI。用原入口验收并写明复杂度。`,
  tariffSample,[{total:12,spans:[{from:-2,to:2,rate:3,seq:0}]}],tariffChecks);

journalRecovery.cliCases.push({entry:'journal-recovery/cli.mjs',
  input:{checkpoint:journalSample.checkpoint,chunks:['00010001']},expectedError:'frame'});
tariffHistory.cliCases.push({entry:'tariff-history/cli.mjs',
  input:{base:[],revisions:[],queries:[{key:'deleted',from:0,to:1,asOf:0}]},expectedError:'unknown key'});
