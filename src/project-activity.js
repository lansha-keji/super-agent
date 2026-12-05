import {basename,isAbsolute,relative,resolve,sep} from 'node:path';
import {structuredPatch,formatPatch,OMIT_HEADERS} from 'diff';

const descriptions={read_file:'阅读文件',write_file:'编写文件',edit_file:'修改文件',list_files:'查看项目目录',search_files:'查找项目代码',
  run_command:'执行命令',exec_command:'执行终端命令',write_stdin:'检查终端结果',review_delivery:'验收交付结果',git_changes:'核对文件变更',
  http_request:'检查接口响应',browser:'检查网页',ssh_login:'连接远程服务',delegate_agents:'组织子任务',wait_for_agents:'汇总子代理结果',ask_user:'确认任务细节'};
export const titleTools=new Set(Object.keys(descriptions));
export function withStepTitle(tool) {
  if (!titleTools.has(tool.name)) return tool;
  return {...tool,parameters:{...tool.parameters,properties:{...tool.parameters.properties,step_number:{type:'integer',minimum:1,description:'1-based step in the current plan that this action executes.'},step_title:{
    type:'string',maxLength:64,description:'Short user-visible title for this step: action and concrete objective in the user’s language. Omit secrets and command lines.',
  }}}};
}
export function shortTitle(text) {
  return typeof text==='string' ? text.trim().split(/[\r\n]/,1)[0].slice(0,64) : '';
}
export function runTitle(turn) {
  if (!turn) return '等待开始';
  const plan=turn.plan ?? [];
  const currentPlan=plan.find(s=>s.status==='inProgress') ?? plan.find(s=>s.status==='pending');
  const last=turn.items.findLast(i=>i.type==='tool' && (descriptions[i.name] || ['update_plan','complete_stage'].includes(i.name)));
  if (last?.stepTitle) return last.stepTitle;
  if (currentPlan) return shortTitle(currentPlan.text);
  const stages=turn.projectStages ?? [];
  if (stages.length) {
    const completed=turn.items.reduce((n,i)=>i.name==='complete_stage' && i.status==='completed' ? Math.max(n,Number(i.args?.stage)||0) : n,0);
    const name=stages[Math.min(completed,stages.length-1)].name;
    return shortTitle(last?.name==='review_delivery' && !/验收|验证|核验/.test(name) ? '验收 · '+name : name);
  }
  if (plan.length) return shortTitle(plan.at(-1).text);
  if (last?.name==='review_delivery') {
    const previous=turn.items.findLast(i=>i.stepTitle);
    if (previous) return shortTitle('验收 · '+previous.stepTitle);
  }
  if (last && descriptions[last.name]) {
    const path=last.args?.path;
    return descriptions[last.name]+(typeof path==='string' && path!=='.' ? ' · '+basename(path).slice(0,45) : '');
  }
  return turn.status==='running' ? '正在规划步骤' : '整理任务答复';
}

// Providers can submit several actions in the same decision. Register their steps
// before the first tool starts, so waiting for a tool never hides the next step.
export function planToolBatch(turn,actions) {
  if(turn.projectStages?.length || turn.plan?.length) return [];
  const names=turn.actionPlan ??= [];
  return actions.map(({name,args})=>{
    if (name==='update_plan') return undefined;
    const title=shortTitle(args?.step_title) || descriptions[name] || name;
    if(names.at(-1)!==title) names.push(title);
    return names.length;
  });
}

// A returned terminal handle is still running until its process exits.
function actionStatus(item) {
  if (['waiting','failed','interrupted'].includes(item.status)) return item.status;
  return ({running:'inProgress',completed:'completed',failed:'failed'})[item.processStatus ?? item.status];
}

function planReceipts(turn) {
  const states=new Map();
  const open=new Set();
  for (const item of turn.items.slice(turn.planStart ?? 0)) {
    if (!item.planNumber) continue;
    const status=actionStatus(item);
    states.set(item.planNumber,status);
    if (status==='inProgress' || status==='waiting') open.add(item.planNumber);
  }
  // Later synchronous actions in a step cannot close its background process.
  for (const number of open) if (states.get(number)==='completed') states.set(number,'inProgress');
  return states;
}

export function advancePlan(turn,number) {
  if (turn.projectStages?.length || !turn.plan?.length) return false;
  const finishing=number===undefined;
  if (finishing && turn.status!=='completed') return false;
  if (!finishing && (!Number.isInteger(number) || !turn.plan[number-1])) return false;
  const receipts=planReceipts(turn);
  let changed=false;
  for (const [i,step] of turn.plan.entries()) {
    let status=step.status;
    if (i+1===number) status='inProgress';
    else if (step.status==='inProgress' && receipts.get(i+1)==='completed') status='completed';
    if (status!==step.status) {
      step.status=status;
      changed=true;
    }
  }
  return changed;
}

export function runProgress(turn) {
  if (!turn) return;
  const items=turn.items;
  let steps;
  let activeNumber;
  let incremental=false;
  if (turn.projectStages?.length) {
    const confirmed=new Set(items.filter(i=>i.name==='complete_stage' && i.status==='completed').map(i=>i.args?.stage));
    steps=turn.projectStages.map((s,i)=>({text:shortTitle(s.name),status:confirmed.has(i+1)?'completed':'pending'}));
  } else if (turn.plan?.length) {
    const receipts=planReceipts(turn);
    steps=turn.plan.map((s,i)=>{
      const observed=receipts.get(i+1);
      return {text:shortTitle(s.text),status:s.status==='inProgress' && observed && observed!=='completed' ? observed : s.status};
    });
    activeNumber=items.slice(turn.planStart ?? 0).findLast(i=>i.planNumber)?.planNumber;
  } else {
    incremental=turn.status==='running';
    steps=(turn.actionPlan ?? []).map(text=>({text,status:'pending'}));
    for (const item of items) {
      if (item.type!=='tool' || item.name==='update_plan') continue;
      let step=steps[item.actionNumber-1];
      if (!step && !turn.actionPlan && item.stepTitle) {
        if (steps.at(-1)?.text!==item.stepTitle) steps.push({text:item.stepTitle,status:'pending'});
        step=steps.at(-1);
      }
      if (step) step.status=actionStatus(item) ?? 'pending';
    }
    if (!steps.length && turn.status==='completed' && !items.some(i=>i.type==='tool') &&
        (items.some(i=>i.type==='assistant' && i.text?.trim()) || turn.history?.some(m=>m.kind==='assistant' && m.text?.trim()))) {
      steps.push({text:'生成答复',status:'completed'});
    }
  }
  if (!steps.length) return;
  let index=steps.findIndex(s=>s.status==='waiting');
  if (index<0 && ['inProgress','failed','interrupted'].includes(steps[activeNumber-1]?.status)) index=activeNumber-1;
  if (index<0) index=steps.findIndex(s=>s.status==='inProgress');
  if (index<0) index=steps.findIndex(s=>s.status!=='completed');
  const complete=index<0;
  if (complete) index=steps.length-1;
  else {
    const step=steps[index];
    if (turn.status==='interrupted' || turn.status==='failed') step.status=turn.status;
    else if (items.some(i=>i.status==='waiting')) step.status='waiting';
    else if (turn.status==='completed' && ['inProgress','pending'].includes(step.status)) step.status='unconfirmed';
    else if (turn.projectStages?.length && step.status==='pending') step.status='inProgress';
  }
  const accepted=turn.projectStages?.length && turn.status==='completed' && turn.acceptance?.phase==='passed';
  if (accepted && !complete) for (const step of steps) if (step.status==='pending') step.status='unconfirmed';
  return {current:index+1,total:steps.length,complete,steps,...(incremental && {incremental:true}),...(accepted && {accepted:true})};
}

export function lineChange(before,after,savePreview=false) {
  if (before===after) return {added:0,removed:0,unchanged:true};
  const patch=structuredPatch('','',before ?? '',after,undefined,undefined,{timeout:60,context:2});
  if (!patch) return {partial:true};
  let added=0,removed=0;
  for (const hunk of patch.hunks) for (const line of hunk.lines) {
    if (line.startsWith('+')) added++;
    if (line.startsWith('-')) removed++;
  }
  const change={added,removed};
  if (savePreview && patch.hunks.length) {
    const text=formatPatch(patch,OMIT_HEADERS);
    change.patch=text.length>12000 ? text.slice(0,12000)+'\n… 仅显示部分差异' : text;
  }
  return change;
}

// Without Git the observable baseline is the agent's write history, including child writes.
// Older versions saved receipts but did not always retain the previous contents.
export function projectWrites(threads,project,detailPath) {
  const files=new Map();
  for (const t of threads) {
    if(!t.cwd) continue;
    for(const turn of t.turns) for(const item of turn.items) {
      if (t.projectId!==project.id && ![...(turn.workspaces ?? []),...(turn.upstreamWorkspaces ?? [])].some(w=>w.id===project.id)) continue;
      const record=entry=>{
        if(entry.status!=='completed' || !['write_file','edit_file'].includes(entry.name)) return;
        const path=entry.args?.path ?? entry.path;
        if(!path) return;
        const absolute=resolve(t.cwd,path);
        const local=relative(project.cwd,absolute);
        if(!local || local==='..' || local.startsWith('..'+sep) || isAbsolute(local)) return;
        if(detailPath!==undefined && detailPath!==local) return;
        const change=entry.fileChange ?? (entry.text?.startsWith('Created ') && typeof entry.args?.content==='string' ?
          lineChange(null,entry.args.content) : {partial:true});
        if(change.unchanged) return;
        const file=files.get(local) ?? {path:local,added:0,removed:0,kind:'modified'};
        if (entry.text?.startsWith('Created ')) file.kind='added';
        if (detailPath===local) {
          const time=entry.fileChange?.at ?? entry.finishedAt ?? turn.finishedAt ?? turn.startedAt ?? 0;
          if (time >= (file.lastWrite ?? 0)) {
            file.lastWrite=time;
            file.patch=change.patch;
          }
        }
        file.added+=change.added ?? 0;file.removed+=change.removed ?? 0;
        if(change.partial)file.partial=true;
        files.set(local,file);
      };
      record(item);
      for(const agent of item.agents ?? []) for(const entry of agent.entries ?? []) record(entry);
    }
  }
  const entries=[...files.values()];
  return {source:'agent',repository:false,changed:entries.length,added:entries.reduce((v,f)=>v+f.added,0),
    removed:entries.reduce((v,f)=>v+f.removed,0),partial:entries.some(f=>f.partial),entries};
}
