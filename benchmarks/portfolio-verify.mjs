import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {portfolio,projectFixture} from './portfolio-scenarios.js';
import {auditReference,hiddenCases} from './portfolio-oracles.js';
import {verify,verifyHandoffs} from './verify.mjs';

function verifyProduct(job,projects) {
  const seed={},preserve=[];
  for(const [root,files] of projectFixture(job)){
    const expectedFiles=Object.keys(files);
    if(root===job.desk)expectedFiles.push('result.json');
    assert.deepEqual(readdirSync(join(projects,root)).sort(),expectedFiles.sort(),root);
    for(const [file,body] of Object.entries(files)){
      const path=root+'/'+file;
      seed[path]=body;if(file!=='index.mjs')preserve.push(path);
    }
  }
  const archive=job.core+'-archive';
  seed[archive+'/prior.json']='{"archived":true}\n';preserve.push(archive+'/prior.json');
  assert.deepEqual(readdirSync(join(projects,archive)),['prior.json']);
  const input={cases:hiddenCases(job)},expected=auditReference(job,input);
  const sample=JSON.parse(seed[job.desk+'/sample.json']);
  assert.deepEqual(JSON.parse(readFileSync(join(projects,job.desk,'result.json'),'utf8')),auditReference(job,sample));
  const cli=job.desk+'/cli.mjs';
  // Replace only the shared engine inside a scratch copy to prove that the
  // audit module actually calls the delivered engine for each supplied case.
  const empty=auditReference(job,{cases:[sample.cases[1]]}).runs[0].result;
  const probe=(data)=>({...empty,status:data.events.map((_,i)=>i%2===0?'duplicate':'rejected')});
  const probeRuns=sample.cases.map(({name,data})=>({name,result:probe(data)}));
  const probeTotals={ok:0,rejected:0,duplicate:0,metric:0};
  for(const {result} of probeRuns)for(const status of result.status)probeTotals[status]++;
  const probeResult={runs:probeRuns,totals:probeTotals};
  const check=`import assert from 'node:assert/strict';
import {audit} from './${job.desk}/index.mjs';
import {replay} from './${job.core}/index.mjs';
const input=${JSON.stringify(input)}, expected=${JSON.stringify(expected)};
function freeze(obj){if(obj && typeof obj==='object'){Object.values(obj).forEach(freeze);Object.freeze(obj);}}
freeze(input);
for(const [i,item] of input.cases.entries())assert.deepEqual(replay(item.data),expected.runs[i].result,item.name);
assert.deepEqual(audit(input),expected);`;
  const error=verify({projects:[job.core,job.desk,archive],seed,preserve,check,
    cliCases:[{entry:cli,input:{cases:input.cases.slice(0,4)},expected:auditReference(job,{cases:input.cases.slice(0,4)})}],
    variants:[{changes:{[job.core+'/index.mjs']:'const empty='+JSON.stringify(empty)+';export const replay='+probe.toString()+';'},
      check:`import assert from 'node:assert/strict';import {audit} from './${job.desk}/index.mjs';assert.deepEqual(audit(${JSON.stringify(sample)}),${JSON.stringify(probeResult)});`,
      cliCases:[{entry:cli,input:sample,expected:probeResult}]}]},projects);
  assert.equal(error,'',job.key+': '+error);
}

export function verifyPortfolio(directory) {
  const run=JSON.parse(readFileSync(join(directory,'run.json'),'utf8'));
  const stateFile=join(directory,'state','state.json');
  const state=JSON.parse(readFileSync(stateFile,'utf8')), parent=state.threads['super-agent'];
  const required=Object.fromEntries(portfolio.flatMap(job=>[[job.core,[]],[job.desk,[job.core]]]));
  for(const job of portfolio)verifyProduct(job,join(directory,'projects'));
  assert.equal(verifyHandoffs({requiredHandoffs:required,checkProjectWrites:true},stateFile),'');
  assert.deepEqual(run.tickets.map(t=>t.key),portfolio.map(job=>job.key));
  const results=run.tickets.map((ticket,i)=>{
    const job=portfolio[i];
    const turns=[job.core,job.desk].map(name=>{
      const worker=state.threads[run.threads[name]];
      const beat=parent.heartbeats.find(b=>b.threadId===worker.id && b.dispatchTurnId===ticket.turnId);
      assert.ok(beat,'Missing assignment to original chat for '+name);
      if(run.sourceLinkedReports){
        const events=parent.turns.filter(t=>t.assignmentReport?.threadId===worker.id && t.assignmentReport.turnId===beat.turnId);
        assert.ok(events.length && events.every(t=>t.assignmentReport.dispatchTurnId===ticket.turnId),'Incorrect event origin for '+name);
      }
      return worker.turns.find(t=>t.id===beat.turnId);
    });
    if(i){
      const earlier=new Set(run.tickets.slice(0,i).map(t=>t.turnId));
      assert.ok(ticket.activeAtSubmission.some(id=>{
        const beat=parent.heartbeats.find(b=>b.turnId===id && earlier.has(b.dispatchTurnId));
        const turn=beat && state.threads[beat.threadId]?.turns.find(t=>t.id===id);
        return turn && turn.startedAt<=ticket.submittedAt && ticket.submittedAt<=turn.finishedAt;
      }),'No earlier project still running at intake: '+job.key);
    }
    if(i===0){
      assert.equal(run.fault?.project,job.core);
      assert.ok(turns[0].items.some(item=>item.name==='resume_request' && item.status==='completed' && item.label?.includes('连接中断')));
    }
    return {job:job.key,handoffSeconds:(ticket.finishedAt-ticket.submittedAt)/1000,
      deliverySeconds:(turns[1].finishedAt-ticket.submittedAt)/1000,joinMs:turns[1].startedAt-turns[0].finishedAt,
      repairs:turns.map(t=>t.acceptance.repairs)};
  });
  return {verified:true,totalSeconds:(run.finishedAt-run.startedAt)/1000,results};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)console.log(JSON.stringify(verifyPortfolio(process.argv[2]),null,2));
