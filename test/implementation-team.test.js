import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Coordinator } from '../src/coordinator.js';
import { Session } from '../src/session.js';
import { execute } from '../src/tools.js';
import { observation } from '../src/project-monitor.js';

const stages = [{ name: '制作和验证', seconds: 90, risk: '入口可能错误' }];
const games = ['pinball', 'sokoban', 'treasure'];
const implementations = {
  parent_task: '在共享入口页链接三个小游戏并验收。',
  integration_files: ['games/index.html'],
  agents: games.map((role, index) => ({ role, task: '实现 ' + role, write_directory: 'games/' + role,
    estimated_seconds:45 + index * 10 })),
};
const config = { provider: 'compatible', baseUrl: 'http://localhost/v1', auth: 'none', model: 'fixture' };
const signal = new AbortController().signal;
const call = (name, args) => ({kind:'assistant', text:'', calls:[{name, id:name, arguments:JSON.stringify(args)}]});
const answer = text => ({kind:'assistant', text, calls:[]});
function workspace(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'implementation-team-')));
  t.after(() => rmSync(cwd, { recursive:true, force:true }));
  return cwd;
}

test('one Super Agent dispatch starts three concurrent writers and a lead in one workspace', { timeout:8000 }, async t => {
  const cwd = workspace(t);
  const worker = {id:'worker', title:'游戏', projectId:'project', cwd, mode:'readOnly', turns:[]};
  const store = {state:{threads:{worker}}, save() {}, thread:id => store.state.threads[id]};
  const finished = Promise.withResolvers(), entryReady = Promise.withResolvers();
  const started = new Set();
  const session = new Session(store, method => {
    if (method === 'turn/completed') finished.resolve();
  });
  const coordinator = new Coordinator(store, session, {config:() => config, notify() {},
    playPage:async (root,path)=>{assert.equal(readFileSync(join(root,path),'utf8'),index);return {interacted:false,errors:[],observations:[{title:'entry'}]};},
    assessDelivery:async () => {
      for (const game of games) assert.ok(existsSync(join(cwd,'games',game,'index.html')));
      return {status:'pass',summary:'三个文件已生成',checks:[],evidence:[]};
    }});
  t.after(() => coordinator.stop());
  t.mock.method(globalThis, 'fetch', async () => Response.json({data:[]}));
  const index = games.map(id => '<a href="' + id + '/index.html">' + id + '</a>').join('\n');
  session.sampleTurn = async (_config, {thread, tools,instructions}) => {
    const history = thread.turns[0].history;
    if (thread === worker) {
      assert.equal(tools.some(tool => tool.name === 'delegate_agents'), false);
      assert.ok(instructions.includes('实现 pinball'));
      assert.ok(tools.some(tool=>tool.name==='complete_stage'));
      if (!existsSync(join(cwd, 'games/index.html'))) return call('write_file', {path:'games/index.html', content:index});
      if (!thread.turns[0].items.some(i=>i.name==='check_local_page')) {
        assert.ok(tools.some(tool=>tool.name==='check_local_page'));
        return call('check_local_page',{path:'games/index.html',actions:[]});
      }
      if (!entryReady.settled) {
        assert.equal(started.size, 3);
        assert.equal(readFileSync(join(cwd, 'games/index.html'), 'utf8'), index);
        entryReady.settled = true;
        entryReady.resolve();
        return call('wait_for_agents', {});
      }
      assert.ok(tools.some(tool => tool.name === 'run_command'));
      if (!thread.turns[0].items.some(i=>i.args?.include_files)) {
        assert.match(history.at(-1).content[0].text, /Background agent results/);
        assert.ok(tools.find(tool=>tool.name==='edit_file').parameters.properties.include_files);
        return call('edit_file',{path:'games/index.html',old_text:index,new_text:'<main>{{file:1}}{{file:2}}{{file:3}}</main>',
          include_files:games.map(id=>'games/'+id+'/index.html')});
      }
      return answer('集成完成');
    }
    const context=JSON.parse(history[0].content[0].text);
    assert.equal(context.integration,implementations.parent_task);
    const id = context.assignment.split(' ')[1];
    const path = 'games/' + id + '/index.html';
    if (history.length === 1) {
      assert.ok(tools.some(tool => tool.name === 'write_file'));
      assert.equal(tools.some(tool => tool.name === 'run_command'), false);
      started.add(id);
      await entryReady.promise;
      return call('write_file', {path, content:'<title>' + id + '</title>'});
    }
    if (history.length === 3) return call('edit_file', {path, old_text:'</title>', new_text:' game</title>'});
    return answer(path);
  };
  const parent = coordinator.open();
  const tool = coordinator.options(parent).tools.find(t => t.name === 'dispatch_task');
  const receipt = JSON.parse(await tool.run({threadId:worker.id, task:'制作三个独立小游戏', stages, implementations,
    acceptance:[{kind:'inspect',path:'games/index.html',expect:'展示三个入口'}]}, {signal}));
  assert.equal(parent.heartbeats.length, 1);
  assert.equal(session.active.has(parent.id), false);
  assert.equal(receipt.implementations.length, 3);
  await finished.promise;
  const [turn] = worker.turns;
  assert.equal(turn.status, 'completed', turn.error);
  assert.equal(turn.items.find(i=>i.name==='check_local_page').status,'completed');
  assert.equal(readFileSync(join(cwd,'games/index.html'),'utf8'),'<main>'+games.map(id=>'<title>'+id+' game</title>').join('')+'</main>');
  const batch = turn.items.find(i => i.agentGraph);
  const reports = JSON.parse(batch.text);
  assert.equal(batch.status, 'completed');
  assert.equal(batch.agents.length, 3);
  assert.ok(Math.max(...batch.agents.map(a => a.startedAt)) < Math.min(...batch.agents.map(a => a.finishedAt)));
  for (const [i, id] of games.entries()) {
    const path = 'games/' + id + '/index.html';
    assert.equal(readFileSync(join(cwd, path), 'utf8'), '<title>' + id + ' game</title>');
    assert.deepEqual(reports[i].files, [path]);
    assert.equal(observation(turn).agents[i].lastWritten, path);
  }
});

test('invalid directory plans fail before project, chat or heartbeat creation', t => {
  const store = {state:{threads:{}}, save() {}};
  const coordinator = new Coordinator(store, {}, {handlers:{}, notify() {}});
  t.after(() => coordinator.stop());
  const parent = coordinator.open();
  for (const directory of ['games/pinball', 'GAMES/PINBALL/css', '../sibling', '/root', 'games/index.html', '.git/objects']) {
    const plan = structuredClone(implementations);
    plan.agents[1].write_directory = directory;
    assert.throws(() => coordinator.dispatch({projectName:'games', task:'games', stages, implementations:plan}, parent), /目录/);
  }
  assert.deepEqual(Object.keys(store.state.threads), [parent.id]);
  assert.deepEqual(parent.heartbeats, []);
});

test('embedding fragments is atomic and only resolves declared outputs once',async t=>{
  const cwd=workspace(t),ctx={cwd,signal,mode:'full',approve:async()=>true};
  await execute('write_file',{path:'a.txt',content:'content with {{file:2}} and $&'},ctx);
  await execute('write_file',{path:'index.html',content:'old'},ctx);
  const edit=(new_text,include_files)=>execute('edit_file',{path:'index.html',old_text:'old',new_text,include_files},ctx);
  await assert.rejects(edit('{{file:1}}',['a.txt']),/尚未/);
  ctx.deliveredFiles=new Set(['a.txt','gone.txt']);
  await assert.rejects(edit('{{file:1}}{{file:2}}',['a.txt','gone.txt']),/ENOENT/);
  await assert.rejects(edit('{{file:1}}{{file:1}}',['a.txt']),/占位符/);
  await assert.rejects(edit('{{file:1}}{{file:2}}',['a.txt']),/未列出/);
  assert.equal(readFileSync(join(cwd,'index.html'),'utf8'),'old');
  await edit('{{file:1}}',['a.txt']);
  assert.equal(readFileSync(join(cwd,'index.html'),'utf8'),'content with {{file:2}} and $&');
});

test('writing workers cannot write outside their directory, follow a link or create directories in review mode', async t => {
  const cwd = workspace(t);
  const ctx = {cwd, signal, mode:'workspace', writeDirectory:'games/one'};
  const write = (path, context = ctx) => execute('write_file', { path, content:'text' }, context);
  await assert.rejects(write('games/one/../two/index.html'), /只能写入/);
  await assert.rejects(write('games/one/.ENV'), /只能写入/);
  await assert.rejects(write('games/one/index.html', {...ctx, mode:'readOnly'}), /只读/);
  assert.equal(existsSync(join(cwd,'games')), false);
  mkdirSync(join(cwd,'games','two'), {recursive:true});
  symlinkSync(join(cwd,'games','two'), join(cwd,'games','one'));
  await assert.rejects(write('games/one/nested/index.html'), /真实路径|符号链接/);
  assert.equal(existsSync(join(cwd,'games','two','nested')), false);
});

test('an implementation worker reporting completion without a successful write is recorded as failed', async t => {
  const cwd = workspace(t);
  const session = new Session({save() {}}, () => {});
  session.sampleTurn = async () => answer('完成');
  const state = {turn:{items:[{text:'build'}]}, agentsStarted:0};
  const args = {tasks:[implementations.agents[0]]};
  const item = {};
  const dispatch = writable => session.delegate({args, state, config, thread:{cwd}, item, post() {}, instructions:'', signal, writable});
  assert.throws(() => dispatch(false), /只读/);
  const [report] = JSON.parse(await dispatch(true));
  assert.equal(report.status, 'failed');
  assert.match(report.report, /未写入文件/);
  assert.equal(item.agentGraph.status, 'failed');
});

test('a coordinator plan preserves evidence paths and read-only dependencies before any side effects', async t => {
  const {validateImplementationPlan}=await import('../src/implementation-team.js');
  const agents=[{key:'audit',role:'source audit',task:'read contract',paths:['contract.json']},
    {key:'writer',role:'implementation',task:'apply audit',write_directory:'lib',depends_on:['audit'],estimated_seconds:30}];
  const plan={parent_task:'验收',agents};
  const validated=validateImplementationPlan(plan);
  assert.deepEqual(validated.agents[0].paths,['contract.json']);
  assert.equal(validated.agents[0].write_directory,undefined);
  assert.deepEqual(validated.agents[1].depends_on,['audit']);
  assert.equal(validated.agents[1].estimated_seconds,30);
  const coordinator=new Coordinator({state:{threads:{}},save(){}},{},{handlers:{},notify(){}});
  t.after(()=>coordinator.stop());
  const parent=coordinator.open();
  for(const [patch,error] of [[{key:'writer'},/唯一/],[{depends_on:['writer']},/循环/],[{depends_on:['absent']},/其他任务/],[{paths:['']},/文件路径/],[{estimated_seconds:0},/预计秒数/]]) {
    assert.throws(()=>coordinator.dispatch({projectName:'test',task:'test',stages,
      implementations:{...plan,agents:[{...agents[0],...patch},agents[1]]}},parent),error);
  }
  assert.equal(parent.heartbeats.length,0);
});
