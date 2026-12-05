import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';

const string = {type:'string'};
export function browserTool(control) {
  return {
    name:'browser',label:'浏览器',
    description:'Control the in-app Chromium browser. Open a URL or project HTML path, reuse tab_id to inspect, click a CSS selector, fill a field, press a key, navigate, capture a PNG in the project, or close. List shows tabs for this chat.',
    parameters:{type:'object',additionalProperties:false,required:['action'],properties:{
      action:{type:'string',enum:['open','list','navigate','back','forward','reload','snapshot','click','fill','press','screenshot','close']},
      tab_id:string,address:string,selector:string,text:string,key:string,
    }},
    async run(args,context) {
      if (!await context.approve({type:'mcp',server:'内置浏览器',tool:args.action,input:args})) throw Error('用户拒绝浏览器操作');
      context.signal.throwIfAborted();
      return JSON.stringify(await control(args,context));
    },
  };
}

export function browserControl({tabs,navigate,close,present}) {
  return async (args,{threadId,cwd,signal})=>{
    const owned = [...tabs.values()].filter(t=>t.projectId===threadId);
    const describe = t=>({tab_id:t.id,address:t.view.webContents.getURL() || t.address});
    if (args.action==='list') return owned.map(describe);
    let tab=owned.find(t=>t.id===args.tab_id);
    if (args.action==='open') {
      const id=randomUUID();
      try { await navigate(id,threadId,args.address); }
      catch(error) { close(id); throw error; }
      tab=tabs.get(id);
      if (!tab || signal.aborted) { close(id); throw Error('标签页已关闭或任务已中止'); }
      present({id,projectId:threadId,address:args.address});
    }
    if (!tab) throw Error('这个聊天中没有该浏览器标签页');
    const web=tab.view.webContents;
    const evaluate=code=>web.executeJavaScriptInIsolatedWorld(1,[{code}]);
    signal.throwIfAborted();
    switch(args.action) {
      case 'open': case 'snapshot': break;
      case 'close': close(tab.id); return {closed:tab.id};
      case 'navigate': await navigate(tab.id,threadId,args.address); break;
      case 'back': case 'forward': case 'reload': {
        const history=web.navigationHistory;
        if (args.action==='back' && !history.canGoBack() || args.action==='forward' && !history.canGoForward()) throw Error('没有可切换的历史页面');
        const {promise,resolve,reject}=Promise.withResolvers();
        const abort=()=>reject(Error('浏览器导航中止或超时'));
        const timeout=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
        web.once('did-stop-loading',resolve);
        web.once('did-navigate-in-page',resolve);
        timeout.addEventListener('abort',abort,{once:true});
        try {
          if (args.action==='reload') web.reload();
          else if (args.action==='back') history.goBack();
          else history.goForward();
          await promise;
        } finally {
          web.removeListener('did-stop-loading',resolve);
          web.removeListener('did-navigate-in-page',resolve);
          timeout.removeEventListener('abort',abort);
        }
        break;
      }
      case 'click': case 'fill': {
        if (!args.selector || typeof args.selector!=='string' || args.selector.length>2048) throw Error('需要有效的 CSS 选择器');
        const selector=JSON.stringify(args.selector);
        const fill=args.action==='fill';
        if (fill && typeof args.text!=='string') throw Error('需要填写文本');
        await evaluate(`(()=>{const el=document.querySelector(${selector});if(!el)throw Error('找不到元素');el.scrollIntoView({block:'center'});
          if (${fill}) {if(!el.matches('textarea,input,[contenteditable=true]') || el.matches(':disabled,[readonly]'))throw Error('该元素无法填写');
            el.focus(); if(el.isContentEditable){el.textContent=${JSON.stringify(args.text??'')};}else{Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(args.text??'')});}
            el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}
          else {if(el.matches(':disabled'))throw Error('控件已停用');el.click();}})()`);
        break;
      }
      case 'press':
        if (typeof args.key!=='string' || !args.key || args.key.length>32) throw Error('无效按键');
        for (const type of ['keyDown','keyUp']) web.sendInputEvent({type,keyCode:args.key});
        break;
      case 'screenshot': {
        const image=await web.capturePage(undefined,{stayHidden:true});
        if (image.isEmpty()) throw Error('浏览器返回空截图');
        const path='browser-'+randomUUID()+'.png';
        signal.throwIfAborted();
        await writeFile(join(cwd,path),image.toPNG(),{flag:'wx'});
        return {...describe(tab),path};
      }
      default: throw Error('未知浏览器操作');
    }
    const snapshot=await evaluate(`({title:document.title,text:(document.body?.innerText||'').slice(0,10000),
      controls:[...document.querySelectorAll('a,button,input,textarea,select,[role=button]')].slice(0,60).map(el=>({
        tag:el.tagName.toLowerCase(),id:el.id,name:el.getAttribute('name'),label:(el.getAttribute('aria-label')||el.innerText||el.placeholder||'').slice(0,100)
      }))})`);
    return {...describe(tab),...snapshot};
  };
}
