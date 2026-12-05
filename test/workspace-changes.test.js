import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,symlinkSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {workspaceChanges} from '../src/workspace-changes.js';
import {lineChange} from '../src/project-activity.js';

function fixture(t) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'sa-changes-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  return {cwd,id:'p'};
}

test('dock Git list scopes paths, follows renames and previews both stages and deleted files',async t=>{
  const root=fixture(t);
  const git=(...args)=>execFileSync('git',['-C',root.cwd,'-c','user.name=test','-c','user.email=t@local',...args]);
  git('init','-q');
  const cwd=join(root.cwd,'nested');mkdirSync(cwd);
  const p={id:'child',cwd};
  const put=(name,text)=>writeFileSync(join(cwd,name),text);
  put('mix','base\n');put('old','moved\n');put('gone','removed\n');
  git('add','.');git('commit','-qm','base');
  assert.deepEqual((await workspaceChanges(p,[])).entries,[]);
  git('mv','nested/old','nested/新 name');
  rmSync(join(cwd,'gone'));put('mix','staged\n');git('add','nested/mix');put('mix','working\n');
  put('line\nbreak','new\nmore');put('.env.hidden','protected\n');put('raw.bin',Buffer.from([0,1]));
  writeFileSync(join(root.cwd,'outside'),'outside');symlinkSync(join(root.cwd,'outside'),join(cwd,'link'));
  const list=await workspaceChanges(p,[]),files=Object.fromEntries(list.entries.map(f=>[f.path,f]));
  assert.equal(list.source,'git');
  assert.deepEqual(Object.keys(files).sort(),['gone','line\nbreak','link','mix','raw.bin','新 name'].sort());
  assert.deepEqual([files['新 name'].kind,files['新 name'].oldPath],['renamed','old']);
  assert.deepEqual([files.gone.kind,files.gone.removed,files.mix.added,files['line\nbreak'].added],['deleted',1,1,2]);
  const patch=async name=>(await workspaceChanges(p,[],name)).text;
  assert.match(await patch('mix'),/已暂存[\s\S]*-base[\s\S]*\+staged[\s\S]*未暂存[\s\S]*-staged[\s\S]*\+working/);
  assert.match(await patch('gone'),/-removed/);
  assert.match(await patch('新 name'),/rename from/);
  assert.match(await patch('line\nbreak'),/\+new\n\+more$/);
  assert.match(await patch('raw.bin'),/无法预览/);
  assert.match(await patch('link'),/无法预览/);
  await assert.rejects(patch('../outside'));await assert.rejects(patch('.env.hidden'));
});

test('dock works before first commit and for a staged deletion recreated on disk',async t=>{
  const p=fixture(t);
  const git=(...args)=>execFileSync('git',['-C',p.cwd,'-c','user.name=t','-c','user.email=t@local',...args]);
  git('init','-q');writeFileSync(join(p.cwd,'f'),'initial\n');git('add','f');
  assert.equal((await workspaceChanges(p,[])).entries[0].added,1);
  assert.match((await workspaceChanges(p,[],'f')).text,/\+initial/);
  git('commit','-qm','initial');git('rm','-q','f');writeFileSync(join(p.cwd,'f'),'recreated\n');
  const {entries}=await workspaceChanges(p,[]);assert.equal(entries.length,1);assert.equal(entries[0].kind,'modified');
  assert.match((await workspaceChanges(p,[],'f')).text,/-initial[\s\S]*\+recreated/);
});

test('non-Git dock includes parent and child writes, handles legacy receipts and isolates managed chats',async t=>{
  const p=fixture(t),cwd=join(p.cwd,'a');mkdirSync(cwd);mkdirSync(join(p.cwd,'b'));
  writeFileSync(join(cwd,'new'),'created\n');
  const entry=(path,text,props)=>({status:'completed',name:'write_file',path,text,...props});
  const thread={id:'a',projectId:p.id,cwd,turns:[{items:[
    entry('new','Created new'),entry('legacy','Updated legacy'),entry('.env','Updated .env'),
    {agents:[{entries:[entry('updated','Updated updated',{fileChange:lineChange('old\n','changed\n',true)})]}]}
  ]}]};
  const threads=[thread,{...thread,id:'b',cwd:join(p.cwd,'b')}];
  const list=await workspaceChanges(thread,threads);
  assert.equal(list.source,'agent');
  assert.deepEqual(list.entries.map(f=>f.path),['new','legacy','updated']);
  assert.match((await workspaceChanges(thread,threads,'new')).text,/\+created/);
  assert.match((await workspaceChanges(thread,threads,'updated')).text,/-old\n\+changed/);
  assert.match((await workspaceChanges(thread,threads,'legacy')).text,/没有保留/);
  assert.equal((await workspaceChanges(p,threads)).entries.length,6);
});
