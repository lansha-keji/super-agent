import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { materialize, snapshotFiles } from './snapshot.js';
import { mkdir, mkdtemp, rename, rm, stat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

const run = promisify(execFile);
async function git(cwd, ...args) {
  try {
    const result = await run('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
      { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
    return result.stdout.trimEnd();
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message);
  }
}

export async function projectGitSummary(cwd) {
  const read=(...args)=>git(cwd,'--no-optional-locks','-c','core.fsmonitor=false',...args);
  try {
    let root;
    try { root=await read('rev-parse','--show-toplevel'); }
    catch(error) {
      if (/not a git repository/i.test(error.message)) return {repository:false};
      throw error;
    }
    const status=await read('status','--porcelain=v2','--branch','--no-renames','--untracked-files=all','-z','--','.');
    const rows=status.split('\0');
    const head=rows.find(row=>row.startsWith('# branch.head '))?.slice(14);
    const oid=rows.find(row=>row.startsWith('# branch.oid '))?.slice(13);
    const branch=head==='(detached)' ? oid?.slice(0,8) : head;
    const base=oid==='(initial)' ? await read('hash-object','-t','tree','/dev/null') : 'HEAD';
    const stats=await read('diff','--numstat','--no-ext-diff','--no-textconv','--no-renames',base,'--','.');
    let added=0,removed=0;
    for (const line of stats.split('\n')) {
      const match=/^(\d+)\t(\d+)\t/.exec(line);
      if (match) { added+=Number(match[1]); removed+=Number(match[2]); }
    }
    let budget=8*1024*1024,partial=false;
    const untracked=rows.filter(row=>row.startsWith('? '));
    for (const row of untracked.slice(0,256)) {
      let handle;
      try {
        handle=await open(join(root,row.slice(2)),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        const info=await handle.stat();
        if (!info.isFile()) continue;
        if (info.size>budget || info.size>1024*1024) {partial=true;continue;}
        budget-=info.size;
        const bytes=Buffer.alloc(info.size);
        const {bytesRead}=await handle.read(bytes);
        if(bytesRead!==info.size) {partial=true;continue;}
        if(bytes.length && !bytes.includes(0)) {
          for(const byte of bytes) if(byte===10) added++;
          if(bytes.at(-1)!==10) added++;
        }
      } catch {partial=true;} finally {await handle?.close();}
    }
    partial ||= untracked.length>256;
    return {repository:true,branch,partial,changed:rows.filter(row=>/^[12u?] /.test(row)).length,added,removed};
  } catch { return {error:'Git 状态暂不可用'}; }
}

export async function branches(cwd) {
  return (await git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/')).split('\n')
    .filter(ref => ref && !ref.endsWith('/HEAD'));
}

export async function compareBranch(cwd, ref) {
  if (!(await branches(cwd)).includes(ref)) throw new Error('目标分支不存在');
  const diff = await git(cwd, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', ref + '...HEAD', '--');
  if (!diff) throw new Error('当前提交与目标分支没有可审查的差异');
  return diff.length <= 56000 ? diff : diff.slice(0, 56000) + '\n[差异过长，仅包含前 56000 个字符]';
}

export async function createChatWorktree(cwd, directory, id) {
  const prefix = await git(cwd, 'rev-parse', '--show-prefix');
  const root = join(directory, 'worktrees');
  const path = join(root, id);
  await mkdir(root, { recursive: true });
  await git(cwd, 'worktree', 'add', '--detach', path, 'HEAD');
  return { cwd: join(path, prefix), rollback: () => git(cwd, 'worktree', 'remove', '--force', path) };
}

// Publish the two-commit review repository only after both revisions exist.
export async function commitEventChanges(directory, id, files, cwd, title) {
  const parent=join(directory,'event-commits');
  const target=join(parent,id+'.git');
  await mkdir(parent,{recursive:true,mode:0o700});
  const env={PATH:'/usr/bin:/bin:/usr/local/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_AUTHOR_NAME:'Super Agent',GIT_AUTHOR_EMAIL:'agent@localhost',GIT_COMMITTER_NAME:'Super Agent',GIT_COMMITTER_EMAIL:'agent@localhost'};
  const runGit=async (...args)=>(await run('git',['-c','core.hooksPath=/dev/null',...args],{env,timeout:30000})).stdout.trim();
  if(await stat(target).catch(e=>{if(e.code!=='ENOENT')throw e;})) return runGit('--git-dir',target,'rev-parse','HEAD');
  const temp=await mkdtemp(join(parent,'build-'));
  const repo=join(temp,'review.git'), base=join(temp,'base');
  try {
    await materialize(base,files);
    await runGit('init','--bare',repo);
    for(const [tree,message] of [[base,'项目快照'],[cwd,title.slice(0,150)]]) {
      const args=['--git-dir',repo,'--work-tree',tree];
      await runGit(...args,'add','-A','-f','--',tree);
      await runGit(...args,'commit','--allow-empty','-m',message);
    }
    const commit=await runGit('--git-dir',repo,'rev-parse','HEAD');
    await rename(repo,target);
    return commit;
  } finally {await rm(temp,{recursive:true,force:true});}
}

// The review repository holds the original and repaired trees. Apply only after
// checking every selected preimage against the live working files.
export async function applyIncidentFix(directory,id,root,before,after,changes) {
  if (!changes.length || changes.some(c=>c.status!=='modified')) throw Error('修复包含授权范围外的新增或删除文件');
  const paths=changes.map(c=>c.path);
  const original=new Map(before.map(f=>[f.path,f.text]));
  const fixed=new Map(after.map(f=>[f.path,f.text]));
  const live=await snapshotFiles(root,paths);
  if (live.every(f=>f.text===fixed.get(f.path))) return;
  if (live.some(f=>!original.has(f.path) || f.text!==original.get(f.path))) throw Error('项目文件已变更，请核对修复提交');
  const args=['--git-dir='+join(directory,'event-commits',id+'.git'),'--work-tree='+root];
  const opts={cwd:root,timeout:15000,maxBuffer:12*1024*1024,env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}};
  const call=(args,input)=>new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/git',args,opts,(error,stdout)=>error?reject(Error('无法应用修复，请核对项目文件')):resolve(stdout));
    child.stdin.on('error',()=>{});child.stdin.end(input);
  });
  const patch=await call([...args,'diff','--no-ext-diff','--no-textconv','HEAD^','HEAD','--',...paths]);
  await call([...args,'apply','--whitespace=nowarn','-'],patch);
  const written=await snapshotFiles(root,paths);
  if (written.some(f=>f.text!==fixed.get(f.path))) throw Error('修复写回项目后的复查未通过');
}
