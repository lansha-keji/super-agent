import {directSshLogin, sshLoginTool, suppliedPassword} from './ssh-login.js';
import {pythonCommand, pythonRoot, toolPath} from './tool-runtime.js';
import { spawn } from 'node:child_process';
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const schema = (name, description, properties, required = Object.keys(properties)) =>
  ({ name, description, parameters: { type: 'object', properties, required, additionalProperties: false } });
const string = { type: 'string' };
const integer = { type: 'integer', minimum: 1 };

export const definitions = [
  schema('read_file', 'Read a UTF-8 project file with numbered lines.', { path: string, start: integer, end: integer }, ['path']),
  schema('list_files', 'List entries in a project directory.', { path: string }, []),
  schema('search_files', 'Search UTF-8 project files for a literal string.', { query: string, path: string }, ['query']),
  schema('git_changes', 'Read Git status and staged and unstaged changes for this project.', {}),
  schema('write_file', 'Create or replace one UTF-8 file. For Super Agent project assignments and child-owned outputs, missing project directories are created automatically. Otherwise the parent directory must exist.', { path: string, content: string }),
  schema('edit_file', 'Replace one unique exact substring in a project file.', { path: string, old_text: string, new_text: string }),
  schema('run_command', 'Execute a build, test, or other process requiring a shell command. Use read_file, list_files and git_changes for normal inspection. For JSON artifacts, write_file/edit_file report JSON syntax after saving. Set scope to system when the command needs internet or access outside the project sandbox.', {
    scope: { enum: ['project', 'system'], type: 'string' }, tty:{type:'boolean'}, yield_time_ms:{type:'integer',minimum:0,maximum:60000}, executable: string, args: { type: 'array', items: string }, path: string,
  }, ['executable', 'args']),
  schema('exec_command', 'Start a shell command. Return output and either an exit code or a session_id. Set tty for interactive programs such as ssh. Set scope=system for network and external paths. Poll a running session with write_stdin.', {
    cmd: string, workdir: string, tty: {type:'boolean'}, yield_time_ms:{type:'integer',minimum:0,maximum:60000},
    scope:{type:'string',enum:['project','system']},
  }, ['cmd']),
  schema('write_stdin', 'Send characters to an existing terminal session, or poll it with empty chars. For SSH authentication the local OpenSSH dialog accepts passwords directly. Wait for exit to confirm a one-shot command.', {
    session_id:string, chars:string, yield_time_ms:{type:'integer',minimum:0,maximum:60000},
  }, ['session_id']),
  schema('update_plan', 'Update the visible plan for a multi-step task.', {
    steps: { type: 'array', items: { type: 'object', properties: { text: string, status: { enum: ['pending', 'inProgress', 'completed'] } }, required: ['text', 'status'] } },
  }),
  schema('ask_user', 'Ask one question and wait for a reply when user input is essential.', { question: string }),
];

const maxFile = 1_000_000;
// Only the lead receives this option, after a worker has committed its output.
export const includeFilesParameter = {type:'array',minItems:1,maxItems:16,items:{type:'string',maxLength:4096},
  description:'Embed completed child files directly from disk. Use {{file:1}}, {{file:2}}, etc. once each in new_text, in the order of the listed project-relative files. Supply only surrounding layout or glue code. All substitutions commit in the same edit.'};
const ignored = new Set(['.git', 'node_modules', 'vendor', '.env', 'dist', 'output', '.DS_Store']);
export const sensitive = name => /^(?:\.env(?:\.|$)|\.git$)|\.(?:pem|p12|key)$/i.test(name);
const inside = (root, path) => {
  const local = relative(root, path);
  return local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local);
};

// A Mac volume can identify case and Unicode variants as the same directory.
export function coversDirectory(directory, path) {
  const key = value => value.normalize('NFC').toLowerCase();
  return key(path) === key(directory) || key(path).startsWith(key(directory) + sep);
}

export function validateWriteDirectories(directories) {
  const seen = [];
  for (const directory of directories) {
    if (typeof directory !== 'string' || !directory.trim() || directory.length > 512 ||
        directory.includes('\0') || directory.split(sep).some(part => !part || part === '.' || part === '..' || sensitive(part.toLowerCase()))) {
      throw new Error('每个实现任务需要项目内的相对子目录');
    }
    if (seen.some(other => coversDirectory(other, directory) || coversDirectory(directory, other))) {
      throw new Error('并行实现任务的写入目录重叠，请分配独立目录');
    }
    seen.push(directory);
  }
}

function requiredString(input, key, max = maxFile) {
  if (typeof input[key] !== 'string' || input[key].length > max) throw new Error('参数无效 · ' + key);
  return input[key];
}

async function projectPath(root, name = '.', creating = false) {
  if (typeof name !== 'string' || name.includes('\0')) throw new Error('路径无效');
  const target = resolve(root, name);
  const checked = path => inside(root, path) && !relative(root, path).split(sep).some(sensitive);
  if (!checked(target)) throw new Error('路径超出项目范围或属于受保护文件');
  try {
    const actual = await realpath(target);
    if (target !== actual || !checked(actual)) throw new Error('此工具只接受项目内真实路径');
    return actual;
  } catch (error) {
    if (!creating || error.code !== 'ENOENT') throw error;
    if (await realpath(dirname(target)) !== dirname(target)) throw new Error('目标目录不能是符号链接');
    return target;
  }
}

async function readText(target) {
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxFile) throw new Error('只支持最大 1 MB 的普通文件');
    const buffer = Buffer.alloc(info.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!result.bytesRead) break;
      bytesRead += result.bytesRead;
    }
    if (bytesRead > maxFile || buffer.subarray(0, bytesRead).includes(0)) throw new Error('只支持 UTF-8 文本文件');
    return new TextDecoder('utf8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

async function replaceFile(target, next, expected) {
  const stats = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stats && (!stats.isFile() || stats.nlink > 1)) throw new Error('目标必须是独立的普通文件');
  const temporary = join(dirname(target), '.super-agent-' + randomUUID());
  try {
    await writeFile(temporary, next, { flag: 'wx', mode: stats?.mode ?? 0o644 });
    const current = await readText(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (current !== expected) throw new Error('文件已在等待期间被修改，请重新读取');
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function shell(root, cwd, executable, args, signal, onOutput, reviewRoots, localHttp, start) {
  if (process.platform !== 'darwin') throw new Error('命令执行需要 macOS');
  const allowed = toolPath();
  const ancestors = new Set();
  for (const path of [...(reviewRoots ?? []), ...(pythonRoot ? [pythonRoot] : [])]) {
    for (let parent = dirname(path); !ancestors.has(parent); parent = dirname(parent)) ancestors.add(parent);
  }
  const examples=[];
  for (const path of reviewRoots ?? []) {
    const example=join(path,'.env.example');
    const stat=await lstat(example).catch(error=>{if (error.code!=='ENOENT') throw error;});
    if (stat?.isFile() && stat.nlink===1 && await realpath(example)===example) examples.push(example);
  }
  const profile = [
    '(version 1)', '(deny default)', '(import "system.sb")', '(allow process-exec process-fork sysctl-read mach-lookup)',
    '(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/opt/homebrew") (subpath "/private/var/db") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    '(deny process-exec (literal "/usr/bin/python3"))',
    ...(pythonRoot ? ['(allow file-read* (subpath (param "PYTHON")))'] : []),
    ...(reviewRoots ? reviewRoots.map((_, i) => '(allow file-read* (subpath (param "ROOT' + i + '")))') :
      ['(allow file-read* file-write* (subpath (param "PROJECT")))']),
    '(allow file-read* file-write* (subpath (param "SCRATCH")))',
    ...[...ancestors].map((_,i)=>'(allow file-read-metadata (literal (param "ANCESTOR' + i + '")))'),
    '(allow file-read-metadata (literal "/opt") (literal "/private") (literal "/private/var") (literal "/private/var/select"))',
    '(allow file-read* (literal "/private/var/select/sh"))',
    '(allow file-write-data (literal "/dev/null"))',
    '(deny network*)',
    ...(reviewRoots && localHttp ? ['(allow signal (target children))','(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))','(allow network-outbound (remote ip "localhost:*"))'] : []),
    '(deny file-read* file-write* (subpath (param "PROJECT_GIT")) (regex #"/\\.env(\\.|$)" #"\\.(pem|p12|key)$"))',
    ...examples.map((_,i)=>'(allow file-read* (literal (param "EXAMPLE'+i+'")))'),
  ].join('\n');
  const scratch = await mkdtemp(join(await realpath(tmpdir()),reviewRoots ? 'sa-review-' : 'sa-command-'));
  try {
    const launch = start ?? collect;
    return await launch('/usr/bin/sandbox-exec', ['-D', 'PROJECT=' + root, '-D', 'PROJECT_GIT=' + join(root, '.git'),
      ...(reviewRoots ?? []).flatMap((path,i) => ['-D', 'ROOT' + i + '=' + path]),
      ...examples.flatMap((path,i)=>['-D','EXAMPLE'+i+'='+path]),
      ...(pythonRoot ? ['-D','PYTHON='+pythonRoot] : []),
      '-D','SCRATCH='+scratch,
      ...[...ancestors].flatMap((path,i)=>['-D','ANCESTOR' + i + '=' + path]), '-p', profile, '/usr/bin/env', pythonCommand(executable,allowed), ...args], {
      cwd, signal, onOutput, cleanup: () => rm(scratch,{recursive:true,force:true}), env: { PATH: allowed, PYTHONDONTWRITEBYTECODE:'1', HOME: root, LANG: 'en_US.UTF-8', TERM: 'dumb', TMPDIR:scratch },
    });
  } catch (error) {
    if (start) await rm(scratch,{recursive:true,force:true});
    throw error;
  } finally {
    if (!start) await rm(scratch,{recursive:true,force:true});
  }
}

export function collect(executable, args, { cwd, signal, onOutput, env = process.env }) {
  signal?.throwIfAborted();
  return new Promise((resolveResult, reject) => {
    const child = spawn(executable, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    function kill() {
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') child.kill('SIGKILL');
      }
    }
    signal?.addEventListener('abort', kill, { once: true });
    const timeout = setTimeout(kill, 90_000);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        const delta = chunk.slice(0, Math.max(0, 80_000 - output.length));
        output += delta;
        if (delta) onOutput?.(delta);
      });
    }
    child.on('error', reject);
    child.on('close', (exitCode, signalName) => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) reject(signal.reason);
      else resolveResult({ exitCode, output, signalName });
    });
  });
}

export async function projectChanges(cwd, signal, path, allowSubdirectory=false) {
  const git = (...args) => collect('/usr/bin/git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], { cwd, signal });
  const root = await git('rev-parse', '--show-toplevel');
  if (root.exitCode !== 0 || (!allowSubdirectory && root.output.trim() !== cwd)) return { text: '', status: '', unavailable: '请选择 Git 仓库的根目录' };
  const paths = path ? [relative(cwd, await projectPath(cwd, path))] : allowSubdirectory ? ['.'] : [];
  const [status, head] = await Promise.all([
    git('status', '--short', '--untracked-files=all', '--', ...paths),
    git('rev-parse', '--verify', 'HEAD'),
  ]);
  const options = ['diff', '--no-ext-diff', '--no-textconv'];
  const args = head.exitCode === 0 ? [['HEAD', '--']] : [['--cached', '--'], ['--']];
  const diffs = await Promise.all(args.map(tail => git(...options, ...tail, ...paths)));
  return {
    status: status.output,
    text: diffs.filter(diff => diff.exitCode === 0).map(diff => diff.output).join(''),
    unavailable: status.exitCode === 0 ? '' : '无法读取 Git 状态',
  };
}

export async function execute(name, input, context) {
  const { cwd, mode, signal, approve, onOutput, onPlan } = context;
  signal.throwIfAborted();
  const unified = name === 'exec_command';
  if (unified || name === 'write_stdin') {
    if (!context.execSessions || !context.interactive || mode === 'readOnly') throw Error('当前会话不可执行交互命令');
    if (name === 'write_stdin') return context.execSessions.interact(input, context);
    input = {...input, path:input.workdir, executable:'/bin/zsh', args:['-c',requiredString(input,'cmd',10000)]};
    name = 'run_command';
  }
  if (name === 'ask_user') return await approve({ type: 'question', question: requiredString(input, 'question', 2_000) });
  if (name === 'update_plan') {
    if (!Array.isArray(input.steps) || input.steps.length > 25 || input.steps.some(step => !step || typeof step.text !== 'string' || step.text.length > 500 || !['pending', 'inProgress', 'completed'].includes(step.status))) {
      throw new Error('计划格式无效');
    }
    onPlan(input.steps);
    return 'Plan updated.';
  }

  if (name === 'git_changes') {
    const git = await projectChanges(cwd, signal);
    return (git.unavailable || [git.status, git.text].join('\n')).slice(0, 28_000) || 'Working tree clean.';
  }
  const requested = resolve(cwd, requiredString({ path: input.path ?? '.' }, 'path', 4096));
  const path = relative(cwd, requested);
  if (context.writeDirectory && ['edit_file', 'write_file'].includes(name)) {
    if (mode === 'readOnly') throw new Error('当前会话为只读模式');
    if (!path.startsWith(context.writeDirectory + sep) || path.split(sep).some(part => sensitive(part.toLowerCase()))) {
      throw new Error('这个子 Agent 只能写入 ' + context.writeDirectory + '/');
    }
  }
  if (name === 'write_file' && mode !== 'readOnly' && (context.writeDirectory || context.createProjectParents) && inside(cwd, requested)) {
    // Verify every parent before creating it, including directories shared by siblings.
    let parent = cwd;
    for (const part of path.split(sep).slice(0, -1)) {
      signal.throwIfAborted();
      parent = await projectPath(cwd, join(parent, part), true);
      try { await mkdir(parent); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
  }
  const external = !inside(cwd, requested);
  const full = context.interactive && mode === 'full';
  let target;
  if (external && context.interactive && mode !== 'readOnly') {
    if (name !== 'run_command' && !full && !await approve({ type: 'file', name, path: requested })) {
      throw new Error('用户拒绝访问项目外路径');
    }
    target = requested;
  } else if (name==='read_file' && context.reviewRoots?.includes(cwd) && path==='.env.example' && await realpath(requested)===requested && (await lstat(requested)).nlink===1) {
    target=requested;
  } else if (full) {
    target = requested;
  } else {
    target = await projectPath(cwd, input.path, name === 'write_file');
  }
  if (name === 'read_file') {
    const lines = (await readText(target)).split('\n');
    const start = Number.isSafeInteger(input.start) ? Math.max(1, input.start) : 1;
    const end = Number.isSafeInteger(input.end) ? Math.max(start, input.end) : start + 199;
    return lines.slice(start - 1, Math.min(end, start + 499)).map((line, index) => (start + index) + ' | ' + line).join('\n').slice(0, 25_000);
  }
  if (name === 'list_files') {
    const entries = await readdir(target, { withFileTypes: true });
    return entries.filter(entry => !ignored.has(entry.name) && !sensitive(entry.name)).slice(0, 500)
      .map(entry => entry.name + (entry.isDirectory() ? '/' : '')).join('\n') || '目录为空。';
  }
  if (name === 'search_files') {
    const query = requiredString(input, 'query', 1_000);
    if (!query) throw new Error('搜索内容为空');
    const results = [];
    const pending = [target];
    let visited = 0;
    while (pending.length && results.length < 80 && visited++ < 1_500) {
      signal.throwIfAborted();
      const file = pending.pop();
      const info = await lstat(file).catch(() => null);
      if (info?.isDirectory()) {
        const entries = await readdir(file, { withFileTypes: true });
        for (const entry of entries) {
          if (!ignored.has(entry.name) && !sensitive(entry.name) && (entry.isFile() || entry.isDirectory())) pending.push(join(file, entry.name));
        }
      } else if (info?.isFile() && info.size <= maxFile) {
        const contents = await readText(file).catch(() => '');
        for (const [index, line] of contents.split('\n').entries()) {
          if (line.includes(query)) results.push(relative(cwd, file) + ':' + (index + 1) + ': ' + line.slice(0, 240));
          if (results.length === 80) break;
        }
      }
    }
    return results.join('\n') || 'No matching files within the search limit.';
  }
  const reviewTest = name === 'run_command' && mode === 'readOnly' && context.reviewRoots?.length && !context.interactive;
  if (mode === 'readOnly' && !reviewTest) throw new Error('当前会话为只读模式');
  if (name === 'run_command') {
    const executable = requiredString(input, 'executable', 1_000);
    const { args } = input;
    if (!executable || executable.startsWith('-') || executable.includes('\0') || !Array.isArray(args) || args.length > 100 || args.some(arg => typeof arg !== 'string' || arg.length > 10_000 || arg.includes('\0'))) {
      throw new Error('命令或参数无效');
    }
    const ssh = context.execSessions && ['ssh','scp','sftp'].includes(executable.split('/').pop());
    const system = context.interactive && (full || external || ssh || input.scope === 'system');
    if (system && context.loginMessages?.length) {
      let command;
      if (unified && /^\s*(?:\/usr\/bin\/)?ssh\s+[a-zA-Z0-9_@:./%\s-]+$/.test(input.cmd) && !/[\r\n]/.test(input.cmd)) {
        const [file,...argv]=input.cmd.trim().split(/\s+/);
        command=directSshLogin(file,argv);
      } else command=directSshLogin(executable,args);
      if (command) {
        let supplied=false;
        try { supplied=Boolean(suppliedPassword(context.loginMessages,command)); } catch { /* Normal OpenSSH auth applies. */ }
        if (supplied) return sshLoginTool(context.loginMessages).run(command,{...context,cwd:target},command.remote);
      }
    }
    // Satisfy plain project reads with the same path and file checks as the file tools.
    if (!system && args.length === 0 && ['pwd', '/bin/pwd'].includes(executable)) return target + '\n';
    if (!system && args.length === 1 && ['cat', '/bin/cat'].includes(executable) && args[0] && !args[0].startsWith('-')) {
      const file = await projectPath(cwd, resolve(target, args[0]));
      return (await readText(file)).slice(0, 80_000);
    }
    // Only fixed system binaries with a known read-only argument list qualify.
    const simple = mode === 'auto' && !system && (
      ['ls', '/bin/ls'].includes(executable) && args.every(arg => /^-[alh]+$/.test(arg))
    );
    if (!reviewTest && !full && !simple && !await approve({ type: 'command', executable, args, cwd: target, system })) {
      throw new Error('用户拒绝运行命令');
    }
    const path = toolPath(process.env.PATH);
    if (context.execSessions && context.interactive) {
      const start = (file, argv, options) => context.execSessions.start(file, argv, {
        ...options, tty:ssh === true || input.tty === true, yieldMs:input.yield_time_ms, system, onStatus:context.onProcessStatus,
      });
      const result=system ? await start(pythonCommand(executable,path),args,{cwd:target,signal,env:{...process.env,PATH:path}}) :
        await shell(cwd,target,executable,args,signal,onOutput,undefined,false,start);
      if (!unified) {
        const receipt=JSON.parse(result);
        if (receipt.status==='exited') return receipt.output || 'Command completed.';
      }
      return result;
    }
    const result = system
      ? await collect(pythonCommand(executable,path), args, { cwd: target, signal, onOutput, env: { ...process.env, PATH:path, PYTHONDONTWRITEBYTECODE:'1' } })
      : await shell(cwd, target, simple ? '/bin/' + executable.split('/').pop() : executable, args, signal, onOutput, context.reviewRoots,context.reviewLocalHttp);
    if (result.exitCode !== 0) throw new Error((result.output || '命令已中止') + '\n退出状态 ' + (result.exitCode ?? result.signalName));
    return result.output || 'Command completed.';
  }
  const previous = await readText(target).catch(error => {
    if (name === 'write_file' && error.code === 'ENOENT') return null;
    throw error;
  });
  let next;
  if (name === 'write_file') next = requiredString(input, 'content');
  else if (name === 'edit_file') {
    const before = requiredString(input, 'old_text');
    let after = requiredString(input, 'new_text');
    if (!before || !previous.includes(before) || previous.indexOf(before) !== previous.lastIndexOf(before)) throw new Error('old_text 必须匹配且只出现一次');
    if (input.include_files!==undefined) {
      const paths=input.include_files;
      if (!Array.isArray(paths) || !paths.length || paths.length>16 || new Set(paths).size!==paths.length) throw Error('请选择 1 至 16 个不同的子 Agent 产物');
      const contents=new Map();
      let size=Buffer.byteLength(after);
      for (const [index,path] of paths.entries()) {
        if (!context.deliveredFiles?.has(path)) throw Error('文件尚未由本轮子 Agent 交付 · '+path);
        const marker='{{file:'+(index+1)+'}}';
        const at=after.indexOf(marker);
        if (at<0 || at!==after.lastIndexOf(marker)) throw Error('模板中需要一个文件占位符 · '+path);
        const content=await readText(await projectPath(cwd,path));
        size+=Buffer.byteLength(content)-Buffer.byteLength(marker);
        if (size>maxFile) throw Error('文件超过 1 MB');
        contents.set(marker,content);
      }
      after=after.replace(/\{\{file:\d+\}\}/g, marker=>{
        if (!contents.has(marker)) throw Error('模板引用了未列出的产物 · '+marker);
        return contents.get(marker);
      });
    }
    next = previous.replace(before, () => after);
  } else throw new Error('未知工具');
  if (Buffer.byteLength(next) > maxFile) throw new Error('文件超过 1 MB');
  signal.throwIfAborted();
  await replaceFile(target, next, previous);
  context.onCommittedWrite?.(target,previous,next);
  const receipt = (previous === null ? 'Created ' : 'Updated ') + relative(cwd, target);
  if (!target.toLowerCase().endsWith('.json')) return receipt;
  try { JSON.parse(next); }
  catch { return receipt + ' (saved content is not valid JSON)'; }
  return receipt + ' (valid JSON)';
}

export function canonicalProject(path) {
  return realpathSync(path);
}

export async function projectInstructions(cwd) {
  try { return (await readText(await projectPath(cwd, 'AGENTS.md'))).slice(0, 24_000); }
  catch { return ''; }
}

export async function folderEntries(cwd, name = '.') {
  const folder = await projectPath(cwd, name);
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.filter(entry => (entry.isDirectory() || entry.isFile()) && !sensitive(entry.name))
    .map(entry => ({ name: entry.name, directory: entry.isDirectory(), path: relative(cwd, join(folder, entry.name)) }))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
}

export async function searchPaths(cwd, query) {
  const needle = requiredString({ query }, 'query', 1000).trim().toLowerCase();
  if (!needle) return [];
  const pending = ['.'], matches = [];
  for (let i = 0; i < pending.length && i < 2500 && matches.length < 50; i++) {
    const entries = await folderEntries(cwd, pending[i]).catch(() => []);
    for (const entry of entries) {
      if (ignored.has(entry.name)) continue;
      if (entry.path.toLowerCase().includes(needle)) matches.push(entry);
      if (entry.directory) pending.push(entry.path);
      if (matches.length === 50) break;
    }
  }
  return matches;
}

export async function sourceFile(cwd, name) {
  const path = await projectPath(cwd, name);
  const text = await readText(path);
  return { path, relative: relative(cwd, path), text };
}

// Hash the bytes, including binary data. A growing or concurrently replaced file has no reliable baseline.
export async function fingerprintFile(root, path) {
  const target = await projectPath(root, path);
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({bigint:true});
    if (!before.isFile() || before.size > 20_000_000n) throw Error('只采集 20 MB 以内的普通文件');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(65536);
    let bytes = 0;
    while (bytes < Number(before.size)) {
      const {bytesRead} = await file.read(buffer, 0, Math.min(buffer.length, Number(before.size) - bytes), bytes);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    const after = await lstat(target, {bigint:true});
    if (after.ino !== before.ino || after.dev !== before.dev || after.ctimeNs !== before.ctimeNs || bytes !== Number(before.size)) {
      throw Error('采集期间文件发生变化');
    }
    return {sha256:hash.digest('hex'), bytes};
  } finally {
    await file.close();
  }
}

export async function resolvePreviewFile(cwd, name) {
  const target = await projectPath(cwd, name);
  const info = await lstat(target);
  if (!info.isFile() || !/\.html?$/i.test(target)) throw new Error('请选择项目内的 HTML 文件');
  if (info.size > 20_000_000) throw new Error('HTML 文件不能超过 20 MB');
  return target;
}

export async function readPreviewAsset(cwd, name) {
  const target = await projectPath(cwd, name);
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 20_000_000) throw new Error('预览资源不存在或超过 20 MB');
    const buffer = Buffer.alloc(info.size);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!result.bytesRead) break;
      bytesRead += result.bytesRead;
    }
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}
