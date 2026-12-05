import assert from 'node:assert/strict';
import test from 'node:test';
import {DevelopmentBudget} from '../src/development-budget.js';

test('a stale, repeated, reverted or out-of-project write cannot renew a development window',()=>{
  const budget=new DevelopmentBudget('/project');
  budget.record(1,'/project/a',null,'alpha');
  budget.record(2,'/project/a','alpha','beta');
  budget.record(19,'/project/a','beta','beta');
  budget.record(20,'/project/a','beta','alpha');
  budget.record(23,'/another/project/a',null,'new');
  assert.equal(budget.extend(24),undefined);
  budget.record(24,'/project/a','alpha','gamma');
  assert.deepEqual(budget.extend(24).paths,['a']);
  assert.equal(budget.extend(36),undefined);
});

test('continuous changes receive at most four additional windows',()=>{
  const budget=new DevelopmentBudget('/project');
  for(let round=24;round<=72;round+=12){
    budget.record(round,'/project/main',String(round-12),String(round));
    assert.equal(!!budget.extend(round),round<72);
  }
  assert.equal(budget.extraRounds,48);
});

test('remote work renews a window, but echoed input, polling, replay and failed receipts do not',()=>{
  const budget=new DevelopmentBudget('/project');
  const item=(name,args,result,status='completed')=>({name,args,text:JSON.stringify(result),status});
  budget.recordTool(1,item('ssh_login',{host:'server.test'},{session_id:'ssh1',status:'running'}));
  const receipt=(output,extra={})=>item('write_stdin',{session_id:'ssh1',chars:'docker ps\n'},
    {status:'running',output,...extra});
  budget.recordTool(22,receipt('root@host:~# docker ps\r\ncontainer-a Up 10 minutes\r\nroot@host:~# '));
  assert.deepEqual(budget.extend(24).activity,['SSH server.test']);
  budget.recordTool(34,receipt('root@host:~# docker ps\r\ncontainer-a Up 10 minutes\r\nroot@host:~# '));
  budget.recordTool(34,receipt('root@host:~# docker ps\nroot@host:~# '));
  budget.recordTool(34,receipt(''));
  budget.recordTool(34,receipt('failure',{status:'completed',exit_code:1}));
  budget.recordTool(34,{...receipt('novel'),status:'failed'});
  budget.recordTool(34,{...receipt('novel'),reusedCommand:'old'});
  budget.recordTool(34,{...receipt('novel'),args:{session_id:'unrelated'}});
  assert.equal(budget.extend(36),undefined);
  budget.recordTool(35,receipt('sub2api healthy'));
  assert.equal(budget.extend(36).extraRounds,24);
  assert.equal(budget.extend(48),undefined);
});
