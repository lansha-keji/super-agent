import { createTwoFilesPatch } from 'diff';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const maxFiles = 200;
const maxFile = 1_000_000;
const maxBytes = 3_000_000;
export const maxRequest = 20_000_000;
const excluded = /^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.pypirc|node_modules|vendor|dist|output|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)(?:\.pub)?)$|\.(?:pem|key|p12|pfx)$/i;

function validPath(path) {
  return typeof path === 'string' && path.length <= 500 &&
    !/[\\:\u0000-\u001f\u007f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..' && !excluded.test(part));
}

export function validateFiles(files) {
  if (!Array.isArray(files) || files.length > maxFiles) throw new Error('快照最多包含 200 个文件');
  const seen = new Set();
  let bytes = 0;
  for (const file of files) {
    if (!file || !validPath(file.path) || typeof file.text !== 'string' || file.text.includes('\0')) throw new Error('快照仅接受项目内的普通文本文件');
    const key = file.path.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new Error('快照包含重复路径');
    seen.add(key);
    const size = Buffer.byteLength(file.text);
    bytes += size;
    if (size > maxFile || bytes > maxBytes) throw new Error('快照单文件上限 1 MB，总上限 3 MB');
  }
  for (const path of seen) {
    const parts = path.split('/');
    parts.pop();
    while (parts.length) {
      if (seen.has(parts.join('/'))) throw new Error('快照文件和目录路径冲突');
      parts.pop();
    }
  }
  return bytes;
}

async function fileText(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxFile) throw new Error('仅支持 1 MB 以内的普通文本文件');
    const data = Buffer.alloc(maxFile + 1);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await handle.read(data, size, data.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const bytes = data.subarray(0, size);
    if (size > maxFile || bytes.includes(0)) throw new Error('仅支持 1 MB 以内的 UTF-8 文本文件');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    await handle.close();
  }
}

export async function snapshotFiles(root, paths) {
  if (!Array.isArray(paths) || paths.length > maxFiles) throw new Error('快照最多包含 200 个文件');
  const files = [];
  let bytes = 0;
  for (const path of paths) {
    if (!validPath(path)) throw new Error('请选择项目内的相对文件路径，凭据文件不可上传');
    const target = join(root, path);
    if (await realpath(target) !== target || !(await lstat(target)).isFile()) throw new Error('请选择普通文件 · ' + path);
    const text = await fileText(target);
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw new Error('快照总大小超过 3 MB');
    files.push({ path, text });
  }
  validateFiles(files);
  return files;
}

export async function materialize(root, files) {
  await mkdir(root, { mode: 0o700 });
  for (const { path, text } of files) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, text, { flag: 'wx', mode: 0o600 });
  }
}

export async function makePatch(root, before) {
  const after = new Map();
  let bytes = 0;
  async function collect(directory = '') {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = directory ? directory + '/' + entry.name : entry.name;
      if (!validPath(path)) throw new Error('任务输出包含快照不支持的路径 · ' + path);
      if (entry.isDirectory()) await collect(path);
      if (entry.isFile()) {
        if (after.size >= maxFiles) throw new Error('任务输出文件超过 200 个');
        const text = await fileText(join(root, path));
        bytes += Buffer.byteLength(text);
        if (bytes > maxBytes) throw new Error('任务输出文件超过 3 MB');
        after.set(path, text);
      }
    }
  }
  await collect();
  const old = new Map(before.map(({ path, text }) => [path, text]));
  const changes = [];
  let patch = '';
  for (const path of new Set([...old.keys(), ...after.keys()])) {
    if (old.get(path) === after.get(path)) continue;
    const status = !old.has(path) ? 'added' : !after.has(path) ? 'deleted' : 'modified';
    changes.push({ path, status });
    const add = status === 'added';
    const remove = status === 'deleted';
    const left = 'a/' + path;
    const right = 'b/' + path;
    const quote = name => /[" ]/.test(name) ? JSON.stringify(name) : name;
    const body = createTwoFilesPatch(add ? '/dev/null' : quote(left), remove ? '/dev/null' : quote(right),
      old.get(path) ?? '', after.get(path) ?? '', undefined, undefined, {
        timeout: 1_500, headerOptions: { includeIndex: false, includeUnderline: false, includeFileHeaders: true },
      });
    if (body === undefined) throw new Error('无法在时间限制内生成补丁');
    patch += 'diff --git ' + quote(left) + ' ' + quote(right) + '\n' +
      (add ? 'new file mode 100644\n' : remove ? 'deleted file mode 100644\n' : '') + body;
  }
  return { changes, patch };
}
