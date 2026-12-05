export function channelName(channel) {
  return ({qq:'QQ',wechat:'微信','qq-window':'本机 QQ','wechat-window':'本机微信'})[channel] || channel;
}

export function windowMode({view,host,node,action,row,rpc,current}) {
  async function choose(win,onConfirm,onBack,sidebar=false) {
    const version=view('window-area',sidebar?'框选会话列表':'框选「'+win.title+'」的消息区');
    const {image}=await rpc('windows/preview',{id:win.id,window:win,sidebar});
    if (!current(version)) return;
    const stage=node('div','window-region'), preview=node('img'), box=node('div','window-box');
    preview.alt='所选聊天窗口预览'; preview.src=image; preview.draggable=false;
    stage.append(preview,box); box.hidden=true;
    let origin,area;
    const label=node('label',''), rows=node('input');
    if (sidebar) {
      rows.type='number';rows.min=1;rows.max=30;rows.value=3;
      label.append(document.createTextNode('框内完整会话行数 '),rows);
    }
    const start=action(sidebar?'识别对话名称':'使用这个消息区',async()=>{
      if (current(version)) await onConfirm(area,rows.valueAsNumber);
    },true);
    start.disabled=true;
    const point=e=>{
      const r=stage.getBoundingClientRect(), clamp=n=>Math.min(1,Math.max(0,n));
      return [clamp((e.clientX-r.left)/r.width),clamp((e.clientY-r.top)/r.height)];
    };
    const draw=e=>{
      if (!origin) return;
      const [x,y]=point(e);
      area=[Math.min(x,origin[0]),Math.min(y,origin[1]),Math.abs(x-origin[0]),Math.abs(y-origin[1])];
      const [left,top,width,height]=area.map(n=>n*100+'%');
      Object.assign(box.style,{left,top,width,height});
      box.hidden=false;
    };
    stage.onpointerdown=e=>{ origin=point(e); stage.setPointerCapture(e.pointerId); start.disabled=true; draw(e); };
    stage.onpointermove=draw;
    stage.onpointerup=e=>{ draw(e); origin=null; start.disabled=!area || area[2]<0.04 || area[3]<0.04; };
    stage.onpointercancel=()=>{origin=null;area=null;box.hidden=true;start.disabled=true;};
    host.append(node('p','feature-note',sidebar?'框选左侧数个完整的等高会话行，只圈名称和下方消息预览，避开头像、时间和搜索框。填写实际行数。':'拖动框选已发送的消息气泡，避开输入框和会话列表。新增文字进入本机收件箱，由你选择的审核模型处理。'),stage,...(sidebar?[label]:[]),start,action('返回',onBack));
  }
  async function show(channels=['wechat','qq']) {
    const heading='要监测哪些'+(channels.length===1?channelName(channels[0]):'')+'对话？';
    let version=view('chat-windows',heading);
    const [active,prefs]=await Promise.all([rpc('windows/state'),rpc('windows/preferences')]);
    const state=active.filter(w=>channels.includes(w.channel));
    let initial=true;
    if (!current(version)) return;
    const live=new Map(state.map(w=>[w.id,w]));
    const selected=new Set(live.keys()), areas=new Map(state.map(w=>[w.id,w.area]));
    const sidebars=new Map(state.filter(w=>w.sidebar).map(w=>[w.id,{...w.sidebar,available:w.sidebar.names}]));
    let windows=[];
    const scan=w=>choose(w,async(area,rows)=>{
      const names=await rpc('windows/names',{window:w,area,rows});
      if (!names.length) throw Error('没有识别到对话名称。请调整框选区域或行数后重试。');
      const previous=sidebars.get(w.id)?.names || [];
      areas.set(w.id,area);
      const retained=previous.filter(n=>names.includes(n));
      sidebars.set(w.id,{rows,available:names,names:retained});
      if (retained.length) selected.add(w.id); else selected.delete(w.id);
      render();
    },render,true);
    const same=(w,s)=>s && ['pid','channel','title','width','height'].every(k=>w[k]===s[k]);
    const named=w=>w.title.trim() && !/^(微信|WeChat|Weixin|QQ|腾讯QQ)$/i.test(w.title.trim());
    async function refresh() {
      let list;
      try { list=await rpc('windows/list',{channels}); }
      catch (error) {
        if (current(version)) {
          windows=[...live.values()];render();
        }
        throw error;
      }
      if (!current(version)) return;
      for (const w of list) {
        const previous=windows.find(old=>old.id===w.id) || live.get(w.id);
        if (previous && !same(w,previous)) { selected.delete(w.id); areas.delete(w.id); sidebars.delete(w.id); }
      }
      windows=[...list];
      for (const id of selected) {
        if (!windows.some(w=>w.id===id) && !live.has(id)) {selected.delete(id);areas.delete(id);}
      }
      if (initial) {
        for (const w of windows) {
          const saved=prefs[w.channel]?.find(s=>s.id===w.id && s.pid===w.pid && s.title===w.title && s.width===w.width && s.height===w.height);
          if (saved && !live.has(w.id)) {
            if (saved.sidebar) {
              // Revalidate visible display names before restoring a saved list.
              try {
                const available=await rpc('windows/names',{window:w,area:saved.area,rows:saved.sidebar.rows});
                const names=saved.sidebar.names.filter(n=>available.includes(n));
                sidebars.set(w.id,{rows:saved.sidebar.rows,names,available});
                if (names.length) selected.add(w.id);
              } catch { continue; }
            } else selected.add(w.id);
            areas.set(w.id,saved.area);
          }
        }
        for (const w of state.filter(s=>s.sidebar && list.some(v=>v.id===s.id && same(v,s)))) {
          try {
            const observed=await rpc('windows/names',{window:w,area:w.area,rows:w.sidebar.rows});
            const side=sidebars.get(w.id);
            if (side) side.available=[...new Set([...observed,...side.names])];
          } catch { /* Active selections can still be stopped if OCR is unavailable. */ }
        }
        initial=false;
      }
      // Keep subscriptions to temporarily hidden windows visible and removable.
      for (const s of live.values()) {
        if (!list.some(w=>w.id===s.id)) windows.push(s);
      }
      if (current(version)) render();
    }
    function render() {
      version=view('chat-windows',heading);
      host.append(node('p','feature-note','独立窗口可监听消息区正文。通过「读取会话列表」可勾选主窗口左侧可见的好友或群聊，监听其最新预览。'));
      const choices=node('div'), controls=node('div','feature-toolbar');
      const all=action('全选当前列表',()=>{for (const w of windows) {
        const side=sidebars.get(w.id);
        if (side) side.names=[...side.available];
        if (side?.names.length || (!side && named(w))) selected.add(w.id);
      } render();});
      const clear=action('清空选择',()=>{selected.clear();for (const side of sidebars.values()) side.names=[];render();});
      controls.append(all,clear,action('刷新列表',refresh));
      host.append(controls,choices);
      for (const w of windows) {
        const side=sidebars.get(w.id);
        if (!named(w) || side) {
          choices.append(row((w.title || channelName(w.channel))+' · 会话列表','最新消息预览',action('读取会话列表',()=>scan(w))));
          if (side) for (const name of side.available) {
            const check=node('input'),label=node('label','checkbox');
            check.type='checkbox';check.checked=side.names.includes(name);
            check.onchange=()=>{
              side.names=check.checked?[...side.names,name]:side.names.filter(n=>n!==name);
              if (side.names.length) selected.add(w.id); else selected.delete(w.id);
              update();
            };
            label.append(check,document.createTextNode(name));choices.append(label);
          }
          continue;
        }
        const line=node('div','feature-row'), label=node('label','checkbox'), input=node('input');
        input.type='checkbox';input.checked=selected.has(w.id);
        input.onchange=()=>{if (input.checked) selected.add(w.id); else selected.delete(w.id); update();};
        label.append(input,document.createTextNode(w.title+' · '+channelName(w.channel)));
        line.append(label,action('读取会话列表',()=>scan(w)));
        if (areas.has(w.id)) line.append(action('调整消息区',()=>choose(w,area=>{areas.set(w.id,area);render();},render)));
        const monitored=live.get(w.id);
        if (same(w,monitored) && monitored.error) line.append(node('small','feature-note',monitored.error));
        choices.append(line);
      }
      if (!windows.length) choices.append(node('p','empty-note','当前没有可识别的独立聊天窗口'));
      const apply=action('应用监听范围',async()=>{
        const picked=windows.filter(w=>selected.has(w.id));
        const missing=picked.filter(w=>!areas.has(w.id));
        async function setup(index) {
          if (index<missing.length) {
            const w=missing[index];
            await choose(w,area=>{areas.set(w.id,area);return setup(index+1);},render);
            return;
          }
          const records=await rpc('windows/select',{channels,selections:picked.map(window=>{
            const side=sidebars.get(window.id);
            return {window,area:areas.get(window.id),sidebar:side && {rows:side.rows,names:side.names}};
          })});
          const result=view('chat-windows','当前监听范围');
          for (const w of records.filter(w=>channels.includes(w.channel))) host.append(row(w.sidebar?w.sidebar.names.join('、'):w.title,channelName(w.channel)+' · '+(w.error || '监听中')));
          if (!picked.length) host.append(node('p','feature-note','已停止所选平台的窗口监听'));
          if (current(result)) host.append(action('修改监听范围',()=>show(channels)));
        }
        await setup(0);
      },true);
      function update() {
        const count=Array.from(selected).reduce((n,id)=>n+(sidebars.get(id)?.names.length ?? 1),0);
        apply.textContent=count?'应用监听范围（'+count+'）':'停止所选平台监听';
        apply.disabled=!selected.size && !live.size && !channels.some(c=>prefs[c]?.length);
      }
      host.append(apply); update();
    }
    host.append(node('p','feature-note','正在读取聊天窗口列表…'),action('重新读取',refresh));
    await refresh();
  }
  return show;
}
