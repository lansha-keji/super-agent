import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';

test('managed workspaces preserve thread roots, parentage and copies across restart', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agent-workspace-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const original = join(directory, 'repo');
  mkdirSync(original);
  const legacy = { id: 'old', projectId: 'p', cwd: original, title: 'Old', turns: [] };
  writeFileSync(join(directory, 'state.json'), JSON.stringify({ version: 1,
    projects: [{ id: 'p', name: 'repo', cwd: original }], threads: { old: legacy } }));
  const newRoot = join(directory, 'chosen');
  mkdirSync(newRoot);
  const options = { directory, emit() {}, chooseFolder: () => newRoot };
  let service = createService(options);
  t.after(() => service.stop());
  const request = (method, params) => service.request(method, params);
  const direct = await request('thread/start');
  const root = (await request('workspace/read')).projects.find(p => p.id === direct.projectId);
  assert.equal(direct.cwd, join(root.cwd, '会话-' + direct.id));
  const p = await request('project/create', { name: '图表' });
  assert.equal(p.cwd, join(root.cwd, '图表'));
  for (const name of ['图表', '../outside', '.', 'a/b', 'a\\b']) await assert.rejects(request('project/create', { name }));
  const a = await request('thread/start', { projectId: p.id });
  const b = await request('thread/start', { projectId: p.id });
  for (const thread of [a, b]) writeFileSync(join(thread.cwd, 'index.html'), thread.id);
  const side = await request('thread/start', { projectId: p.id, sideChat: true, parentId: a.id });
  assert.equal(side.cwd, a.cwd);
  await assert.rejects(request('thread/start', { projectId: root.id, sideChat: true, parentId: b.id }));
  const copy = await request('thread/fork', { id: a.id });
  assert.equal(readFileSync(join(copy.cwd, 'index.html'), 'utf8'), a.id);
  writeFileSync(join(copy.cwd, 'index.html'), 'copy');
  await request('workspace/choose');
  const other = await request('project/create', { name: '图表' });
  assert.equal(other.cwd, join(newRoot, '图表'));
  service.stop();
  service = createService(options);
  assert.equal((await request('thread/read', { id: side.id })).parentId, a.id);
  assert.deepEqual(await request('thread/read', { id: 'old' }), legacy);
  for (const thread of [a, b, side]) {
    assert.equal((await request('file/read', { id: thread.id, path: 'index.html' })).text, thread.parentId || thread.id);
    assert.equal((await request('project/preview', { id: thread.id, path: 'index.html' })).cwd, thread.cwd);
  }
});

test('slash forks share the selected workspace and deleting a chat removes only its side chats', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agent-chat-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const service = createService({ directory, emit() {} });
  t.after(() => service.stop());
  const root = await service.request('thread/start');
  writeFileSync(join(root.cwd, 'note.txt'), 'keep');
  const side = await service.request('thread/start', { parentId: root.id, sideChat: true });
  const fork = await service.request('thread/fork', { id: root.id, location: 'current' });
  const blank = await service.request('thread/start', { workspaceThreadId: root.id });
  await service.request('thread/delete', { id: root.id });
  for (const { id } of [root, side]) await assert.rejects(service.request('thread/read', { id }), /不存在/);
  for (const { id } of [fork, blank]) assert.equal((await service.request('thread/read', { id })).cwd, root.cwd);
  assert.equal(readFileSync(join(root.cwd, 'note.txt'), 'utf8'), 'keep');
});
