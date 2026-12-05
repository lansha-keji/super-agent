import {icon} from './icons.js';

const labels = {added:'新增', modified:'修改', deleted:'删除', renamed:'重命名', conflict:'冲突'};

export function renderPatch(node, text) {
  const fragment = document.createDocumentFragment();
  for (const line of text.split('\n')) {
    const style = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'hunk' : '';
    fragment.append(node('div',style,line || ' '));
  }
  return fragment;
}

export function changedFiles({node,button,rpc,errorText}) {
  let active, timer;
  function reset() {
    clearTimeout(timer);
    timer=null;
    active=undefined;
  }
  async function showDetail(view,file,body) {
    const request=++view.detailRequest;
    try {
      const {text}=await rpc('file/changes',{id:view.id,path:file.path});
      if (view===active && request===view.detailRequest) body.replaceChildren(renderPatch(node,text));
    } catch(error) {
      if (view===active && request===view.detailRequest) body.textContent=errorText(error);
    }
  }
  async function refresh() {
    const view=active;
    if (!view) return;
    const request=++view.listRequest;
    let result;
    try { result=await rpc('project/diff',{id:view.id}); }
    catch(error) {
      if (view===active && request===view.listRequest) {
        view.signature=null;
        view.count.textContent='';
        view.list.replaceChildren(node('p','empty-note',errorText(error)));
      }
      return;
    }
    if (view!==active || request!==view.listRequest) return;
    const entries=result.entries.filter(f=>view.folder==='.' || f.path.startsWith(view.folder+'/') || f.oldPath?.startsWith(view.folder+'/'));
    view.count.textContent=entries.length;
    view.scope.textContent=result.source==='git' ? 'Git 工作区' : 'Agent 写入记录';
    const signature=JSON.stringify(entries);
    if (signature===view.signature) {
      const open=view.list.querySelector('details[open]');
      if (open && view.selected) void showDetail(view,{path:view.selected},open.querySelector('pre'));
      return;
    }
    view.signature=signature;
    const selected=view.selected;
    view.detailRequest++;
    view.list.replaceChildren();
    if (!entries.length) view.list.append(node('p','empty-note',result.source==='git' ? '没有待提交的文件变更' : '暂无文件写入记录'));
    for (const file of entries) {
      const row=node('details','change-file');
      const title=node('summary','change-row');
      const name=node('span','change-path',file.oldPath ? file.oldPath+' → '+file.path : file.path);
      title.insertAdjacentHTML('afterbegin',icon('chevron-right'));
      name.title=name.textContent;
      title.append(name,node('small','change-kind '+file.kind,labels[file.kind]));
      if (file.added!=null && !file.partial) title.append(node('small','change-plus','+'+file.added),node('small','change-minus','−'+file.removed));
      row.append(title);
      const body=node('pre','change-patch','正在读取…');
      row.append(body);
      row.open=file.path===selected;
      if (row.open) void showDetail(view,file,body);
      // Handle the summary activation directly so late native toggle events from
      // a previous render cannot close a newly selected file.
      title.addEventListener('click',event=>{
        event.preventDefault();
        if (active!==view) return;
        const expand=!row.open;
        const previous=view.list.querySelector('details[open]');
        if (previous) previous.open=false;
        view.selected=expand ? file.path : null;
        view.detailRequest++;
        if (expand) {
          row.open=true;
          void showDetail(view,file,body);
        }
      });
      view.list.append(row);
    }
  }
  function mount(host,id,folder='.') {
    reset();
    const heading=node('div','change-heading');
    const count=node('span','change-count'), scope=node('small','change-scope');
    const reload=button('',refresh,'icon-button');
    reload.innerHTML=icon('refresh');
    reload.title='刷新变更文件';
    reload.setAttribute('aria-label',reload.title);
    heading.append(node('strong','','变更的文件'),count,scope,reload);
    const list=node('div','change-list');
    host.replaceChildren(heading,list);
    active={id,folder,list,count,scope,listRequest:0,detailRequest:0};
    list.append(node('p','empty-note','正在读取…'));
    return refresh();
  }
  function schedule() {
    if (!active || timer) return;
    timer=setTimeout(()=>{timer=null;void refresh();},220);
  }
  return {mount,reset,schedule,refresh};
}
