import {journalRecovery} from './recovery-workloads.js';
import {continueRelease} from './release-runner.mjs';

const prompt=`在 journal-recovery 原开发会话由同一个执行 Agent 继续发布第二版，完整保留原 run、旧检查点兼容和原 CLI。为离线日志同步增加乱序字节接收器。index.mjs 额外导出同步 receive(state,packets)，state 是 {checkpoint,offset,pending}。offset 为已经送入原 run 的字节数（含其 tail）。pending 是 [[start,hex],...]，合法初始状态可有若干不相交、不相邻且 start>offset 的缓存段。packets 同格式，允许空串、乱序、重复、相邻、任意重叠和十亿字节的空洞。坐标都是非负安全整数，hex 是偶数位小写串，字段结构合法。
忽略小于 offset 的历史字节，它们已经消费。把本批所有其余字节与 pending 合并，重叠须逐字节一致。任一冲突都抛 Error('overlap')，优先于解码错误；整个批次原子生效。取从 offset 开始的最长连续前缀送入第一版 run，未到齐的间隙之后继续缓存，未完整的帧由原 checkpoint.tail 接管。输出相同格式的新 state，pending 按地址升序、每段非空、相邻段合为一段。checkpoint 使用原 run 的规范 v2 格式，即使没有连续新字节也规范化旧 checkpoint。不得修改任何输入，报错后可以从原状态重试。不得按最大坐标分配内存或顺序扫描空洞。补充原 README 和 node test.mjs，自行测试跨进程 JSON 序列化恢复、先收尾再收头、冲突优先级、大空洞及原 CLI。`;

function receiveChecks(receive,assert) {
  const base={checkpoint:{version:1,rows:[['legacy','old']]},offset:0,pending:[]};
  function frame(event){
    const body=Buffer.from(JSON.stringify(event)),header=Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    return Buffer.concat([header,body]);
  }
  const wire=Buffer.concat([frame(['begin','q']),frame(['set','q','name','🦊青']),frame(['commit','q'])]);
  const hex=wire.toString('hex');
  const canonical={version:2,commits:0,rows:[['legacy','old']],pending:[],tail:''};
  const final={offset:wire.length,checkpoint:{...canonical,commits:1,rows:[['legacy','old'],['name','🦊青']]},pending:[]};
  function ingest(state,packets) {
    const before=structuredClone([state,packets]);
    const result=receive(state,packets);
    assert.deepEqual([state,packets],before);
    return JSON.parse(JSON.stringify(result));
  }
  for(let i=1;i<wire.length;i++){
    const suffix=[i,wire.subarray(i).toString('hex')];
    const waiting=ingest(base,[suffix,suffix,[wire.length+10,'']]);
    assert.deepEqual(waiting,{offset:0,checkpoint:canonical,pending:[suffix]});
    const half=ingest(waiting,[[0,wire.subarray(0,i-1).toString('hex')]]);
    assert.equal(half.offset,i-1);
    assert.deepEqual(ingest(half,[[i-1,wire.subarray(i-1,i+1).toString('hex')]]),final);
    assert.deepEqual(ingest(final,[[0,'ff'.repeat(wire.length)]]),final);
  }
  const far=1000000000, future=[[far,'abcd'],[far+2,'ef'],[far+1,'cd']];
  assert.deepEqual(ingest(base,[...future,[0,hex]]),{...final,pending:[[far,'abcdef']]});
  const split=ingest(base,[[0,'00'],[3,wire.subarray(3).toString('hex')]]);
  assert.equal(split.checkpoint.tail,'00');
  assert.deepEqual(ingest(split,[[0,'ff'+wire.subarray(1,4).toString('hex')]]),final);
  const broken=[[0,'00000000'],[far,'aa'],[far,'bb']];
  const before=structuredClone([base,broken]);
  assert.throws(()=>receive(base,broken),{message:'overlap'});
  assert.deepEqual([base,broken],before);
  assert.throws(()=>receive(base,broken.slice(0,1)),{message:'frame'});
  assert.throws(()=>receive(split,[[3,wire[3]===255?'00':'ff']]),{message:'overlap'});

  let seed=717;
  for(let trial=0;trial<64;trial++){
    const packets=[];
    for(let i=0;i<wire.length;i+=3)packets.push([i,wire.subarray(i,i+5).toString('hex')]);
    for(let i=packets.length-1;i>0;i--){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const j=seed%(i+1);[packets[i],packets[j]]=[packets[j],packets[i]];
    }
    let state=base;
    for(let i=0;i<packets.length;i+=4)state=ingest(state,packets.slice(i,i+4));
    assert.deepEqual(state,final);
  }
}

const scenario={...journalRecovery,check:journalRecovery.check+
  "\nimport {receive} from './journal-recovery/index.mjs';\n("+receiveChecks.toString()+")(receive,assert);"};
await continueRelease(journalRecovery,scenario,prompt);
