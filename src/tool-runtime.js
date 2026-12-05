import {accessSync, constants, realpathSync} from 'node:fs';
import {isAbsolute, join, normalize} from 'node:path';
import {fileURLToPath} from 'node:url';

const modulePath=fileURLToPath(import.meta.url);
const packaged=modulePath.includes('/app.asar/');
export const pythonRoot=packaged ? join(modulePath.slice(0,modulePath.indexOf('/app.asar/')),'python') : undefined;
const defaults=['/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'];

export function toolPath(inherited='') {
  if (process.platform!=='darwin') return inherited || process.env.PATH;
  const entries=inherited.split(':').filter(isAbsolute);
  // Respect an explicitly configured virtualenv ahead of the system search path.
  const system=entries.findIndex(path=>normalize(path)==='/usr/bin');
  entries.splice(system<0 ? entries.length : system,0,...(pythonRoot?[join(pythonRoot,'bin')]:[]),...defaults.slice(0,2));
  return [...new Set([...entries,...defaults])].join(':');
}

export function pythonCommand(command,path) {
  if (process.platform!=='darwin' || !['python','python3','/usr/bin/python','/usr/bin/python3'].includes(command)) return command;
  const name=command==='python' ? 'python' : 'python3';
  for (const dir of path.split(':')) {
    const candidate=join(dir,name);
    try {
      if (['/usr/bin/python3','/usr/bin/python'].includes(realpathSync(candidate))) continue;
      accessSync(candidate,constants.X_OK);
      return candidate;
    } catch { /* Continue to the next installed runtime. */ }
  }
  throw Error('找不到可用的 Python 运行时，请选择已安装的解释器或使用包含 Python 的 Super Agent 应用包');
}
