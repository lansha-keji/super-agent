import {icon} from './icons.js';
import {effortLevels, effectiveEffort, effortLabels, modelCaption} from './model-effort.js';

export function modelPicker({node, action, settings, selection, select, followingDefault, manage, errorText, reportError}) {
  const picker = document.querySelector('#model-picker');
  const anchor = document.querySelector('.model-button');
  const status = node('p', 'form-error model-feedback');
  status.setAttribute('role','status');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const easeOut = 'cubic-bezier(.2,.8,.2,1)';
  let resizeAnimation;
  let editVersion = 0;

  function position() {
    const box = anchor.getBoundingClientRect();
    picker.style.right = Math.max(8, Math.min(innerWidth - Math.min(254,innerWidth-16) - 8, innerWidth-box.right))+'px';
    picker.style.bottom = innerHeight-box.top+5+'px';
    picker.style.maxHeight = Math.max(60,box.top-14)+'px';
  }
  const observer = new ResizeObserver(position);
  picker.addEventListener('close', () => {
    if (picker.open) return;
    resizeAnimation?.cancel();
    observer.disconnect();
    anchor.setAttribute('aria-expanded','false');
  });

  function present(view, ...children) {
    const changing = picker.open && picker.dataset.view!==view && !reducedMotion.matches;
    const previousHeight = changing ? picker.offsetHeight : 0;
    resizeAnimation?.cancel();
    const page = node('div','picker-page');
    page.append(...children,status);
    picker.dataset.view=view;
    picker.replaceChildren(page);
    if (!changing) return;
    const height=picker.offsetHeight;
    resizeAnimation=picker.animate([{height:previousHeight+'px'},{height:height+'px'}],{duration:185,easing:easeOut});
    page.animate([{opacity:0,transform:'translateY(4px)'},{opacity:1,transform:'none'}],{duration:145,easing:easeOut});
  }

  function save(target) {
    const version=++editVersion;
    status.textContent='';
    // Selection updates locally before persistence. Keep pointer capture and keyboard focus.
    void select(target).catch(error=>{
      if (version!==editVersion) return;
      if (picker.open) {
        show();
        status.textContent=errorText(error);
      } else reportError(error);
    });
  }
  function show(focusSlider = false) {
    const selected = selection();
    const profile = settings().profiles.find(p=>p.id===selected?.profileId && p.models.includes(selected.model));
    const levels = effortLevels(profile?.provider, selected?.model);
    if (!levels.length) { list(); return; }
    const title = node('strong','effort-title');
    const model = action(modelCaption(selected.model), list, 'effort-model');
    model.insertAdjacentHTML('beforeend',icon('chevron-right'));
    model.setAttribute('aria-label','选择模型 · '+selected.model);
    const base = followingDefault() ? null : {profileId:profile.id, model:selected.model};
    const reset = action('',()=>{
      save(base);
      syncValue();
      slider.focus({preventScroll:true});
    },'effort-reset');
    reset.innerHTML = icon('refresh');
    reset.title = '恢复默认思考强度';
    reset.setAttribute('aria-label',reset.title);

    const track = node('div','effort-track');
    const dots = node('span','effort-dots');
    dots.setAttribute('aria-hidden','true');
    dots.append(...levels.map(()=>node('i')));
    const slider = node('input','effort-range');
    slider.type='range';
    slider.min='0';
    slider.max=String(levels.length-1);
    slider.step='1';
    slider.setAttribute('aria-label','思考强度');
    let dragging=false;
    function paint(label) {
      title.textContent=label;
      slider.setAttribute('aria-valuetext',label);
      if (!dragging) track.style.setProperty('--fraction',Number(slider.value)/(levels.length-1));
      [...dots.children].forEach((dot,i)=>dot.classList.toggle('filled',i<=Number(slider.value)));
    }
    function syncValue() {
      const current=selection();
      const value=effectiveEffort(profile,current);
      slider.value=String(levels.indexOf(value || 'medium'));
      reset.disabled=current?.effort===undefined;
      paint(effortLabels[value] || '默认');
    }
    function commit() {
      const effort=levels[Number(slider.value)];
      if (selection()?.effort===effort) return;
      save({...base,effort});
      reset.disabled=false;
      paint(effortLabels[effort]);
    }
    // Follow the pointer between stops, then settle onto the native range value on release.
    let pointer;
    slider.onpointerdown=event=>{
      if (event.button!==0 || !event.isPrimary) return;
      pointer=event.pointerId;
      slider.setPointerCapture(pointer);
    };
    slider.onpointermove=event=>{
      if (event.pointerId!==pointer) return;
      dragging=true;
      track.classList.add('dragging');
      const rect=slider.getBoundingClientRect();
      const fraction=(event.clientX-rect.left-14)/(rect.width-28);
      track.style.setProperty('--fraction',Math.max(0,Math.min(1,fraction)));
    };
    slider.onlostpointercapture=()=>{
      pointer=undefined;
      dragging=false;
      track.classList.remove('dragging');
      paint(effortLabels[levels[Number(slider.value)]]);
    };
    slider.oninput=()=>paint(effortLabels[levels[Number(slider.value)]]);
    slider.onchange=commit;
    slider.onclick=commit;
    track.append(dots,slider);
    syncValue();
    present('effort',title,reset,model,track);
    if (focusSlider) slider.focus({preventScroll:true});
  }
  function list() {
    const {profiles,defaultSelection} = settings();
    const selected=selection();
    const heading=node('div','picker-caption','选择模型');
    const search=node('input','picker-search');
    search.type='search';
    search.placeholder='搜索模型或供应商';
    search.setAttribute('aria-label',search.placeholder);
    search.hidden=true;
    const find=action('',()=>{
      search.hidden=!search.hidden;
      if (!search.hidden) search.focus();
      else { search.value=''; render(); find.focus(); }
    },'picker-find');
    find.setAttribute('aria-label','搜索模型');find.innerHTML=icon('search');
    heading.append(find);
    const options=node('div','picker-list');
    function row(label,chosen,click,subtitle) {
      const option=action('',click,'picker-option');
      const copy=node('span','picker-copy',label);
      if (subtitle) copy.append(node('small','',subtitle));
      option.append(copy);
      option.setAttribute('aria-pressed',String(chosen));
      if (chosen) option.insertAdjacentHTML('beforeend',icon('check'));
      return option;
    }
    function choose(target) {
      save(target);
      const next=selection();
      const p=profiles.find(p=>p.id===next?.profileId);
      if (effortLevels(p?.provider,next?.model).length) show(true);
      else picker.close();
    }
    function render() {
      const query=search.value.trim().toLowerCase();
      options.replaceChildren();
      if (defaultSelection && !query) options.append(row('默认',followingDefault(),()=>choose(null),'跟随全局设置 · '+modelCaption(defaultSelection.model)));
      for (const profile of profiles) {
        const models=profile.models.filter(id=>[id,modelCaption(id),profile.name].join(' ').toLowerCase().includes(query));
        if (!models.length) continue;
        if (profiles.length>1) options.append(node('div','picker-heading',profile.name));
        for (const id of models) {
          const chosen=profile.id===selected?.profileId && id===selected.model;
          const option=row(modelCaption(id),chosen && !followingDefault(),()=>choose(chosen && !followingDefault() ? selected : {profileId:profile.id,model:id}));
          option.title=profile.name+' · '+id;
          options.append(option);
        }
      }
      if (!options.childElementCount) options.append(node('p','empty-note','没有匹配的模型'));
    }
    search.oninput=render;
    render();
    const settingsButton=action('管理供应商',()=>{picker.close();manage();},'picker-manage');
    present('models',heading,search,options,settingsButton);
    if (picker.open) options.querySelector('button[aria-pressed=true],button')?.focus({preventScroll:true});
  }
  return function pick() {
    if (!settings().profiles.length) {manage();return;}
    status.textContent='';
    show();
    position();
    if (!picker.open) picker.showModal();
    anchor.setAttribute('aria-expanded','true');
    observer.observe(document.body);
    observer.observe(anchor);
    if (picker.dataset.view==='effort') picker.querySelector('input').focus({preventScroll:true});
  };
}
