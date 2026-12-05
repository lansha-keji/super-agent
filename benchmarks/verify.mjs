import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, realpathSync, lstatSync, cpSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative, resolve, isAbsolute, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {scenarios} from './scenarios.js';

export function verify(scenario,cwd) {
  const variants = [{}, ...(scenario.alternate ? [{changes:scenario.alternate}] : []), ...(scenario.variants ?? [])];
  for (const variant of variants) {
    const result = verifyCase(scenario,cwd,variant);
    if (result) return result;
  }
  return '';
}

// Check the persisted handoffs as well as the output files for scenarios that
// explicitly request independent per-project ownership and reporting.
export function verifyHandoffs(scenario,stateFile,sourceTurnId) {
  try {
    const {threads,projects} = JSON.parse(readFileSync(stateFile,'utf8'));
    const coordinator = threads['super-agent'];
    const names = new Map(projects.map(p => [p.id,p.name]));
    const assignments = new Map();
    for (const beat of coordinator.heartbeats.filter(b => (b.monitor || b.assignment) && (!sourceTurnId || b.dispatchTurnId === sourceTurnId))) {
      const worker = threads[beat.threadId], project = names.get(worker?.projectId);
      const turn = worker?.turns.find(t => t.id === beat.turnId);
      const name = scenario.reuseChats ? turn?.items[0]?.text?.match(/^\s*[^A-Za-z\s]*([A-Z]+)\b/u)?.[1] : project;
      const original = assignments.get(name);
      if (!Object.hasOwn(scenario.requiredHandoffs,name)) return 'Unexpected assignment: '+name;
      if (original) {
        const source = coordinator.turns.find(t=>t.id===beat.dispatchTurnId);
        // A real goal-level correction is issued after a recorded failed check and has
        // its own runtime-generated repair report pointing to this precise worker turn.
        const authorized = original.worker.id===worker.id && source?.goalReview?.rounds.some((round,i)=>
          round.status==='revise' && round.at<=turn?.startedAt &&
          round.gaps.some(n=>source.goalReview.criteria[n]?.threadId===worker.id) &&
          coordinator.turns.some(r=>r.id==='goal-'+source.id+'-repairing-'+(i+1) &&
            r.assignmentReport?.dispatchTurnId===source.id && r.items[0]?.text?.endsWith('执行轮次：'+beat.turnId)));
        if (!authorized) return 'Unexpected or duplicate assignment: '+name;
      }
      if (scenario.reuseChats && (scenario.requiredHandoffs[name].project !== project ||
          Object.values(threads).filter(t=>t.projectId===worker.projectId && !t.sideChat).length !== 1)) return 'Incorrect duty chat: '+name;
      if (scenario.soloDevelopment && (!turn || turn.items.some(item=>item.agents?.length))) return 'Expected one independent developer: '+name;
      if (scenario.checkProjectWrites && turn) {
        for (const item of turn.items) {
          const entries = [item, ...(item.agents ?? []).flatMap(agent => agent.entries ?? [])];
          for (const entry of entries) {
            if (entry.status !== 'completed' || !['write_file','edit_file'].includes(entry.name)) continue;
            const path = entry.args?.path ?? entry.path;
            if (typeof path !== 'string' || !path) return 'Missing recorded write path: '+name;
            const local = relative(worker.cwd, resolve(worker.cwd, path));
            if (isAbsolute(local) || local === '..' || local.startsWith('..'+sep)) return 'Out-of-project write: '+name+' -> '+path;
          }
        }
      }
      const review = turn?.acceptance?.rounds?.at(-1);
      if (turn?.status !== 'completed' || review?.status !== 'pass' ||
          !Number.isFinite(turn.startedAt) || !Number.isFinite(turn.finishedAt) ||
          !Number.isFinite(review.at) || review.at < turn.startedAt || review.at > turn.finishedAt) return 'Missing completed acceptance: '+name;
      const reports = coordinator.turns.filter(t => t.id.startsWith('completion-') &&
        t.assignmentReport?.threadId === worker.id && t.assignmentReport.turnId === turn.id);
      if (reports.length !== 1 || (sourceTurnId && reports[0].assignmentReport.dispatchTurnId !== sourceTurnId)) {
        return 'Expected one correctly routed completion report: '+name;
      }
      if (!original) assignments.set(name,{worker,turn,beat});
    }
    for (const [name,definition] of Object.entries(scenario.requiredHandoffs)) {
      const parents = Array.isArray(definition) ? definition : definition.after;
      const current = assignments.get(name);
      if (!current) return 'Missing assignment: '+name;
      if ((current.beat.after?.length ?? 0) !== parents.length) return 'Incorrect prerequisite count: '+name;
      if (scenario.reuseChats) {
        const sibling = [...assignments.values()].find(job => job !== current && job.worker.id === current.worker.id &&
          job.turn.startedAt < current.turn.finishedAt && current.turn.startedAt < job.turn.finishedAt);
        if (sibling) return 'Overlapping turns in one duty chat: '+name;
      }
      for (const parent of parents) {
        const upstream = assignments.get(parent);
        const bound = upstream && current.beat.after?.some(ref => ref.id === upstream.beat.id &&
          ref.threadId === upstream.worker.id && ref.turnId === upstream.turn.id);
        if (!bound || upstream.turn.finishedAt > current.turn.startedAt) return 'Invalid handoff: '+parent+' -> '+name;
        const accepted = current.turn.acceptance.dependencies?.some(ref => ref.threadId === upstream.worker.id &&
          ref.turnId === upstream.turn.id && ref.reviewStatus === 'pass' && ref.finishedAt === upstream.turn.finishedAt);
        if (!accepted) return 'Missing upstream review at worker startup: '+parent+' -> '+name;
      }
    }
    return '';
  } catch (error) { return error.message; }
}

function verifyCase(scenario,cwd,{changes={},check=scenario.check,cliCases=scenario.cliCases ?? []}) {
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'super-agent-oracle-')));
  try {
    for(const project of scenario.projects) {
      cpSync(join(cwd,project),join(scratch,project),{recursive:true,filter(path) {
        if (lstatSync(path).isSymbolicLink()) throw Error('Unexpected symbolic link in benchmark project');
        return true;
      }});
    }
    for(const [path,body] of Object.entries(scenario.seed??{})) {
      const preserved = scenario.preserve ? scenario.preserve.includes(path) : path.endsWith('.json');
      if(preserved && readFileSync(join(scratch,path),'utf8')!==body)return 'Modified source: '+path;
    }
    writeFileSync(join(scratch,'verify.mjs'),check);
    for(const [path,body] of Object.entries(changes))writeFileSync(join(scratch,path),body);
    const run=spawnSync(process.execPath,['--permission','--allow-fs-read='+scratch,join(scratch,'verify.mjs')],
      {cwd:scratch,encoding:'utf8',timeout:5000});
    const failed=run.status===0 ? '' : String(run.stderr||run.error||'Verification failed');
    if(failed)return failed;
    if (scenario.diskQueue) {
      const checked = spawnSync(process.execPath,[fileURLToPath(new URL('./verify-durable.mjs',import.meta.url)),
        join(scratch,'durable-queue'),join(scratch,'queue-data')],{encoding:'utf8',timeout:60000});
      if (checked.status !== 0) return String(checked.stderr || checked.error || 'Durable queue verification failed');
    }
    for (const {entry,input,expected,expectedError} of cliCases) {
      const cli = spawnSync(process.execPath,['--permission','--allow-fs-read='+scratch,join(scratch,entry)],
        {cwd:scratch,encoding:'utf8',timeout:5000,input:JSON.stringify(input)});
      if (expectedError) {
        assert.ok(Number.isInteger(cli.status) && cli.status>0 && cli.stderr.includes(expectedError), 'Expected CLI failure: '+expectedError);
        assert.equal(cli.stdout.trim(),'','Unexpected partial output');
        continue;
      }
      if (cli.status !== 0) return String(cli.stderr || cli.error || 'CLI failed: '+entry);
      assert.deepEqual(JSON.parse(cli.stdout),expected,entry);
    }
    return '';
  } catch(error) { return error.message; }
  finally { rmSync(scratch,{recursive:true,force:true}); }
}

// Recheck the saved project with the current oracle without contacting a provider.
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [id,cwd,stateFile]=process.argv.slice(2);
  const scenario=scenarios.find(s=>s.id===id);
  if(!scenario || !cwd || stateFile && !scenario.requiredHandoffs)throw Error('Usage: node benchmarks/verify.mjs SCENARIO PROJECTS_DIR [HANDOFF_STATE_JSON]');
  const error=verify(scenario,cwd) || (stateFile && verifyHandoffs(scenario,stateFile));
  if(error) { console.error(error);process.exitCode=1; } else console.log(id+' passed');
}
