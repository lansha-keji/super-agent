import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {codexBinary} from './codex-exec.js';
import {codexProvider} from './codex-provider.js';
import {contextLimits} from '../public/model-context.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

class AppServer {
  constructor(home,provider,onClose) {
    this.provider=provider;
    this.closed=false;
    this.pending=new Map();
    this.turns=new Map();
    this.childOwners=new Map();
    this.nextId=0;
    this.leases=0;
    this.onClose=onClose;
    const overrides=['model_provider="desktop"',
      'model_providers.desktop={name="Super Agent",wire_api="responses",base_url="'+provider.url+'",env_key="SUPER_AGENT_CLI_TOKEN"}',
      'cli_auth_credentials_store="file"','mcp_oauth_credentials_store="file"','analytics.enabled=false','features.shell_snapshot=false','features.shell_snapshot_v2=false',
      'shell_environment_policy.exclude=["SUPER_AGENT_CLI_TOKEN"]','web_search="disabled"'];
    this.child=spawn(codexBinary(),['app-server','--stdio',...overrides.flatMap(v=>['-c',v])],{cwd:home,
      env:{...process.env,CODEX_HOME:home,SUPER_AGENT_CLI_TOKEN:provider.token},stdio:['pipe','pipe','ignore']});
    this.child.once('error',e=>this.close(e));
    this.child.once('exit',code=>this.close(Error('Codex CLI 已退出（'+code+'）')));
    this.child.stdin.on('error',e=>this.close(e));
    createInterface({input:this.child.stdout}).on('line',line=>{
      try {this.receive(JSON.parse(line));} catch(e){this.close(e);}
    });
  }
  send(message) {
    if(this.closed) throw Error('Codex CLI 已关闭');
    this.child.stdin.write(JSON.stringify(message)+'\n');
  }
  request(method,params) {
    if(this.closed) return Promise.reject(Error('Codex CLI 已关闭'));
    const id=++this.nextId, result=Promise.withResolvers();
    const timer=setTimeout(()=>{
      if(this.pending.delete(id))result.reject(Error('Codex CLI 请求超时 · '+method));
    },45000);
    timer.unref();
    this.pending.set(id,result);
    this.send({id,method,params});
    return result.promise.finally(()=>clearTimeout(timer));
  }
  async initialize() {
    await this.request('initialize',{clientInfo:{name:'super_agent',title:'Super Agent',version:'1'},capabilities:{experimentalApi:true}});
    this.send({method:'initialized'});
    return this;
  }
  receive(message) {
    if (!message.method) {
      const pending=this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(Error(message.error.message));
      else pending.resolve(message.result);
      return;
    }
    const {id,method,params}=message;
    if(method==='thread/started' && params.thread?.parentThreadId) {
      const parent=params.thread.parentThreadId;
      const owner=this.childOwners.get(parent)??parent;
      if(this.turns.has(owner))this.childOwners.set(params.thread.id,owner);
    }
    const threadId=params?.threadId??params?.thread?.id;
    const owner=this.childOwners.get(threadId);
    const run=this.turns.get(owner??threadId);
    if (id!==undefined) {
      Promise.resolve().then(()=>{
        if(method==='currentTime/read') return {currentTimeAt:Math.floor(Date.now()/1000)};
        if(!run) throw Error('此请求不属于活动对话');
        return run.respond(method,params);
      }).then(result=>{if(!this.closed)this.send({id,result});},e=>{if(!this.closed)this.send({id,error:{code:-32603,message:e.message}});});
    } else if(run) {
      if(owner)run.notify('child/event',{threadId,method,params});
      else if(method==='turn/completed') run.done.resolve(params.turn);
      else run.notify(method,params);
    }
  }
  close(error=Error('Codex CLI 已关闭')) {
    if(this.closed)return;
    this.closed=true;
    clearTimeout(this.idle);
    for(const p of this.pending.values()) p.reject(error);
    for(const run of this.turns.values()) run.done.reject(error);
    this.pending.clear();this.turns.clear();
    this.childOwners.clear();
    this.child.stdin.end();this.child.kill();this.provider.close();this.onClose();
  }
}

export class CodexRuntime {
  constructor(directory) {
    this.directory=directory;
    this.servers=new Map();
    this.closed=false;
  }
  async server(config) {
    if(this.closed) throw Error('Codex CLI 服务已停止');
    // Only share a credentialed transport between identical provider configurations.
    const key=digest([config.profileId,config.provider,config.baseUrl,config.key,config.auth,config.model,config.effort]);
    if(!this.servers.has(key)) {
      const opening=(async()=>{
        await mkdir(this.directory,{recursive:true,mode:0o700});
        const provider=await codexProvider(config);
        if(this.closed){provider.close();throw Error('Codex CLI 服务已停止');}
        const server=new AppServer(this.directory,provider,()=>this.servers.delete(key));
        try {return await server.initialize();} catch(e){server.close();throw e;}
      })();
      this.servers.set(key,opening);
      opening.catch(()=>this.servers.delete(key));
    }
    return this.servers.get(key);
  }
  async run({thread,config,mode,team,tools,signal,notify,respond,save,developerInstructions,input,compact=false}) {
    const server=await this.server(config);
    clearTimeout(server.idle);
    server.leases++;
    try {
      return await this.runOnServer(server,{thread,config,mode,team,tools,signal,notify,respond,save,developerInstructions,input,compact});
    } finally {
      if(--server.leases===0 && !server.closed) {
        server.idle=setTimeout(()=>server.close(),120000);
        server.idle.unref();
      }
    }
  }
  async runOnServer(server,{thread,config,mode,team,tools,signal,notify,respond,save,developerInstructions,input,compact}) {
    signal.throwIfAborted();
    const sandbox=mode==='full'?'danger-full-access':mode==='readOnly'?'read-only':'workspace-write';
    const approvalPolicy=mode==='full'||mode==='readOnly'?'never':mode==='workspace'?'untrusted':'on-request';
    const dynamicTools=tools.map(t=>({type:'function',name:t.name,description:t.description,inputSchema:t.parameters,deferLoading:false}));
    const signature=digest([config.profileId,config.provider,config.baseUrl,config.model,dynamicTools,mode,team,developerInstructions]);
    const stored=thread.codexThread;
    const resume=stored?.owner===thread.id && (compact || stored.signature===signature);
    const limits=contextLimits(config);
    const options={cwd:thread.cwd,model:config.model,modelProvider:'desktop',sandbox,approvalPolicy,developerInstructions,
      config:{'agents.enabled':Boolean(team),'features.multi_agent':Boolean(team),'features.multi_agent_v2':false,
        'agents.default_subagent_model':config.model,'agents.max_concurrent_threads_per_session':4,'model_reasoning_effort':config.effort||null,
        ...(limits.window && {model_context_window:limits.window}),
        ...(limits.limit && limits.limit<limits.window && {model_auto_compact_token_limit:limits.limit})}};
    if(!config.effort)delete options.config.model_reasoning_effort;
    let opened;
    if(compact && !resume) throw Error('未找到可压缩的 Codex 会话');
    if(resume) opened=await server.request('thread/resume',{...(compact?{}:options),threadId:stored.id,excludeTurns:true});
    else opened=await server.request('thread/start',{...options,dynamicTools});
    const id=opened.thread.id;
    const done=Promise.withResolvers();
    done.promise.catch(()=>{});
    let turnId;
    const interrupt=()=>{if(turnId)void server.request('turn/interrupt',{threadId:id,turnId}).catch(e=>done.reject(e));};
    const onNotify=(method,p)=>{
      if(method==='turn/started') {turnId=p.turn.id;if(signal.aborted)interrupt();}
      notify(method,p);
    };
    server.turns.set(id,{notify:onNotify,respond,done});
    signal.addEventListener('abort',interrupt,{once:true});
    try {
      signal.throwIfAborted();
      if(compact) await server.request('thread/compact/start',{threadId:id});
      else {
        const result=await server.request('turn/start',{threadId:id,input:input(resume),model:config.model,effort:config.effort||null});
        turnId=result.turn.id;
        thread.codexThread={id,owner:thread.id,signature};
        save();
        if(signal.aborted)interrupt();
      }
      const turn=await done.promise;
      signal.throwIfAborted();
      if(turn.status!=='completed')throw Error(turn.error?.message || 'Codex 任务'+turn.status);
    } finally {
      signal.removeEventListener('abort',interrupt);
      server.turns.delete(id);
      for(const [child,owner] of server.childOwners)if(owner===id)server.childOwners.delete(child);
      await server.request('thread/unsubscribe',{threadId:id}).catch(()=>{});
    }
  }
  close() {
    this.closed=true;
    for(const opening of this.servers.values())opening.then(s=>s.close(),()=>{});
  }
}
