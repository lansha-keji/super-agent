// Offline checks use saved worker turns and fresh copies of the actual project files.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {verify,verifyHandoffs} from './verify.mjs';
import {museumScenario,ownerDecision} from './museum-scenario.js';
import {settlementScenario} from './settlement-scenario.js';
import {workOrdersScenario} from './work-orders-scenario.js';

export const scenarios=[museumScenario,settlementScenario,{...workOrdersScenario,checkProjectWrites:true,
  requiredHandoffs:{'service-calendar':[],'service-queue':['service-calendar'],'service-desk':['service-queue']}}];

export function verifyBurst(directory) {
  const run=JSON.parse(readFileSync(join(directory,'results.json')));
  const stateFile=join(directory,'state/state.json');
  const {threads}=JSON.parse(readFileSync(stateFile)), parent=threads['super-agent'];
  const origin=run.tickets.map(t=>t.turnId);
  const assigned=parent.heartbeats.filter(b=>b.assignment||b.monitor);
  const execution=assigned.map(b=>{
    assert.ok(origin.includes(b.dispatchTurnId),'unattributed assignment');
    const chat=threads[b.threadId];
    return {b,project:basename(chat.cwd),turn:chat.turns.find(t=>t.id===b.turnId)};
  });
  const foreground=parent.turns.filter(t=>origin.includes(t.id));
  assert.deepEqual(foreground.map(t=>t.id),origin);
  assert.deepEqual(run.tickets.map(t=>t.status),['running','queued','queued']);
  assert.ok(run.tickets.at(-1).acceptedAt<foreground[0].finishedAt);
  const jobs=scenarios.map((scenario,i)=>{
    const ticket=run.tickets[i], source=foreground[i];
    assert.equal(ticket.scenario,scenario.id);
    if(i)assert.ok(foreground[i-1].finishedAt<=source.startedAt,'overlapping foreground');
    const workers=execution.filter(row=>row.b.dispatchTurnId===ticket.turnId);
    return {scenario:scenario.id,workers:workers.length,queueMs:source.startedAt-ticket.submittedAt,
      handoffMs:source.finishedAt-ticket.submittedAt,goal:source.goalReview?.phase,checkedAfterMs:ticket.checkedAt-ticket.submittedAt,
      artifacts:verify(scenario,join(directory,'projects')),handoffs:verifyHandoffs(scenario,stateFile,ticket.turnId)};
  });
  const bank=execution.find(row=>row.project==='bank-east' && row.b.dispatchTurnId===origin[1] &&
    row.turn?.items.some(i=>i.name==='resume_request' && i.status==='completed' && i.label?.includes('连接中断')));
  const museum=execution.find(row=>row.project==='museum-release' && row.b.dispatchTurnId===origin[0] &&
    row.b.threadId===run.answer?.threadId && row.b.turnId===run.answer?.turnId);
  const humanAnswer=museum?.turn?.items.some(i=>i.name==='ask_user' && i.questionRoute==='human' &&
    i.status==='completed' && i.text===ownerDecision);
  // Count actual intersections across all workers, excluding gaps when only a downstream ticket is queued.
  const boundaries=[...new Set(execution.flatMap(({turn})=>turn?.finishedAt?[turn.startedAt,turn.finishedAt]:[]))].sort((a,b)=>a-b);
  let overlapMs=0;
  for(let i=1;i<boundaries.length;i++){
    const begin=boundaries[i-1],end=boundaries[i];
    const active=new Set(execution.filter(({turn})=>turn && turn.startedAt<=begin && end<=turn.finishedAt).map(({b})=>b.dispatchTurnId));
    if(active.size===scenarios.length)overlapMs+=end-begin;
  }
  const recovered=Boolean(bank && run.fault?.project==='bank-east' && run.fault.at>=bank.turn.startedAt && run.fault.at<=bank.turn.finishedAt);
  const passed=Boolean(recovered && humanAnswer && overlapMs>0 && jobs.every(j=>j.goal==='passed' && !j.artifacts && !j.handoffs));
  return {passed,recovered,humanAnswer:!!humanAnswer,overlapMs,intakeMs:run.tickets.at(-1).acceptedAt-run.tickets[0].submittedAt,jobs};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const result=verifyBurst(process.argv[2]);console.log(JSON.stringify(result,null,2));
  if(!result.passed)process.exitCode=1;
}
