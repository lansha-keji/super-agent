import {icon} from './icons.js';

const live=status=>['running','waiting'].includes(status);
function relativeTime(at) {
  if (!at) return '';
  const minutes=Math.max(0,Math.floor((Date.now()-at)/60000));
  if (minutes<1) return '刚刚';
  if (minutes<60) return minutes+'m';
  if (minutes<1440) return Math.floor(minutes/60)+'h';
  return Math.floor(minutes/1440)+'d';
}
function savedSet(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); } catch { return new Set(); }
}
export function projectFlow({node,button,rpc,openChat,openFolder,openDiff,statusNames}) {
  const pins=savedSet('flow.pins'), toggles=new Map(), allChats=new Set();
  const stats=new Map();
  let selected,observer;
  const glyph=(name,cls='')=>{const el=node('i',cls);el.innerHTML=icon(name);return el;};
  const expandedPlans=new Map();
  try { for(const [id,turn] of JSON.parse(sessionStorage.getItem('flow.expandedPlans') || '[]')) expandedPlans.set(id,turn); } catch {}
  const labels={pending:'待执行',inProgress:'进行中',completed:'已完成',waiting:'等待答复',failed:'失败',interrupted:'已停止',unconfirmed:'待核实'};
  function paintPlan(details,progress) {
    const summary=details.querySelector('summary'), list=details.querySelector('ol');
    details.hidden=!progress;
    if(!progress) return;
    const {current,total,complete,steps,incremental,accepted}=progress;
    const step=steps[current-1];
    const status=['waiting','failed','interrupted','unconfirmed'].includes(step.status) ? ' · '+labels[step.status] : '';
    const number=incremental ? current : current+'/'+total;
    if (accepted && !complete) summary.textContent='验收通过 · '+steps.filter(s=>s.status==='completed').length+'/'+total+' 步有回执';
    else if (complete && !incremental) summary.textContent='已完成 '+total+'/'+total+' 步';
    else summary.textContent='第 '+number+' 步'+status+' · '+step.text;
    summary.title=incremental ? summary.textContent+'（目前已规划 '+total+' 步）' : summary.textContent;
    list.replaceChildren(...steps.map((step,index)=>{
      const line=node('li','');
      line.dataset.status=step.status;
      if(index===current-1 && !complete && !accepted) line.setAttribute('aria-current','step');
      line.append(node('span','flow-number',String(index+1)),node('span','flow-step-name',step.text),node('small','',labels[step.status] ?? '待执行'));
      return line;
    }));
  }
  function planDetails(t) {
    const el=node('details','flow-steps');
    el.append(node('summary',''),node('ol',''));
    el.open=expandedPlans.get(t.id)===t.lastTurnId && Boolean(t.lastTurnId);
    el.addEventListener('toggle',()=>{
      if(!el.isConnected) return;
      if(el.open) expandedPlans.set(t.id,t.lastTurnId);
      else expandedPlans.delete(t.id);
      sessionStorage.setItem('flow.expandedPlans',JSON.stringify([...expandedPlans]));
    });
    paintPlan(el,t.progress);
    return el;
  }
  function gitRow(row) {
    const data=stats.get(row.dataset.project)?.value;
    if (!data || !row.isConnected) return;
    const branch=row.querySelector('.flow-branch');
    branch.replaceChildren();
    if(data.branch) branch.append(glyph('fork'),document.createTextNode(data.branch));
    const count=row.querySelector('.flow-stats');
    count.replaceChildren();
    if (data.error) {count.textContent=data.error;return;}
    const lower=data.partial?'≥':'';
    count.append(node('b','insert',lower+'+'+data.added),node('b','delete',lower+'−'+data.removed),node('small','',String(data.changed)));
    count.title=(data.repository?'Git 工作区差异':'Agent 累计文件写入')+' · '+data.changed+' 个文件'+(data.partial?' · 部分行数未知':'');

  }
  async function load(row) {
    const id=row.dataset.project;
    let entry=stats.get(id);
    if (!entry || !entry.pending && Date.now()-entry.at>8000) {
      entry={at:Date.now(),value:entry?.value}; stats.set(id,entry);
      entry.pending=rpc('project/git-summary',{id}).then(value=>entry.value=value).catch(()=>entry.value={error:'暂不可用'}).finally(()=>{entry.pending=null;});
    }
    await entry.pending; gitRow(row);
  }
  const visible=new Set();
  setInterval(()=>{
    if (!document.hidden) for (const row of visible) if(row.isConnected && row.offsetWidth) void load(row);
  },8500);
  function draw(host,projects,threads,defaultModel,render) {
    observer?.disconnect();visible.clear();
    observer=new IntersectionObserver(entries=>entries.forEach(entry=>{
      if(entry.isIntersecting){visible.add(entry.target);void load(entry.target);}
      else visible.delete(entry.target);
    }),{root:host});
    const chats=threads.filter(t=>!t.archived && !t.parentId);
    const groups=projects.map(p=>({p,chats:chats.filter(t=>t.projectId===p.id).sort((a,b)=>Number(live(b.lastStatus))-Number(live(a.lastStatus)) || b.updatedAt-a.updatedAt)}));
    groups.sort((a,b)=>Number(pins.has(b.p.id))-Number(pins.has(a.p.id)) || Number(b.chats.some(t=>live(t.lastStatus)))-Number(a.chats.some(t=>live(t.lastStatus))) || (b.chats[0]?.updatedAt||0)-(a.chats[0]?.updatedAt||0));
    const heading=node('div','flow-heading');
    heading.append(node('strong','','当前项目'),node('span','flow-count',groups.length),node('small','',chats.length+' 个会话'));
    host.append(heading);
    for(const [index,{p,chats:list}] of groups.entries()) {
      const card=node('section','flow-project');
      card.dataset.project=p.id;
      const expanded=toggles.get(p.id) ?? (index<2 || list.some(t=>live(t.lastStatus)));
      const head=node('div','flow-project-head');
      const toggle=button('',()=>{toggles.set(p.id,!expanded);render();},'flow-project-toggle');
      toggle.setAttribute('aria-expanded',String(expanded));
      toggle.title=p.name;
      toggle.append(glyph(expanded?'chevron-down':'chevron-right','twisty'),glyph('folder','folder-icon'),node('strong','',p.name),node('span','flow-branch'));
      const pin=button('',()=>{
        if(pins.has(p.id)) pins.delete(p.id);else pins.add(p.id);
        localStorage.setItem('flow.pins',JSON.stringify([...pins]));render();
      },'flow-pin');
      pin.append(glyph('pin'));pin.title=pins.has(p.id)?'取消置顶 '+p.name:'置顶 '+p.name;pin.setAttribute('aria-label',pin.title);pin.setAttribute('aria-pressed',String(pins.has(p.id)));
      const folder=button('',()=>openFolder('.',p.id),'flow-pin');
      folder.title='打开项目文件夹';folder.setAttribute('aria-label',folder.title);folder.append(glyph('folder'));
      head.append(toggle,folder,pin);card.append(head);
      const fileRow=node('div','flow-files');
      const diff=button('Files & Diff',()=>openDiff(p),'flow-diff');diff.prepend(glyph('diff'));diff.setAttribute('aria-label','查看 '+p.name+' 的文件变更');
      diff.append(node('span','flow-stats','…'));fileRow.append(diff);card.append(fileRow);
      if(expanded) {
        if(!list.length) card.append(node('div','flow-empty','暂无会话'));
        const shown=allChats.has(p.id)?list:list.slice(0,Math.max(3,list.filter(t=>live(t.lastStatus)).length));
        const lane=node('div','flow-lane');
        for(const t of shown){
          const row=button('',async()=>{await openChat(t);selected=t.id;render();},'flow-chat');
          row.classList.toggle('chosen',selected===t.id);
          const current=t.lastStatus ?? 'idle';
          row.dataset.status=current;
          const name=t.stepTitle || '等待开始';
          row.dataset.thread=t.id;
          row.title=name;
          row.append(glyph(current==='waiting'?'hand':live(current)?'terminal':'chat','flow-avatar'));
          const info=node('span','flow-chat-info');
          const line=node('span','flow-chat-line');line.append(node('strong','',name),node('time','',relativeTime(t.updatedAt)));
          const meta=node('span','flow-meta');meta.append(node('span','flow-state',statusNames[current] || '待开始'),node('span','flow-model',t.lastModel || t.modelSelection?.model || defaultModel));
          info.append(line,meta);row.append(info);
          const entry=node('div','flow-run');
          entry.append(row,planDetails(t));lane.append(entry);
        }
        card.append(lane);
        if(list.length>3 && (shown.length<list.length || allChats.has(p.id))) card.append(button(allChats.has(p.id)?'收起会话':'其余 '+(list.length-shown.length)+' 个会话',()=>{if(allChats.has(p.id))allChats.delete(p.id);else allChats.add(p.id);render();},'flow-more'));
      }
      host.append(card);gitRow(card);observer.observe(card);
    }
    if(!groups.length)host.append(node('p','empty-note','尚未打开项目'));
  }
  draw.updateActivity=({projectId,threadId,title,progress,filesChanged})=>{
    if(filesChanged && stats.has(projectId)) stats.get(projectId).at=0;
    const row=document.querySelector('.flow-project[data-project="'+CSS.escape(projectId)+'"]');
    if(row) {
      const chat=row.querySelector('[data-thread="'+CSS.escape(threadId)+'"]');
      if(chat){
        chat.title=title;chat.querySelector('.flow-chat-line strong').textContent=title;
        paintPlan(chat.nextElementSibling,progress);
      }
      if(filesChanged && visible.has(row)) void load(row);
    }
  };
  return draw;
}
