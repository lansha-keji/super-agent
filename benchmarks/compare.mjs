// node benchmarks/compare.mjs codex|super [scenario ...]
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtempSync, readFileSync, writeFileSync, realpathSync, mkdirSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {verify,verifyHandoffs} from './verify.mjs';
import {scenarios} from './scenarios.js';
import {Store} from '../src/store.js';
import {createService} from '../src/service.js';
import {ModelSettings} from '../src/model-settings.js';
import {localSecrets} from '../src/local-secrets.js';

const [runner,...selected]=process.argv.slice(2);
if (!['codex','super'].includes(runner) || selected.some(id=>!scenarios.some(s=>s.id===id))) throw Error('Usage: node benchmarks/compare.mjs codex|super [scenario ...]');
const data=join(homedir(),'Library/Application Support/Super Agent');
const {modelSettings}=JSON.parse(readFileSync(join(data,'state.json')));
const config=new ModelSettings({state:{modelSettings}},localSecrets(data)).config();
const timeoutMs = Number(process.env.SUPER_AGENT_BENCH_SECONDS ?? 360) * 1000;
if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error('Invalid benchmark timeout');
const base=realpathSync(mkdtempSync(join(tmpdir(),'super-agent-bench-')));
console.log(JSON.stringify({runner,model:config.model,effort:config.effort || 'default',timeoutMs,results:base}));

async function codex(cwd,prompt) {
  if(config.provider!=='openai') throw Error('The matched Codex benchmark needs a Responses provider');
  const args=['exec','--ignore-user-config','--ephemeral','--skip-git-repo-check','--disable','multi_agent','-s','workspace-write',
    '-m',config.model,'-C',cwd,'-c','model_provider="benchmark"','-c','model_providers.benchmark.name="Benchmark"',
    '-c','model_providers.benchmark.base_url='+JSON.stringify(config.baseUrl.replace(/\/responses$/,'')),
    '-c','model_providers.benchmark.wire_api="responses"','-c','model_providers.benchmark.env_key="BENCH_PROVIDER_TOKEN"',
    '-c','shell_environment_policy.exclude=["BENCH_PROVIDER_TOKEN"]','-c','features.memories=false','--json','-'];
  if(config.effort) args.splice(-2,0,'-c','model_reasoning_effort='+JSON.stringify(config.effort));
  const child=spawn('codex',args,{cwd,env:{...process.env,BENCH_PROVIDER_TOKEN:config.key||'none'},stdio:['pipe','pipe','pipe']});
  let timedOut=false;
  const timeout = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
  let stderr = '', calls = 0, usage, error, completed = false;
  const lines = createInterface({input:child.stdout});
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.type === 'item.completed' && ['command_execution','file_change'].includes(event.item?.type)) calls++;
    if (event.type === 'turn.completed') { completed = true; usage = event.usage; }
    if (event.type === 'turn.failed') error = event.error?.message;
  });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1200); });
  child.stdin.end(prompt);
  try {
    const code = await new Promise((resolve,reject) => {
      child.once('error',reject);
      child.once('close',resolve);
    });
    const status = timedOut ? 'timeout' : code === 0 && completed ? 'completed' : 'failed';
    const reason = error || stderr || 'Process ended before turn.completed';
    return {status,calls,usage,...(status === 'failed' && {error:reason.replaceAll(config.key || 'xxxx','[hidden]').slice(-400)})};
  } finally {
    lines.close();
    clearTimeout(timeout);
  }

}

async function superAgent(cwd,scenario,stateDir){
  const store = new Store(stateDir);
  const profile = modelSettings.profiles.find(p => p.id === config.profileId);
  store.state.modelSettings = {profiles:[profile], defaultSelection:modelSettings.defaultSelection};
  store.save();
  let selectedPath;
  const service = createService({
    directory:stateDir, chooseFolder:() => selectedPath, emit() {},
    readSecret:id => id === profile.secretId ? config.key : '',
    writeSecret() { throw Error('Benchmark credentials are read-only'); },
  });
  const {request} = service;
  try {
    for (const name of scenario.projects) {
      selectedPath = join(cwd,name);
      const project = await request('project/add');
      await request('thread/start',{projectId:project.id});
    }
    const parentId = await request('coordinator/open');
    const deadline = Date.now() + timeoutMs;
    const {turnId} = await request('turn/start',{id:parentId,text:scenario.prompt});
    for (;;) {
      const parent = await request('thread/read',{id:parentId});
      const foreground = parent.turns.find(turn => turn.id === turnId);
      const receipts = parent.heartbeats.filter(beat => beat.turnId && (beat.monitor || beat.assignment || beat.trigger === 'dependencies'));
      const workers = [];
      for (const beat of receipts) {
        const thread = await request('thread/read',{id:beat.threadId});
        const turn = thread.turns.find(t => t.id === beat.turnId);
        if (turn) workers.push({thread,turn});
      }
      const goalPending = receipts.length && foreground.status==='completed' && foreground.goalReview && !['passed','blocked'].includes(foreground.goalReview.phase);
      const busy = goalPending || workers.some(({turn}) => turn.status === 'running') ||
        receipts.some(beat => beat.assignment && beat.state === 'pending');
      const running = workers.filter(({turn}) => turn.status === 'running');
      const needsInput = foreground.status !== 'running' && running.length > 0 && running.every(({turn}) =>
        turn.items.some(item => item.name === 'ask_user' && item.status === 'waiting' && item.questionRoute === 'human'));
      const timedOut = Date.now() > deadline;
      if ((foreground.status !== 'running' && !busy) || timedOut || needsInput) {
        const completed = foreground.status === 'completed' && (!foreground.goalReview || foreground.goalReview.phase==='passed') && receipts.length > 0 && workers.length === receipts.length &&
          workers.every(({turn}) => turn.status === 'completed');
        const agents = workers.flatMap(({turn}) => turn.items.flatMap(item => item.agents ?? []));
        const {projects} = await request('workspace/read');
        const names = new Map(projects.map(project => [project.id,project.name]));
        return {
          status:completed ? 'completed' : needsInput ? 'needs_input' : timedOut && (busy || foreground.status === 'running') ? 'timeout' : 'failed',
          goalReview:foreground.goalReview?.phase,goalReviewRounds:foreground.goalReview?.rounds.length,
          dispatchRounds:foreground.history.filter(message => message.calls?.some(call => ['dispatch_task','dispatch_plan'].includes(call.name))).length,
          dispatchPlanCalls:foreground.items.filter(item => item.name === 'dispatch_plan').length,
          handoffSeconds:foreground.finishedAt && (foreground.finishedAt - foreground.startedAt) / 1000,
          queuedAssignments:receipts.filter(beat => beat.assignment || beat.queuedAt != null).length,
          dependencyQueues:receipts.filter(beat => beat.after?.length).length,
          chatQueues:receipts.filter(beat => beat.after?.length === 0).length,
          assignments:workers.length,
          projects:[...new Set(workers.flatMap(({thread,turn}) => [names.get(thread.projectId),...(turn.workspaces ?? []).map(p => p.name)]))],
          agents:agents.map(({key,dependsOn,status,estimatedSeconds,durationMs}) =>
            ({key,dependsOn,status,estimatedSeconds,durationMs})),
          workers:workers.map(({thread,turn})=>({project:names.get(thread.projectId),turnId:turn.id,status:turn.status,
            toolRounds:turn.history.filter(m=>m.calls?.length).length,extensions:turn.items.filter(i=>i.name==='continue_development').length,
            startedAt:turn.startedAt,finishedAt:turn.finishedAt,repairs:turn.acceptance?.repairs,review:turn.acceptance?.phase})),
          blockedAssignments:receipts.filter(beat=>beat.assignment && beat.state==='failed').map(beat=>({turnId:beat.turnId,error:beat.error})),
          workerErrors:workers.map(({turn}) => turn.error).filter(Boolean),
        };
      }
      await delay(100);
    }
  } finally {
    service.stop();
  }

}

for(const scenario of scenarios.filter(s=>!selected.length || selected.includes(s.id))){
  const dir=join(base,scenario.id),cwd=join(dir,'projects');
  for(const p of scenario.projects)mkdirSync(join(cwd,p),{recursive:true});
  for(const [name,body] of Object.entries(scenario.seed??{}))writeFileSync(join(cwd,name),body);
  const start=Date.now();let result;
  try{result=runner==='codex'?await codex(cwd,scenario.prompt):await superAgent(cwd,scenario,join(dir,'state'));}
  catch(e){result={status:'failed',error:e.message};}
  const seconds=(Date.now()-start)/1000;
  const verification=verify(scenario,cwd);
  const record={scenario:scenario.id,runner,seconds,...result,verified:verification===''};
  const errors=[verification];
  if (runner === 'super' && scenario.requiredHandoffs) {
    const error=verifyHandoffs(scenario,join(dir,'state','state.json'));
    record.handoffsVerified=!error;
    errors.push(error);
  }
  const failures=errors.filter(Boolean);
  if(failures.length) writeFileSync(join(dir,'verification.log'),failures.join('\n'));
  if(result.status !== 'completed' || failures.length) process.exitCode=1;
  writeFileSync(join(dir,'result.json'),JSON.stringify(record,null,2));console.log(JSON.stringify(record));
}
