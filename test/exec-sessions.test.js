import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {realpathSync} from 'node:fs';
import {ExecSessions} from '../src/exec-sessions.js';
import {execute} from '../src/tools.js';

const ctx=()=>({execSessions:new ExecSessions(),interactive:true,mode:'full',signal:new AbortController().signal,cwd:realpathSync(tmpdir())});

test('PTY input resumes the exact process and rejects a foreign handle', async t=>{
  const c=ctx(); t.after(()=>c.execSessions.close());
  const first=JSON.parse(await execute('exec_command',{cmd:'test -t 0 && read choice && print "accepted:$choice"',tty:true,yield_time_ms:20},c));
  assert.equal(first.status,'running');
  const input={session_id:first.session_id,chars:'blue\n',yield_time_ms:5000};
  await assert.rejects(execute('write_stdin',input,ctx()),/其他任务/);
  const final=JSON.parse(await execute('write_stdin',input,c));
  assert.equal(final.exit_code,0); assert.match(final.output,/accepted:blue/);
  await assert.rejects(execute('write_stdin',input,c),/已关闭/);
});
test('poll a long pipe command and report a real failure',async t=>{
  const c=ctx(); t.after(()=>c.execSessions.close());
  const run=JSON.parse(await execute('exec_command',{cmd:'sleep 0.2; print failed; exit 17',yield_time_ms:0},c));
  await assert.rejects(execute('write_stdin',{session_id:run.session_id,chars:'x'},c),/tty/);
  await assert.rejects(execute('write_stdin',{session_id:run.session_id,yield_time_ms:3000},c),/failed.*\n退出状态 17/s);
});
test('workspace approvals apply to unified commands and terminal input',async t=>{
  const c=ctx(); c.mode='workspace'; t.after(()=>c.execSessions.close());
  c.approve=async()=>false;
  await assert.rejects(execute('exec_command',{cmd:'echo approval'},c),/拒绝/);
  await assert.rejects(execute('exec_command',{cmd:'echo x'},{...c,mode:'readOnly'}),/不可执行/);
  c.approve=async()=>true;
  const run=JSON.parse(await execute('exec_command',{cmd:'read x',scope:'system',tty:true,yield_time_ms:0},c));
  c.approve=async()=>false;
  await assert.rejects(execute('write_stdin',{session_id:run.session_id,chars:'x\n'},c),/拒绝/);
  const sandbox=JSON.parse(await execute('exec_command',{cmd:'echo sandbox',yield_time_ms:3000},{...c,approve:async()=>true}));
  assert.match(sandbox.output,/sandbox/);
});
