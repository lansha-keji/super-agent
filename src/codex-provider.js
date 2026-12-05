// Codex Core speaks Responses. Translate the other two protocols exposed by
// the desktop model picker at a private, authenticated loopback endpoint.
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {sample} from './providers.js';

function compatibleRequest(request) {
  const tools=[], names=new Map();
  function add(tool,namespace) {
    if (tool.type==='namespace') {
      for (const child of tool.tools ?? []) add(child,tool.name);
    } else if (tool.type==='function' || tool.type==='custom') {
      const name=namespace ? namespace+'__'+tool.name : tool.name;
      if (names.has(name)) throw Error('Duplicate Codex tool '+name);
      names.set(name,{tool,namespace});
      tools.push({name,description:tool.description ?? '',parameters:tool.type==='custom' ?
        {type:'object',properties:{input:{type:'string'}},required:['input']} : tool.parameters});
    }
  }
  for (const tool of request.tools ?? []) add(tool);
  const history=[], instructions=[request.instructions ?? ''];
  for (const item of request.input ?? []) {
    if (item.type==='function_call' || item.type==='custom_tool_call') {
      if (history.at(-1)?.kind!=='assistant') history.push({kind:'assistant',text:'',calls:[]});
      history.at(-1).calls.push({id:item.call_id,name:item.namespace ? item.namespace+'__'+item.name : item.name,
        arguments:item.type==='custom_tool_call' ? JSON.stringify({input:item.input}) : item.arguments});
    } else if (['function_call_output','custom_tool_call_output'].includes(item.type)) {
      if (history.at(-1)?.kind!=='results') history.push({kind:'results',results:[]});
      history.at(-1).results.push({id:item.call_id,text:typeof item.output==='string'?item.output:JSON.stringify(item.output),failed:false});
    } else if (item.role) {
      const parts=typeof item.content==='string'?[{text:item.content}]:item.content ?? [];
      const text=parts.map(p=>p.text??'').join('\n');
      if (item.role==='developer'||item.role==='system') instructions.push(text);
      else if (item.role==='assistant') history.push({kind:'assistant',text,calls:[]});
      else history.push({kind:'user',content:parts.map(p=>p.type==='input_image' ? {type:'image',url:p.image_url} : {type:'text',text:p.text??''})});
    }
  }
  return {tools,names,history,instructions:instructions.join('\n')};
}

async function translate(request,config,res,signal) {
  const {names,...options}=compatibleRequest(request);
  const id='resp_'+randomUUID(), messageId='msg_'+randomUUID();
  const output=[];
  const send=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
  send('response.created',{response:{id,status:'in_progress',output:[]}});
  let started=false;
  const message={id:messageId,type:'message',role:'assistant',content:[]};
  const reply=await sample({...config,promptCacheKey:request.prompt_cache_key,effort:request.reasoning?.effort ?? config.effort},{
    ...options,signal,idleTimeoutMs:['high','xhigh','max'].includes(config.effort)?600000:180000,onText(delta){
      if (!started) {send('response.output_item.added',{output_index:0,item:message});started=true;}
      send('response.output_text.delta',{item_id:messageId,output_index:0,content_index:0,delta});
    }});
  function finish(item) {
    send('response.output_item.done',{output_index:output.length,item});output.push(item);
  }
  if (started) finish({...message,content:[{type:'output_text',text:reply.text}],status:'completed'});
  for (const call of reply.calls) {
    const entry=names.get(call.name);
    if (!entry) throw Error('供应商返回了未知工具 '+call.name);
    const {tool,namespace}=entry;
    const item={id:'call_'+randomUUID(),name:tool.name,call_id:call.id,...(namespace && {namespace})};
    if (tool.type==='custom') Object.assign(item,{type:'custom_tool_call',input:JSON.parse(call.arguments).input});
    else Object.assign(item,{type:'function_call',arguments:call.arguments});
    send('response.output_item.added',{output_index:output.length,item});finish(item);
  }
  const u=reply.usage??{};
  const input=(u.prompt_tokens??u.input_tokens??0)+(u.cache_creation_input_tokens??0)+(u.cache_read_input_tokens??0);
  const out=u.completion_tokens??u.output_tokens??0;
  send('response.completed',{response:{id,status:'completed',output,usage:{input_tokens:input,output_tokens:out,total_tokens:input+out,
    input_tokens_details:{cached_tokens:u.prompt_tokens_details?.cached_tokens??u.cache_read_input_tokens??u.prompt_cache_hit_tokens??0}}}});
  res.end();
}

export async function codexProvider(config) {
  const token=randomUUID();
  const server=createServer(async(req,res)=>{
    const controller=new AbortController();
    res.on('close',()=>controller.abort());
    try {
      if (req.headers.authorization!=='Bearer '+token || req.method!=='POST' || !['/responses','/responses/compact'].includes(req.url)) {
        res.writeHead(403).end();return;
      }
      const chunks=[];let size=0;
      for await (const chunk of req) {
        size+=chunk.length;
        if (size>64*1024*1024) throw Error('Codex 请求超过 64 MiB');
        chunks.push(chunk);
      }
      const body=Buffer.concat(chunks);
      if (config.provider==='openai') {
        const base=config.baseUrl.replace(/\/responses\/?$/,'').replace(/\/$/,'');
        const headers={'content-type':'application/json',accept:req.headers.accept??'text/event-stream'};
        if (config.key && config.auth!=='none') headers.authorization='Bearer '+config.key;
        for(const k of ['x-codex-turn-state','session_id','session-id','thread-id','openai-beta','content-encoding']) if(req.headers[k]) headers[k]=req.headers[k];
        const upstream=await fetch(base+req.url,{method:'POST',headers,body,signal:controller.signal,redirect:'error'});
        const out={};
        for(const [k,v] of upstream.headers) if (k==='content-type'||k==='retry-after'||k==='x-codex-turn-state'||k.startsWith('x-ratelimit-')) out[k]=v;
        res.writeHead(upstream.status,out);
        if(upstream.body) await pipeline(Readable.fromWeb(upstream.body),res);
        else res.end();
      } else {
        if (req.url!=='/responses') {res.writeHead(404).end();return;}
        await translate(JSON.parse(body),config,res,controller.signal);
      }
    } catch(error) {
      if (res.destroyed) return;
      if (!res.headersSent) res.writeHead(502,{'content-type':'application/json'}).end(JSON.stringify({error:{message:error.message}}));
      else res.end('event: response.failed\ndata: '+JSON.stringify({type:'response.failed',response:{status:'failed',error:{code:'upstream_error',message:error.message}}})+'\n\n');
    }
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  return {url:'http://127.0.0.1:'+server.address().port,token,close(){server.close();server.closeAllConnections();}};
}
