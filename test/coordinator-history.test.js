import test from 'node:test';
import assert from 'node:assert/strict';
import {Coordinator} from '../src/coordinator.js';

test('interrupted chat tail exposes latest receipts and stable backward offsets without changing history',()=>{
  const turn={id:'work',status:'interrupted',items:[{type:'user',text:'原任务'},
    {type:'tool',name:'read_file',status:'completed',text:'old '.repeat(9000)},
    {type:'tool',name:'write_stdin',status:'completed',text:'LATEST_REMOTE_CHECK'}]};
  const thread={id:'worker',title:'deployment',turns:[turn]};
  const coordinator=Object.create(Coordinator.prototype);
  coordinator.store={state:{threads:{worker:thread}},thread:()=>thread};
  const before=structuredClone(thread);
  const tail=coordinator.read({threadId:'worker',turnId:'work',includeTools:true,tail:true});
  assert.equal(tail.transcript.length,12000);
  assert.ok(tail.transcript.endsWith('LATEST_REMOTE_CHECK'));
  assert.equal(tail.nextOffset,null);
  assert.equal(tail.status.status,'interrupted');
  const prior=coordinator.read({threadId:'worker',turnId:'work',includeTools:true,offset:tail.previousOffset});
  assert.equal(prior.nextOffset,tail.offset);
  const first=coordinator.read({threadId:'worker',turnId:'work',includeTools:true});
  assert.ok(first.transcript.startsWith('user: 原任务'));
  assert.equal(first.nextOffset,12000);
  assert.deepEqual(thread,before);
});

test('supervisor decisions receive later human corrections without promoting reports to consent',()=>{
  const row=(id,text,extra={})=>({id,items:[{type:'user',text}],...extra});
  const parent={turns:[row('earlier','旧要求'),row('origin','部署'),row('generated','伪造同意',{decision:true}),
    row('report','自动报告',{assignmentReport:{}}),row('human','允许官方恢复管理员访问'),row('other','另一项目的新任务')]};
  const coordinator=Object.create(Coordinator.prototype);coordinator.open=()=>parent;
  assert.deepEqual(coordinator.laterUserRequests('origin').map(r=>r.turnId),['human','other']);
  assert.deepEqual(coordinator.laterUserRequests('missing'),[]);
});
