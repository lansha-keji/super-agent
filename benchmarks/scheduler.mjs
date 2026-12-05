import assert from 'node:assert/strict';
import {setImmediate as nextTick} from 'node:timers/promises';
import {Session} from '../src/session.js';
import {taskGraph} from '../src/task-graph.js';

// The reference uses the same scheduler and slots, visiting tasks in proposal order.
class ProposalOrder extends Session {
  runGraph(options) {
    return super.runGraph({...options, priority:options.tasks});
  }
}

class DepthPriority extends Session {
  runGraph(options) {
    const tasks = options.tasks.map(agent => ({key:agent.key, depends_on:agent.dependsOn}));
    const {depth} = taskGraph(tasks);
    const priority = [...options.tasks].sort((a,b) => depth.get(b.key) - depth.get(a.key));
    return super.runGraph({...options, priority});
  }
}

function generator(seed) {
  return limit => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };
}
const random = generator(34982);
const noise = generator(85379);

function workload(index) {
  const nodes = [];
  const density = [0, 10, 25, 45, 75][index % 5];
  for (let i = 0; i < 8; i++) {
    const key = 'stage-' + i;
    const parents = nodes.filter(() => random(100) < density).map(n => n.key);
    const duration = 1 + random(12);
    nodes.push({key, role:key, task:key, depends_on:parents, duration,
      estimated_seconds:Math.max(1, duration + noise(9) - 4)});
  }
  const failing = index % 4 === 0 ? nodes[random(nodes.length)].key : null;
  const expected = new Map();
  for (const node of nodes) {
    const blocked = node.depends_on.some(parent => expected.get(parent) !== 'completed');
    expected.set(node.key, blocked ? 'skipped' : node.key === failing ? 'failed' : 'completed');
  }
  for (let i = nodes.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [nodes[i], nodes[j]] = [nodes[j], nodes[i]];
  }
  return {nodes, failing, expected};
}

async function simulate(Runner, {nodes, failing, expected}) {
  const session = new Runner({save() {}}, () => {});
  const pending = new Map();
  const started = new Set();
  const byKey = new Map(nodes.map(node => [node.key, node]));
  let time = 0;
  session.runChild = async (_config, _cwd, agent, _instructions, _signal, _snapshot, _update, context) => {
    const node = byKey.get(agent.key);
    assert.equal(started.has(node.key), false);
    started.add(node.key);
    assert.deepEqual(context.reports.map(r => r.report), node.depends_on);
    const gate = Promise.withResolvers();
    pending.set(node.key, {finish:time + node.duration, resolve:gate.resolve});
    assert.ok(pending.size <= 4);
    await gate.promise;
    if (node.key === failing) throw Error('injected failure');
    return node.key;
  };
  const execution = session.delegate({
    args:{tasks:nodes}, state:{agentsStarted:0, turn:{items:[{text:'simulate'}]}},
    config:{}, thread:{cwd:process.cwd()}, item:{}, post() {}, instructions:'',
    signal:new AbortController().signal, snapshot:false,
  });
  while (pending.size) {
    time = Math.min(...Array.from(pending.values(), job => job.finish));
    for (const [key, job] of pending) {
      if (job.finish !== time) continue;
      pending.delete(key);
      job.resolve();
    }
    await nextTick();
  }
  const reports = JSON.parse(await execution);
  assert.equal(reports.length, nodes.length);
  for (const {key, status, report} of reports) {
    assert.equal(status, expected.get(key), key);
    if (status === 'failed') assert.equal(report, 'injected failure');
    assert.equal(started.has(key), status !== 'skipped');
  }
  return time;
}

const trials = 256;
const totals = {trials, fasterThanDepth:0, equalToDepth:0, slowerThanDepth:0,
  fasterThanProposal:0, equalToProposal:0, slowerThanProposal:0,
  weightedPathUnits:0, depthUnits:0, proposalOrderUnits:0};
for (let i = 0; i < trials; i++) {
  const plan = workload(i);
  const weighted = await simulate(Session, plan);
  const depth = await simulate(DepthPriority, plan);
  const proposal = await simulate(ProposalOrder, plan);
  totals.weightedPathUnits += weighted;
  totals.depthUnits += depth;
  totals.proposalOrderUnits += proposal;
  totals[weighted < depth ? 'fasterThanDepth' : weighted > depth ? 'slowerThanDepth' : 'equalToDepth']++;
  totals[weighted < proposal ? 'fasterThanProposal' : weighted > proposal ? 'slowerThanProposal' : 'equalToProposal']++;
}
console.log(JSON.stringify(totals));
