import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

const runFile = promisify(execFile);
const helper = fileURLToPath(new URL('../native/chat-window-reader', import.meta.url)).replace('/app.asar/', '/app.asar.unpacked/');

async function nativeAction(args, signal) {
  try {
    const {stdout} = await runFile(helper, ['desktop', ...args], {signal, timeout:20000, maxBuffer:512*1024});
    return JSON.parse(stdout);
  } catch (error) {
    signal.throwIfAborted();
    throw Error(error.stderr?.trim() || 'Mac 桌面操作未确认完成，请重新检查应用状态。');
  }
}

export function desktopTool(run = nativeAction) {
  let observed = new Set();
  return {
    name:'mac_app', label:'操作 Mac 应用',
    description:'On this Mac, open or activate an installed application by name or bundle ID. Inspect its focused window for accessible controls, then press one by the control token returned from inspect. Use only for a requested action. Inspect again to verify changes.',
    parameters:{type:'object',additionalProperties:false,required:['action','application'],properties:{
      action:{type:'string',enum:['open','inspect','press']},
      application:{type:'string',description:'Installed app name or bundle ID, e.g. com.apple.calculator.'},
      control:{type:'string',description:'Token from the latest inspect in this turn. Required for press.'},
    }},
    async run({action,application,control},{signal}) {
      signal.throwIfAborted();
      if (!['open','inspect','press'].includes(action) || typeof application!=='string' || !application.trim() ||
          application.length>160 || /[/:\x00-\x1f]/.test(application) || application.trim().startsWith('-')) throw Error('请提供有效的应用名称或 bundle ID');
      const args=[action,application.trim()];
      if (action==='press') {
        if (!observed.has(control)) throw Error('请先检查该窗口并选择当前返回的控件');
        args.push(control);
      }
      observed.clear();
      const result=await run(args,signal);
      if (action==='inspect') observed=new Set(result.controls.map(c=>c.control));
      return JSON.stringify(result);
    },
  };
}
