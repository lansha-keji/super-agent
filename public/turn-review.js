import {highlightedLines} from './vendor/file-viewer.js';
import {reviewRows} from './review-lines.js';

function counts(node,entries) {
  const fragment=document.createDocumentFragment();
  if (entries.some(f=>f.partial || f.added==null || f.removed==null)) {
    fragment.append(node('small','review-unknown','行数未知'));
  } else {
    fragment.append(node('span','change-plus','+'+entries.reduce((n,f)=>n+f.added,0)),
      node('span','change-minus','-'+entries.reduce((n,f)=>n+f.removed,0)));
  }
  return fragment;
}

function codeDiff(node,file) {
  const rows=reviewRows(file.patch);
  if (!rows.length) return node('p','empty-note',file.added===0 && file.removed===0 && !file.partial ? '空文件' : '本轮记录没有完整的代码差异');
  const split=rows.some(r=>r.before?.style==='removed') && rows.some(r=>r.after?.style==='added');
  const table=node('div','round-code'+(split?' split':''));
  function highlight(side) {
    const lines=rows.map(row=>row[side]).filter(Boolean);
    const highlighted=highlightedLines(lines.map(line=>line.text),file.path);
    lines.forEach((line,i)=>{line.content=highlighted[i];});
  }
  highlight('before');highlight('after');
  function cell(line) {
    const el=node('div','round-line '+(line ? line.style ?? '' : 'absent'));
    if (line) {
      const code=node('code');
      code.append(line.content);
      el.append(node('span','line-no',line.number),code);
    }
    return el;
  }
  for (const row of rows) {
    if (row.note || row.gap) table.append(node('div','round-gap',row.note || row.gap+' 行未更改'));
    else if (split) table.append(cell(row.before),cell(row.after));
    else table.append(cell(row.after ?? row.before));
  }
  return table;
}

export function turnReview({$,node,button,current,open,workspace}) {
  const rail=$('#turn-changes'), chip=$('#turn-change-chip'), menu=$('#turn-change-menu');
  const latest=t=>t?.turns.findLast(turn=>!turn.internalReport && !turn.assignmentReport && !turn.heartbeat);
  let displayed,displayedEntries,visible;
  function closeMenu() { menu.hidden=true; chip.setAttribute('aria-expanded','false'); }
  function showMenu() {
    if(rail.hidden) return;
    menu.hidden=false;chip.setAttribute('aria-expanded','true');
  }
  rail.addEventListener('pointerenter',showMenu);
  rail.addEventListener('pointerleave',()=>{if (!menu.contains(document.activeElement)) closeMenu();});
  rail.addEventListener('focusout',e=>{if (!rail.contains(e.relatedTarget)) closeMenu();});
  chip.addEventListener('focus',showMenu);
  chip.addEventListener('keydown',e=>{
    if (e.key==='ArrowUp' || e.key==='ArrowDown') {
      e.preventDefault();showMenu();menu.querySelector('button')?.focus();
    }
  });
  rail.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();chip.focus();closeMenu();}});
  chip.addEventListener('click',()=>{closeMenu();if(displayed) open(displayed.id);});
  function drawBadge() {
    const turn=latest(current()),entries=turn?.fileChanges;
    if (turn===displayed && entries===displayedEntries) return;
    const sameTurn=turn && displayed?.id===turn.id;
    const focusedPath=menu.contains(document.activeElement) ? document.activeElement.title : null;
    const keepOpen=sameTurn && !menu.hidden;
    displayed=turn;displayedEntries=entries;
    if (!keepOpen || !entries?.length) closeMenu();
    rail.hidden=!entries?.length;
    chip.replaceChildren();menu.replaceChildren();
    if (rail.hidden) return;
    chip.append(node('span','',entries.length+' 个文件已更改'),counts(node,entries));
    const names=entries.map(f=>f.path.split('/').pop());
    entries.forEach((file,i)=>{
      const row=button('',()=>{closeMenu();open(turn.id,file.path);},'turn-change-entry');
      row.title=file.path;
      row.append(node('span','turn-file-name',names.indexOf(names[i])===names.lastIndexOf(names[i]) ? names[i] : file.path),counts(node,[file]));
      menu.append(row);
    });
    if (keepOpen) {
      showMenu();
      if (focusedPath) (Array.from(menu.children).find(row=>row.title===focusedPath) ?? chip).focus({preventScroll:true});
    }
  }

  function drawPanel(turnId,path) {
    const thread=current(),turns=thread?.turns ?? [];
    const turn=turns.find(t=>t.id===turnId);
    if (!turn) return;
    const updating=visible===turnId;
    visible=turnId;
    $('#diff-panel').classList.add('round-mode');
    const host=$('#git-diff');
    const collapsed=new Set([...(updating ? host.querySelectorAll('.round-file:not([open])') : [])].map(el=>el.dataset.path));
    const scroll=updating ? host.scrollTop : 0;
    const toolbar=node('div','round-toolbar');
    const select=node('select','round-select');
    select.setAttribute('aria-label','选择变更范围');
    for (let i=turns.length-1;i>=0;i--) {
      const t=turns[i];
      if (!t.fileChanges?.length && t!==turn) continue;
      const option=node('option','',t===latest(thread) ? t.status==='running'?'本轮':'上一轮' : '第 '+(i+1)+' 轮');
      option.value=t.id;select.append(option);
    }
    const all=node('option','','工作区变更');all.value='workspace';select.append(all);select.value=turnId;
    select.addEventListener('change',()=>select.value==='workspace' ? workspace(thread.id) : open(select.value));
    const pill=node('div','round-scope');pill.append(select,counts(node,turn.fileChanges ?? []));
    toolbar.append(pill);
    const fragment=document.createDocumentFragment();fragment.append(toolbar);
    const files=[...(turn.fileChanges ?? [])].sort((a,b)=>a.path.localeCompare(b.path));
    let target;
    for (const file of files) {
      const el=node('details','round-file');el.dataset.path=file.path;
      el.open=file.path===path || !collapsed.has(file.path);
      const header=node('summary','round-file-head');
      const name=node('span','review-filename');
      const slash=file.path.lastIndexOf('/');
      name.append(node('span','review-dir',file.path.slice(0,slash+1)),file.path.slice(slash+1));
      const ext=file.path.split('/').pop().split('.').pop();
      header.append(node('span','review-extension',ext.length<=4?ext.toUpperCase():'≡'),name,counts(node,[file]));
      el.append(header,codeDiff(node,file));
      if (file.path===path) target=el;
      fragment.append(el);
    }
    if (!files.length) fragment.append(node('p','empty-note','本轮没有文件变更'));
    host.replaceChildren(fragment);
    host.scrollTop=scroll;
    if (target) target.scrollIntoView({block:'start'});
  }
  return {drawBadge,drawPanel,reset(){visible=undefined;$('#diff-panel').classList.remove('round-mode');},
    update(turn){drawBadge();if (visible===turn.id) drawPanel(turn.id);},latest};
}
