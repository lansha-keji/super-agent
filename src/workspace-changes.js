import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { canonicalProject, sensitive, sourceFile } from './tools.js';
import { projectWrites } from './project-activity.js';

const run = promisify(execFile);
const previewLimit = 80000;
const validPath = path => typeof path === 'string' && !isAbsolute(path) && !path.includes('\0') &&
  path.split('/').every(part => part && part !== '.' && part !== '..' && !sensitive(part));

async function git(cwd, args) {
  return (await run('/usr/bin/git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', ...args],
  {cwd, timeout:15000, maxBuffer:8*1024*1024, env:{...process.env, LC_ALL:'C'}})).stdout;
}

async function gitFiles(cwd) {
  let prefix;
  try {
    prefix = (await git(cwd, ['rev-parse', '--show-prefix'])).replace(/\n$/, '');
  } catch (error) {
    if (/not a git repository/i.test(error.stderr)) return null;
    throw error;
  }
  const output = await git(cwd, ['status', '--porcelain=v1', '-z', '--find-renames', '--untracked-files=all', '--', '.']);
  const rows = output.split('\0');
  const entries = new Map();
  for (let index = 0; index < rows.length && rows[index]; index++) {
    const xy = rows[index].slice(0,2);
    const name = rows[index].slice(3);
    const from = /[RC]/.test(xy) ? rows[++index] : null;
    if (!name.startsWith(prefix)) continue;
    const path = name.slice(prefix.length);
    if (!validPath(path)) continue;
    const previous = from?.startsWith(prefix) ? from.slice(prefix.length) : null;
    const oldPath = validPath(previous) ? previous : null;
    const untracked = xy === '??';
    // Git can report a staged deletion and a new working file at the same path.
    if (untracked && entries.has(path)) {
      Object.assign(entries.get(path), {kind:'modified', untracked:true});
      continue;
    }
    const kind = /U|AA|DD/.test(xy) ? 'conflict' : xy.includes('D') ? 'deleted' :
      oldPath && xy.includes('R') ? 'renamed' : from || untracked || xy.includes('A') ? 'added' : 'modified';
    entries.set(path, {path, oldPath, xy, kind, untracked});
  }
  return [...entries.values()];
}

async function addLineCounts(cwd, files) {
  if (!files.length) return;
  let base='HEAD';
  try { await git(cwd,['rev-parse','--verify','--quiet','HEAD']); }
  catch (error) {
    if (error.code!==1) throw error;
    base=(await git(cwd,['hash-object','-t','tree','/dev/null'])).trim();
  }
  const rows=(await git(cwd,['diff','--relative','--numstat','-z','--no-ext-diff','--no-textconv','--find-renames',base,'--','.'])).split('\0');
  const byPath=new Map(files.map(file=>[file.path,file]));
  for (let i=0;i<rows.length && rows[i];i++) {
    const match=/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rows[i]);
    if (!match) continue;
    let path=match[3];
    if (!path) { path=rows[i+2]; i+=2; } // -z encodes renames as two additional paths.
    const file=byPath.get(path);
    if (file && !file.untracked && match[1]!=='-') Object.assign(file,{added:Number(match[1]),removed:Number(match[2])});
  }
  let budget=4*1024*1024;
  for (const file of files.filter(f=>f.xy==='??').slice(0,128)) {
    try {
      const info=await lstat(join(cwd,file.path));
      if (!info.isFile() || info.size>budget || info.size>1000000) continue;
      budget-=info.size;
      const {text}=await sourceFile(cwd,file.path);
      file.added=text ? text.split('\n').length-Number(text.endsWith('\n')) : 0;
      file.removed=0;
    } catch { /* Binary and inaccessible files remain visible without line counts. */ }
  }
}

function limited(text) {
  return text.length > previewLimit ? text.slice(0,previewLimit) + '\n… 差异过长，仅显示前 80000 个字符' : text;
}
async function newFileDiff(cwd, path) {
  try {
    const {text} = await sourceFile(cwd,path);
    if (!text) return '新增空文件';
    return limited(text.slice(0,previewLimit+1).replace(/\n$/,'').split('\n').map(line=>'+'+line).join('\n'));
  } catch (error) {
    if (error.code === 'ENOENT') return '文件已移除';
    return '无法预览此文件，仅支持 1 MB 以内的 UTF-8 普通文本';
  }
}

async function gitDetail(cwd, file) {
  const paths = file.oldPath ? [file.oldPath, file.path] : [file.path];
  const args = ['diff','--relative','--no-color','--no-ext-diff','--no-textconv','--ignore-submodules=all',
    file.oldPath ? '--find-renames' : '--no-renames'];
  const parts = [];
  async function append(title, extra) {
    const patch = await git(cwd,[...args,...extra,'--',...paths]);
    if (patch) parts.push(title+'\n'+patch.replace(/\n$/,''));
  }
  if (file.kind === 'conflict') await append('合并冲突', ['--cc']);
  else {
    if (![' ','?'].includes(file.xy[0])) await append('已暂存', ['--cached']);
    if (![' ','?'].includes(file.xy[1])) await append('未暂存', []);
  }
  if (file.untracked) parts.push('未跟踪\n'+await newFileDiff(cwd,file.path));
  return limited(parts.join('\n\n')) || '此项没有可显示的文本差异';
}

// Only paths returned by the scoped status/history lookup may reach the diff reader.
export async function workspaceChanges(target, threads, path) {
  const cwd = canonicalProject(target.cwd);
  if (path !== undefined && !validPath(path)) throw Error('请选择项目内可查看的相对路径');
  let files;
  try { files = await gitFiles(cwd); }
  catch { throw Error('无法读取 Git 状态，请刷新重试'); }
  if (files !== null) {
    if (path === undefined) {
      // The file list also works when Git cannot compute optional line totals.
      await addLineCounts(cwd,files).catch(()=>{});
      return {source:'git',entries:files};
    }
    const file = files.find(f=>f.path===path);
    try { return {text:file ? await gitDetail(cwd,file) : '此文件没有 Git 变更'}; }
    catch (error) {
      return {text:error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? '差异超过 8 MB，无法预览' : '读取差异失败，请刷新重试'};
    }
  }
  const owner = {id:target.projectId ?? target.id, cwd};
  const {entries} = projectWrites(threads,owner,path);
  if (path === undefined) return {source:'agent',entries:entries.filter(f=>validPath(f.path))};
  const file = entries.find(f=>f.path===path);
  if (!file) return {text:'此文件没有 Agent 写入记录'};
  if (file.kind==='added') return {text:'首次由 Agent 创建 · 当前文件\n'+await newFileDiff(cwd,path)};
  return {text:file.patch ? '最近一次写入\n'+file.patch : '写入记录没有保留可预览的差异'};
}
