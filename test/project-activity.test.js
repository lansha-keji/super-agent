import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {advancePlan,lineChange,planToolBatch,projectWrites,runProgress,runTitle} from '../src/project-activity.js';
import {Store} from '../src/store.js';
import {projectGitSummary} from '../src/chat-git.js';

test('project action follows model captions, milestone receipts and older plans',()=>{
  const turn={status:'running',items:[{type:'user',text:'原始问题'}],projectStages:[{name:'确认接口'},{name:'测试表单'}]};
  assert.equal(runTitle(turn),'确认接口');
  turn.items.push({type:'tool',name:'complete_stage',args:{stage:1},status:'completed'});
  assert.equal(runTitle(turn),'测试表单');
  turn.items.push({type:'tool',name:'edit_file',stepTitle:'修复空字段提交'});
  assert.equal(runTitle(turn),'修复空字段提交');
  turn.items.push({type:'tool',name:'update_plan'});
  turn.plan=[{text:'验证无效邮箱',status:'inProgress'}];
  assert.equal(runTitle(turn),'验证无效邮箱');
});

test('numbered actions advance three planned steps and finish the final verified step',()=>{
  const turn={status:'running',items:[],plan:['写清单','修改清单','验证内容'].map((text,i)=>({text,status:i?'pending':'inProgress'}))};
  for (let number=1;number<=3;number++) {
    advancePlan(turn,number);
    const progress=runProgress(turn);
    assert.equal(progress.current,number);
    assert.equal(progress.total,3);
    assert.deepEqual(progress.steps.map(s=>s.status),turn.plan.map((_,i)=>i<number-1?'completed':i===number-1?'inProgress':'pending'));
    turn.items.push({type:'tool',name:'read_file',planNumber:number,status:'completed'});
  }
  turn.status='completed';
  assert.equal(advancePlan(turn),true);
  assert.equal(runProgress(turn).complete,true);
});

test('new plan revisions, unfinished processes and unexecuted steps retain their own status',()=>{
  const turn={status:'running',items:[{planNumber:1,status:'completed'}],planStart:1,
    plan:[{text:'启动服务',status:'inProgress'},{text:'检查端点',status:'pending'}]};
  const receipt={planNumber:1,status:'completed',processStatus:'running'};
  turn.items.push(receipt,{planNumber:1,status:'completed'});
  advancePlan(turn,2);
  assert.deepEqual(turn.plan.map(s=>s.status),['inProgress','inProgress']);
  turn.items.push({planNumber:2,status:'waiting'});
  assert.deepEqual(runProgress(turn).steps.map(s=>s.status),['inProgress','waiting']);
  turn.items.at(-1).status='failed';
  receipt.processStatus='completed';
  turn.status='completed';
  advancePlan(turn);
  assert.deepEqual(runProgress(turn).steps.map(s=>s.status),['completed','failed']);
  turn.planStart=turn.items.length;
  turn.plan=[{text:'新目标',status:'inProgress'},{text:'尚待执行',status:'pending'}];
  assert.equal(advancePlan(turn),false);
  assert.equal(runProgress(turn).complete,false);
  assert.equal(runProgress(turn).steps[0].status,'unconfirmed');
});

test('staged dispatches advance only on confirmed milestones and retain final review separately',()=>{
  const turn={status:'running',items:[],projectStages:[{name:'建立项目'},{name:'启动服务'},{name:'检查页面'}]};
  turn.items.push({name:'complete_stage',status:'failed',args:{stage:1}});
  assert.equal(runProgress(turn).current,1);
  turn.items.push({name:'complete_stage',status:'completed',args:{stage:1}});
  assert.equal(runProgress(turn).current,2);
  turn.items.push({name:'ask_user',status:'waiting'});
  assert.equal(runProgress(turn).steps[1].status,'waiting');
  turn.items.pop();
  turn.status='completed';
  turn.acceptance={phase:'passed'};
  assert.equal(runProgress(turn).accepted,true);
  assert.deepEqual(runProgress(turn).steps.map(s=>s.status),['completed','unconfirmed','unconfirmed']);
});

test('incremental steps are available before execution and recover after a restart',t=>{
  const dir=mkdtempSync(join(tmpdir(),'sa-step-recovery-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const store=new Store(dir);
  const turn={status:'running',items:[]};
  store.state.threads.worker={id:'worker',turns:[turn]};
  const actions=[{name:'read_file',args:{step_title:'阅读源码'}},{name:'edit_file',args:{step_title:'调整设置'}}];
  const numbers=planToolBatch(turn,actions);
  assert.deepEqual(numbers,[1,2]);
  turn.items.push({type:'tool',name:'read_file',actionNumber:1,status:'completed'},{type:'tool',name:'edit_file',actionNumber:2,status:'waiting'});
  assert.deepEqual(runProgress(turn).steps.map(s=>s.status),['completed','waiting']);
  assert.equal(runProgress(turn).incremental,true);
  store.save();
  const restored=new Store(dir).summaries()[0].progress;
  assert.equal(restored.current,2);
  assert.deepEqual(restored.steps.map(s=>s.status),['completed','interrupted']);
});

test('non-Git projects count committed parent and child writes and identify incomplete legacy history',()=>{
  const p={id:'p',cwd:'/root'},fileChange=lineChange('x\ny\n','z\ny\nw\n');
  const entry={type:'tool',name:'edit_file',status:'completed',path:'a',fileChange};
  const threads=[{projectId:p.id,cwd:'/root/chat',turns:[{items:[{...entry,args:{path:'a'}},
    {agents:[{entries:[entry,{...entry,path:'../../other'},{...entry,status:'failed'}]}]},
    {type:'tool',name:'write_file',args:{path:'b'},text:'Updated b',status:'completed'}]}]}];
  const data=projectWrites(threads,p);
  assert.deepEqual([data.added,data.removed,data.changed,data.partial],[4,2,2,true]);
  assert.deepEqual(data.entries.map(e=>e.path),['chat/a','chat/b']);
});

test('Git sidebar counts tracked edits and new text under the selected subtree',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'sa-git-stats-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=test','-c','user.email=test@local',...args]);
  git('init','-b','work');mkdirSync(join(cwd,'sub'));writeFileSync(join(cwd,'sub/old'),'one\ntwo\n');git('add','.');git('commit','-m','baseline');
  writeFileSync(join(cwd,'sub/old'),'three\n');writeFileSync(join(cwd,'sub/new'),'new\nlast');writeFileSync(join(cwd,'outside'),'other\n');
  const {added,removed,changed,branch,partial}=await projectGitSummary(join(cwd,'sub'));
  assert.deepEqual({added,removed,changed,branch,partial},{added:3,removed:2,changed:2,branch:'work',partial:false});
});
