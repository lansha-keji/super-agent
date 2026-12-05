import {createHash} from 'node:crypto';
import {relative,resolve,isAbsolute,sep} from 'node:path';
import {lineChange} from './project-activity.js';
import {sensitive} from './tools.js';

function displayPath(thread,turn,target) {
  if (!thread.cwd || typeof target!=='string') return;
  const full=resolve(thread.cwd,target);
  for (const root of [thread,...(turn.workspaces ?? []),...(turn.upstreamWorkspaces ?? [])]) {
    if (!root.cwd) continue;
    const path=relative(root.cwd,full);
    if (path && !isAbsolute(path) && path!=='..' && !path.startsWith('..'+sep) && !path.split(sep).some(sensitive)) {
      return root===thread ? path : full;
    }
  }
}

// Keep initial contents only in memory. The persisted review uses the resulting patch.
export function turnEditRecorder(thread,turn,onChange) {
  const baselines=new Map();
  turn.fileChanges=[];
  let bytes=0;
  return (target,before,after)=>{
    const path=displayPath(thread,turn,target);
    const change=lineChange(before,after,Boolean(path));
    if (!path || change.unchanged) return change;
    let baseline=baselines.get(path);
    const first=!baseline;
    if (first) {
      const size=Buffer.byteLength(before ?? '');
      baseline={created:before===null, exact:bytes+size<=16*1024*1024};
      if (baseline.exact) { baseline.text=before;bytes+=size; }
      baselines.set(path,baseline);
    }
    // If another writer intervened, its edits cannot be attributed to this turn.
    if (!first && baseline.lastHash!==digest(before)) baseline.exact=false;
    baseline.lastHash=digest(after);
    const net=first ? change : baseline.exact ? lineChange(baseline.text,after,true) : {partial:true};
    const file=net.unchanged ? null : {path,kind:baseline.created?'added':'modified',...net};
    const index=turn.fileChanges.findIndex(f=>f.path===path);
    if (index<0 && file) turn.fileChanges.push(file);
    if (index>=0) turn.fileChanges.splice(index,1,...(file?[file]:[]));
    onChange({path,file});
    return change;
  };
}

const digest=value=>value===null ? null : createHash('sha256').update(value).digest('hex');

// Older sessions only have tool receipts. Never reconstruct past edits from today's disk.
export function savedTurnEdits(thread,turn) {
  if (Array.isArray(turn.fileChanges)) return turn.fileChanges;
  const files=new Map();
  function collect(entry) {
    if (entry.status!=='completed' || !['edit_file','write_file'].includes(entry.name)) return;
    const path=displayPath(thread,turn,entry.args?.path ?? entry.path);
    if (!path || entry.fileChange?.unchanged) return;
    const created=entry.text?.startsWith('Created ');
    let change=entry.fileChange;
    if (created && !change?.patch && typeof entry.args?.content==='string') change=lineChange(null,entry.args.content,true);
    if (files.has(path)) {
      // Intermediate write counts can cancel out. Old receipts have no common baseline.
      files.set(path,{path,kind:files.get(path).kind,partial:true});
    } else files.set(path,{path,kind:created?'added':'modified',...(change ?? {partial:true})});
  }
  for (const item of turn.items) {
    collect(item);
    for (const agent of item.agents ?? []) for (const entry of agent.entries ?? []) collect(entry);
  }
  return [...files.values()];
}
