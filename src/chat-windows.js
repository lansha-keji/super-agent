import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const reader = fileURLToPath(new URL('../native/chat-window-reader',import.meta.url)).replace('/app.asar/','/app.asar.unpacked/');
async function readWindow(args, signal) {
  if (process.platform !== 'darwin') throw Error('本机聊天窗口需要 macOS 14 或更高版本');
  try {
    const {stdout} = await run(reader,args.map(String),{signal,timeout:['names','previews'].includes(args[0])?60000:15000,maxBuffer:5*1024*1024});
    return JSON.parse(stdout);
  } catch (error) {
    throw Error(error.stderr?.trim() || '无法读取窗口，请检查系统屏幕录制权限或重新选择窗口。');
  }
}

// A viewport that no longer overlaps the preceding frame becomes a fresh baseline.
export function appendedLines(previous, lines) {
  if (!previous) return [];
  if (!previous.length) return lines;
  for (let size=Math.min(previous.length,lines.length); size>0; size--) {
    if (previous.slice(-size).every((text,i)=>text===lines[i])) return lines.slice(size);
  }
  return [];
}

export class ChatWindows {
  constructor(inbox, changed, read = readWindow) {
    Object.assign(this,{inbox,changed,read});
    this.active = new Map();
    this.choices = new Map();
    this.catalog=new Map();
    this.readers=0;
    this.waiters=[];
  }
  async list(channels=['wechat','qq']) {
    const windows = await this.read(['list']);
    this.choices = new Map(windows.map(w=>[String(w.id),w]));
    return windows.filter(w=>channels.includes(w.channel));
  }
  resolve(id,expected,sidebar=false) {
    const w=this.choices.get(String(id));
    if (!w || (expected && ['pid','channel','title','width','height'].some(k=>expected[k]!==w[k]))) throw Error('窗口已改变，请刷新列表');
    if (!sidebar && (!w.title.trim() || /^(微信|WeChat|Weixin|QQ|腾讯QQ)$/i.test(w.title.trim()))) throw Error('请先将聊天打开为带名称的独立窗口');
    return w;
  }
  async preview(id,expected,sidebar=false) {
    const w = this.resolve(id,expected,sidebar);
    const {image} = await this.read(['preview',w.channel,w.id,w.pid,w.width,w.height,w.title]);
    return {image};
  }
  layout(w,area,rows) {
    return [w.channel,w.id,w.pid,w.width,w.height,w.title,...area,rows];
  }
  async names(window,area,rows) {
    const w=this.resolve(window.id,window,true);
    if (!this.validArea(area) || !Number.isInteger(rows) || rows<1 || rows>30) throw Error('请选择 1 至 30 个完整会话行');
    const layout=this.layout(w,area,rows);
    const names=await this.read(['names',...layout,'[]']);
    this.catalog.set(w.id,{layout:JSON.stringify(layout),names});
    return names;
  }
  state() {
    return [...this.active.values()].map(({w,count,error,area,sidebar})=>({...w,count,error,area,sidebar}));
  }
  validArea(area) {
    return Array.isArray(area) && area.length===4 && area.every(n=>Number.isFinite(n)&&n>=0&&n<=1) &&
      area[2]>=0.04 && area[3]>=0.04 && area[0]+area[2]<=1.000001 && area[1]+area[3]<=1.000001;
  }
  async select(channels,selections) {
    if (!Array.isArray(channels) || channels.length===0 || channels.some(c=>!['wechat','qq'].includes(c)) || !Array.isArray(selections)) throw Error('监听范围无效');
    const selected=new Map();
    for (const {window,area,sidebar} of selections) {
      let w=this.choices.get(String(window.id));
      if (!w) w=this.active.get(window.id)?.w;
      if (!w || ['channel','pid','title','width','height'].some(k=>window[k]!==w[k])) throw Error('窗口已改变，请刷新列表');
      if (this.choices.has(String(window.id))) this.resolve(window.id,window,Boolean(sidebar));
      if (!channels.includes(w.channel) || !this.validArea(area)) throw Error('请为所选窗口框选消息区');
      if (sidebar) {
        const {rows,names}=sidebar, known=this.catalog.get(w.id), old=this.active.get(w.id);
        const layout=JSON.stringify(this.layout(w,area,rows));
        const allowed=new Set(known?.layout===layout ? known.names : []);
        if (old?.sidebar && JSON.stringify(this.layout(old.w,old.area,old.sidebar.rows))===layout) {
          for (const name of old.sidebar.names) allowed.add(name);
        }
        if (!Array.isArray(names) || !names.length || names.some(s=>!allowed.has(s))) throw Error('请先识别并勾选需要监听的对话');
      }
      selected.set(w.id,{w,area,sidebar});
    }
    // Cancel removed and changed subscriptions before starting any new OCR job.
    for (const job of this.active.values()) {
      if (!channels.includes(job.w.channel)) continue;
      const next=selected.get(job.w.id);
      if (next && ['channel','pid','title','width','height'].every(k=>job.w[k]===next.w[k]) &&
          next.area.every((n,i)=>job.area[i]===n) && JSON.stringify(next.sidebar)===JSON.stringify(job.sidebar)) selected.delete(job.w.id);
      else this.stop(job.w.channel,job.w.id);
    }
    await Promise.all([...selected.values()].map(({w,area,sidebar})=>this.watch(w,area,sidebar)));
    return this.state();
  }
  async start(id,area) {
    const w=this.resolve(id);
    if (!this.validArea(area)) throw Error('请框选消息正文区域');
    this.stop(w.channel,w.id);
    await this.watch(w,area);
    return this.state();
  }
  async readSelected(args,signal) {
    if (this.readers>=2) await new Promise(resolve=>this.waiters.push(resolve));
    else this.readers++;
    try {
      signal.throwIfAborted();
      return await this.read(args,signal);
    } finally {
      const next=this.waiters.shift();
      if (next) next();
      else this.readers--;
    }
  }
  async watch(w,area,sidebar) {
    const job={w,area,sidebar,count:0,controller:new AbortController(),recent:[],id:randomUUID()};
    this.active.set(w.id,job);
    const args=sidebar ? ['previews',...this.layout(w,area,sidebar.rows),JSON.stringify(sidebar.names)] : ['read',w.channel,w.id,w.pid,w.width,w.height,w.title,...area];
    const tick=async()=>{
      try {
        const lines=await this.readSelected(args,job.controller.signal);
        if (job.controller.signal.aborted) return;
        if (sidebar) {
          const fresh=[];
          for (const name of sidebar.names) {
            if (typeof lines[name]!=='string' || !lines[name] || !Object.hasOwn(lines,name)) continue;
            if (job.last?.has(name) && job.last.get(name)!==lines[name]) fresh.push({id:randomUUID(),at:Date.now(),text:name+' · '+lines[name]});
          }
          if (fresh.length) { this.inbox.receive(w.channel+'-window',job.id,fresh);job.count++; }
          job.last ??= new Map();
          for (const name of sidebar.names) if (Object.hasOwn(lines,name)) job.last.set(name,lines[name]);
        } else {
          const frame=JSON.stringify(lines);
          if (!job.recent.includes(frame)) {
            const fresh=appendedLines(job.last,lines);
            if (fresh.length) {
              this.inbox.receive(w.channel+'-window',job.id,[{id:randomUUID(),text:fresh.join('\n'),at:Date.now()}]);
              job.count++;
            }
            job.recent.push(frame);
            if (job.recent.length>24) job.recent.shift();
          }
          job.last=lines;
        }
        if (job.error) { job.error=undefined; this.changed(this.state()); }
        job.timer=setTimeout(tick,2000);
        job.timer.unref();
      } catch (error) {
        if (job.controller.signal.aborted) return;
        job.error=error.message;
        job.last=undefined; job.recent=[];
        this.changed(this.state());
        // Retry the exact original PID, window, size and title. The native reader
        // validates them before capture and a recovered viewport starts fresh.
        job.timer=setTimeout(tick,15000);
        job.timer.unref();
      }
    };
    this.changed(this.state());
    await tick();
  }
  stop(channel,id) {
    for (const job of this.active.values()) {
      if (job.w.channel!==channel || (id!=null && job.w.id!==id)) continue;
      job.controller.abort();
      clearTimeout(job.timer);
      this.active.delete(job.w.id);
    }
    this.changed(this.state());
  }
  close() { for (const {w} of this.active.values()) this.stop(w.channel,w.id); this.choices.clear(); }
}
