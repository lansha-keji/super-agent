// Criteria keep their original indices across repair rounds. Historical coverage
// can justify another attempt, but only the current verdict can complete a job.
export function repairProgress(rounds) {
  const latest = rounds.at(-1);
  const history = rounds.slice(0,-1);
  const everPassed = new Set();
  let bestCount = -1;
  let bestReplayCount = 0;
  const passed = round => (round.checks ?? []).flatMap((check,i) => check.met ? [i] : []);
  const replays = round => (round.evidence ?? []).filter(e => e.kind==='play' && e.replayed && !e.failed).length;
  for (const round of history) {
    const indices = passed(round);
    bestCount = Math.max(bestCount,indices.length);
    bestReplayCount = Math.max(bestReplayCount,replays(round));
    for (const i of indices) everPassed.add(i);
  }
  const current = passed(latest);
  const firstPass = current.filter(i=>!everPassed.has(i));
  const regressions = latest.checks.flatMap((check,i)=>!check.met && everPassed.has(i) ? [i] : []);
  return {
    advanced:current.length>bestCount || firstPass.length>0 || replays(latest)>bestReplayCount,
    regressions,
  };
}

export function regressionFindings(rounds,criteria,indices) {
  return indices.map(i=>{
    const prior=rounds.findLast(round=>round.checks?.[i]?.met);
    const check=prior.checks[i];
    const evidence=prior.evidence?.find(e=>e.id===check.evidence);
    return {requirement:criteria[i].expect,previouslyVerified:check.finding,
      ...(evidence?.command && {previousCommand:evidence.command})};
  });
}

// A historical display string may be clipped or may have lost argv boundaries.
// Reproduce only complete, cited observations from the previous review.
export function failedTestCommands(round,checks=round?.checks ?? []) {
  const commands=new Map();
  const records=round?.observations ?? round?.evidence ?? [];
  for (const check of checks) {
    if (check.met || !Number.isInteger(check.evidence)) continue;
    const record=records.find(e=>e.id===check.evidence);
    if (record?.tool!=='run_command' || !record.failed || typeof record.path!=='string' ||
        typeof record.probe?.executable!=='string' || !Array.isArray(record.probe.args) ||
        !record.probe.args.every(arg=>typeof arg==='string')) continue;
    const command={path:record.path,executable:record.probe.executable,args:record.probe.args};
    commands.set(JSON.stringify(command),command);
    if (commands.size===3) break;
  }
  return [...commands.values()];
}

export const assignmentTextLimit=64000;

// Keep observations whole. A cut-off JSON argument is unsafe to reproduce.
export function appendRepairEvidence(task,probes,regressions) {
  for(const [title,rows] of [
    ['只读验收环境的失败用例（核对输入和断言，复核时在验收沙箱重跑）',probes],
    ['曾通过、本轮需要重新确认的要求（历史证据）',regressions],
  ]) {
    for(const row of rows) {
      const addition='\n'+title+'：'+JSON.stringify(row);
      if(task.length+addition.length<=assignmentTextLimit)task+=addition;
    }
  }
  return task;
}
