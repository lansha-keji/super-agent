import {createHash} from 'node:crypto';
import {isAbsolute, relative, sep} from 'node:path';

// Renew a bounded work window only for fresh file versions or remote execution output.
export class DevelopmentBudget {
  constructor(root) { this.root = root; }
  versions = new Set();
  changed = new Map();
  extraRounds = 0;
  remoteSessions = new Map();
  observed = new Map();

  recordTool(round,item) {
    if (item.status!=='completed' || item.reusedCommand) return;
    let result;
    try { result=JSON.parse(item.text); } catch { return; }
    if (item.name==='ssh_login' && result.session_id && result.status==='running') {
      this.remoteSessions.set(result.session_id,item.args?.host);
      return;
    }
    if (item.name!=='write_stdin' || !this.remoteSessions.has(item.args?.session_id) ||
        !['running','completed','exited'].includes(result.status) || result.exit_code && result.exit_code!==0 || typeof result.output!=='string') return;
    // Do not count terminal echo, an empty poll or a repeated prompt as progress.
    const clean=value=>value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\r/g,'');
    const input=clean(item.args?.chars || '').split('\n').map(line=>line.trim()).filter(Boolean);
    const output=clean(result.output).split('\n').map(line=>line.trim()).filter(line=>
      line && !input.some(command=>line===command || line.endsWith(command)) &&
      !/^(?:>\s*|.*(?:@[^ ]+[: ].*)?[#$]\s*)$/.test(line)).join('\n');
    if (!output) return;
    const source='SSH '+this.remoteSessions.get(item.args.session_id);
    const signature=source+'\0'+createHash('sha256').update(output).digest('hex');
    if (this.versions.has(signature)) return;
    this.versions.add(signature);
    this.observed.set(source,round);
  }

  record(round, target, previous, content) {
    const path = relative(this.root,target);
    if (isAbsolute(path) || path === '..' || path.startsWith('..'+sep) || previous === content) return;
    const signature = value => path + '\0' + createHash('sha256').update(value).digest('hex');
    if (previous !== null) this.versions.add(signature(previous));
    const key = signature(content);
    if (this.versions.has(key)) return;
    this.versions.add(key);
    this.changed.set(path,round);
  }

  extend(round) {
    if (this.extraRounds >= 48) return;
    const paths = [...this.changed].filter(([,at])=>round-at<8).map(([path])=>path);
    const activity = [...this.observed].filter(([,at])=>round-at<8).map(([source])=>source);
    if (!paths.length && !activity.length) return;
    this.extraRounds += 12;
    this.changed.clear();
    this.observed.clear();
    return {round,extraRounds:this.extraRounds,paths:paths.slice(-12),activity};
  }
}
