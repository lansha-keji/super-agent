import {BrowserWindow, session} from 'electron';
import {randomUUID} from 'node:crypto';
import {relative,extname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {readPreviewAsset, resolvePreviewFile} from './tools.js';

export const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

async function checkExpectation(web, {selector, text, attribute, count}, signal) {
  if (typeof selector!=='string' || !selector.trim() || selector.length>512) throw Error('请提供有效的验收选择器');
  if (count!==undefined) {
    if (!Number.isSafeInteger(count) || count<0 || text!==undefined || attribute!==undefined) throw Error('数量断言需要单独指定非负整数 count');
  } else {
    if (typeof text!=='string' || text.length>300) throw Error('请提供有效的验收文本');
    if (attribute!==undefined && (typeof attribute!=='string' || !/^[A-Za-z_][\w:.-]{0,95}$/.test(attribute))) throw Error('请提供有效的属性名');
  }
  const expected=count ?? text;
  const code = `(() => {
    const nodes = document.querySelectorAll(${JSON.stringify(selector)});
    const element = nodes[0];
    const attribute = ${JSON.stringify(attribute ?? null)};
    let actual = null;
    if (${count!==undefined}) actual = nodes.length;
    else if (element && attribute) actual = element.getAttribute(attribute);
    else if (element) actual = (element.matches('input, textarea, select') ? element.value : element.innerText ?? element.textContent).trim();
    return {actual, matches:nodes.length};
  })()`;
  const deadline = performance.now() + 2000;
  while (true) {
    signal.throwIfAborted();
    const {actual,matches} = await web.executeJavaScriptInIsolatedWorld(1, [{code}]);
    if (actual === expected) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return {selector, expected, actual, matches, ...(attribute && {attribute})};
    await delay(Math.min(80, remaining), undefined, {signal});
  }
}

export async function playPage(cwd, path, actions, parentSignal, {screenshot=true,selectors=[],focus,previewRegions=false}={}) {
  if (!Array.isArray(actions) || actions.length > 16) throw Error('试玩最多接受 16 个操作');
  if (!Array.isArray(selectors) || selectors.length>16 || selectors.some(s=>typeof s!=='string' || !s.trim() || s.length>512)) throw Error('页面检查最多接受 16 个有效的 CSS 选择器');
  if (focus!==undefined && (typeof focus!=='string' || !focus.trim() || focus.length>512)) throw Error('局部截图需要有效的 CSS 选择器');
  const file=await resolvePreviewFile(cwd,path);
  const signal=AbortSignal.any([parentSignal,AbortSignal.timeout(25000)]);
  signal.throwIfAborted();
  const partition=session.fromPartition('play-'+randomUUID(),{cache:false});
  const origin='https://project.invalid';
  partition.setPermissionRequestHandler((_w,_p,done)=>done(false));
  partition.setPermissionCheckHandler(()=>false);
  partition.on('will-download',event=>event.preventDefault());
  partition.webRequest.onBeforeRequest((req,done)=>done({cancel:!req.url.startsWith(origin+'/') && !req.url.startsWith('data:') && !req.url.startsWith('blob:'+origin+'/')}));
  partition.protocol.handle('https',async request=>{
    const url=new URL(request.url);
    if (url.origin!==origin || request.method!=='GET') return new Response(null,{status:403});
    try {
      const data=await readPreviewAsset(cwd,decodeURIComponent(url.pathname.slice(1)));
      return new Response(data,{headers:{'content-type':mimeTypes[extname(url.pathname).toLowerCase()] || 'application/octet-stream',
        'content-security-policy':"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'self'" }});
    } catch {return new Response(null,{status:404});}
  });
  const win=new BrowserWindow({show:false,width:960,height:640,useContentSize:true,webPreferences:{session:partition,
    sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,disableDialogs:true,offscreen:true}});
  const web=win.webContents, errors=[];
  const close=()=>{if(!win.isDestroyed())win.destroy();};
  signal.addEventListener('abort',close,{once:true});
  try {
    web.setWindowOpenHandler(()=>({action:'deny'}));
    web.on('will-navigate',event=>{if (!event.url.startsWith(origin+'/')) event.preventDefault();});
    await web.loadURL('about:blank');
    web.debugger.attach('1.3');
    web.debugger.on('message',(_event,method,p)=>{
      if (method==='Runtime.exceptionThrown' && errors.length<4) errors.push(String(p.exceptionDetails.exception?.description || p.exceptionDetails.text).slice(0,400));
    });
    const send=(name,args)=>web.debugger.sendCommand(name,args);
    await send('Runtime.enable');
    await web.loadURL(origin+'/'+relative(cwd,file).split('/').map(encodeURIComponent).join('/'));
    async function observe() {
      return web.executeJavaScriptInIsolatedWorld(1,[{code:`({
        title:document.title, text:document.body?.innerText.slice(0,1000),
        controls:[...document.querySelectorAll('button,a,input,canvas,[role=button]')].slice(0,20)
          .map(e=>[e.tagName,e.id,e.getAttribute('aria-label')||e.innerText?.slice(0,60),e.value?.slice(0,50),e.getAttribute('aria-pressed')]),
        svgViews:[...document.querySelectorAll('svg[viewBox]')].filter(e=>!e.ownerSVGElement).slice(0,6).map(e=>({id:e.id,viewBox:e.getAttribute('viewBox')}))
      })`}]);
    }
    const opening=await observe();
    // Give the reviewer real selectors for zoomable parts of a large illustration.
    // SVG components often have their ID on a surrounding placement group.
    const regions=await web.executeJavaScriptInIsolatedWorld(1,[{code:`(()=>{
      const regions=new Map();
      for (const svg of document.querySelectorAll('svg svg')) {
        if (svg.closest('defs,symbol,pattern,marker')) continue;
        const owner=svg.closest('[id]');
        if (!owner || owner.contains(svg.ownerSVGElement) || svg.childElementCount<2) continue;
        const rect=svg.getBoundingClientRect();
        if (rect.width<30 || rect.height<20) continue;
        regions.set('#'+CSS.escape(owner.id),rect.width*rect.height);
      }
      return [...regions].sort((a,b)=>b[1]-a[1]).slice(0,24).map(([selector])=>selector);
    })()`}]);
    const observations=[regions.length ? {regions,...opening} : opening];
    let interacted=false, mismatch;
    for(const action of actions) {
      signal.throwIfAborted();
      if (action.type==='click') {
        let {x,y}=action;
        if (typeof action.selector==='string' && action.selector.length<=512) {
          const point=await web.executeJavaScriptInIsolatedWorld(1,[{code:`(async()=>{const el=document.querySelector(${JSON.stringify(action.selector)});if(!el)return null;el.scrollIntoView({block:'center',behavior:'instant'});await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));const r=el.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`}]);
          if (!point) throw Error('找不到目标控件 '+action.selector);
          [x,y]=point;
        }
        if (!Number.isFinite(x)||!Number.isFinite(y)||x<0||y<0||x>=960||y>=640) throw Error('点击位置在视口外');
        for (const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
        interacted=true;
      } else if(action.type==='key') {
        const key=action.key;
        if (typeof key!=='string'||!key.length||key.length>30) throw Error('按键无效');
        const code=key===' ' ? 'Space' : /^[a-z]$/i.test(key) ? 'Key'+key.toUpperCase() : key;
        for(const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key,code,...(type==='keyDown' && key.length===1 && {text:key})});
        interacted=true;
      } else if(action.type==='expect') {
        mismatch=await checkExpectation(web,action,signal);
        if(mismatch) {
          observations.push({...await observe(),mismatch});
          break;
        }
      } else if(action.type==='wait' && Number.isInteger(action.ms) && action.ms>=0 && action.ms<=2000) {
        await delay(action.ms,undefined,{signal});
      } else throw Error('未知试玩操作');
      if (action.type==='click' || action.type==='key') await delay(60,undefined,{signal});
      observations.push(await observe());
    }
    const elements = selectors.length ? await web.executeJavaScriptInIsolatedWorld(1,[{code:`(${JSON.stringify(selectors)}).map(selector=>{
      const nodes=document.querySelectorAll(selector), first=nodes[0];
      if (!first) return {selector,count:0};
      const rect=first.getBoundingClientRect();
      return {selector,count:nodes.length,text:(first.innerText ?? first.textContent).trim().slice(0,96),
        bounds:[rect.x,rect.y,rect.width,rect.height].map(Math.round)};
    })`}]) : undefined;
    async function captureRegion(focus) {
      const clip=await web.executeJavaScriptInIsolatedWorld(1,[{code:`(()=>{
        const el=document.querySelector(${JSON.stringify(focus)});
        if (!el) return null;
        el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
        const rect=el.getBoundingClientRect();
        let left=Math.max(0,rect.left), top=Math.max(0,rect.top);
        let right=Math.min(innerWidth,rect.right), bottom=Math.min(innerHeight,rect.bottom);
        for (let parent=el.parentElement; parent; parent=parent.parentElement) {
          const style=getComputedStyle(parent), box=parent.getBoundingClientRect();
          if (style.overflowX!=='visible') {left=Math.max(left,box.left);right=Math.min(right,box.right);}
          if (style.overflowY!=='visible') {top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom);}
        }
        const width=right-left, height=bottom-top;
        if (width<=0 || height<=0) return null;
        return {x:left+scrollX,y:top+scrollY,width,height,scale:Math.min(8,1024/width,1024/height)};
      })()`}]);
      if (!clip) throw Error('截图目标没有可见区域 '+focus);
      const frame=await send('Page.captureScreenshot',{format:'jpeg',quality:80,clip,captureBeyondViewport:true});
      return 'data:image/jpeg;base64,'+frame.data;
    }
    let image;
    if (screenshot && focus) image=await captureRegion(focus);
    else if (screenshot) {
      const capture=await web.capturePage();
      if (!capture.isEmpty()) image='data:image/jpeg;base64,'+capture.toJPEG(75).toString('base64');
    }
    const previews=[];
    if (screenshot && previewRegions && !focus) {
      for (const selector of regions.slice(0,6)) {
        signal.throwIfAborted();
        try { previews.push({selector,image:await captureRegion(selector)}); }
        catch { signal.throwIfAborted(); }
      }
    }
    const visual=observations.some(o=>o.controls?.some(control=>control[0]==='CANVAS'));
    return {observations,errors,interacted,mismatch,visual,elements,image,previews};
  } finally {
    signal.removeEventListener('abort',close);close();partition.protocol.unhandle('https');
    await partition.clearStorageData();
  }
}
