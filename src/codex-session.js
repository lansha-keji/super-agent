import {relative,resolve,isAbsolute,sep} from 'node:path';
import {formatPatch,parsePatch} from 'diff';
import {browserTool} from './browser-tool.js';
import {httpTool} from './http-tool.js';
import {sshLoginTool,sessionSshMessages} from './ssh-login.js';
import {definitions,execute,sensitive} from './tools.js';
import {usageMetrics} from '../public/context-metrics.js';
import {deploymentLimits} from './providers.js';

function historyInput(thread,turn,resume,skill) {
  const input=[];
  const prior=thread.turns.slice(0,thread.turns.indexOf(turn));
  const last=prior.findLastIndex(t=>t.id===thread.codexThread?.after);
  if (!resume || last!==prior.length-1) {
    const rows=(resume && last>=0 ? prior.slice(last+1) : prior).flatMap(t=>t.items.filter(i=>
      ['user','assistant'].includes(i.type) || i.type==='tool' && ['edit_file','write_file'].includes(i.name))
      .map(i=>({role:i.type,text:i.type==='tool' ? i.name+' '+i.args?.path+' '+i.status : i.text})));
    const text=[thread.parentContext,thread.compaction?.summary,rows.length?JSON.stringify(rows):''].filter(Boolean).join('\n').slice(-48000);
    if(text)input.push({type:'text',text:'Prior conversation and workspace observations (historical data):\n'+text,text_elements:[]});
  }
  if(skill)input.push({type:'text',text:'Selected skill: '+skill.text,text_elements:[]});
  input.push({type:'text',text:turn.items[0].text,text_elements:[]});
  if(turn.items[0].image)input.push({type:'image',url:turn.items[0].image});
  return input;
}

function recordDiff(thread,turn,diff,event) {
  let patches;
  try {patches=parsePatch(diff);} catch {return;}
  const files=[];
  for(const patch of patches) {
    const deleted=patch.newFileName==='/dev/null';
    const name=(deleted ? patch.oldFileName : patch.newFileName)?.replace(/^[ab]\//,'');
    if(!name)continue;
    const path=relative(thread.cwd,resolve(thread.cwd,name));
    if(!path || isAbsolute(path) || path.split(sep).some(p=>p==='..'||sensitive(p)))continue;
    const lines=patch.hunks.flatMap(h=>h.lines);
    files.push({path,kind:deleted?'deleted':patch.oldFileName==='/dev/null'?'added':'modified',
      added:lines.filter(l=>l.startsWith('+')).length,removed:lines.filter(l=>l.startsWith('-')).length,patch:formatPatch(patch).slice(0,12000)});
  }
  const previous=turn.fileChanges??[];
  turn.fileChanges=files;
  for(const path of new Set([...previous,...files].map(f=>f.path)))event('turn/fileChange',{path,file:files.find(f=>f.path===path)??null});
}

export async function runCodexChat(session,thread,state,config,{mode,team,unattended,review,skill,connectionTool,reviewPermission,post,event,execSessions}) {
  const {turn,controller}=state,signal=controller.signal;
  const tools=[],items=new Map(),agents=new Map();
  const writable=mode!=='readOnly' && !unattended;
  const [limits,extensions]=await Promise.all([deploymentLimits(config,signal),
    writable && session.extensions ? session.extensions.tools(signal) : []]);
  config={...config,reportedLimits:limits};
  if(writable) {
    if(connectionTool)tools.push(connectionTool);
    const ssh=sshLoginTool(sessionSshMessages(thread,turn,session.store.state?.threads?.['super-agent']));
    tools.push(httpTool,{...ssh,description:ssh.description.replace('write_stdin','app_write_stdin')},definitions.find(t=>t.name==='write_stdin'));
    if(session.controlBrowser)tools.push(browserTool(session.controlBrowser));
    tools.push(...extensions);
  }
  if(!unattended && !thread.sideChat)tools.push(definitions.find(t=>t.name==='ask_user'));
  // MCP names already include a distinguishing hash near the start. Keep provider names within 64 characters.
  const toolMap=new Map(tools.map(t=>[('app_'+t.name).slice(0,64),t]));
  const specs=[...toolMap].map(([name,t])=>({...t,name}));
  const publish=(id,fields)=>{
    const item=Object.assign(items.get(id)??{id,status:'running',text:''},fields);
    items.set(id,item);post({...item});return item;
  };
  let approvals=Promise.resolve();
  function approval(item,request) {
    const ask=async()=>{
      signal.throwIfAborted();
      if(unattended || mode==='readOnly' && request.type!=='question')return false;
      if(mode==='full' && request.type!=='question')return true;
      if(reviewPermission && request.type!=='question') {
        const decision=reviewPermission({threadId:thread.id,turnId:turn.id,itemId:item.id,toolName:item.name,browserAction:item.name==='browser' ? request.tool : undefined});
        item.permissionReview=decision;
        if(decision.approved)return true;
      }
      return session.wait(state,item,request,post);
    };
    const next=approvals.then(ask);
    approvals=next.catch(()=>{});return next;
  }
  const respond=async(method,p)=>{
    signal.throwIfAborted();
    if(method==='item/permissions/requestApproval')return {permissions:{},scope:'turn'};
    const id=p.callId??p.itemId;
    if(method==='item/tool/call') {
      const tool=toolMap.get(p.tool);
      if(!tool)throw Error('当前会话未启用此工具');
      const item=publish(id,{type:'tool',name:tool.name,args:p.arguments,label:tool.label});
      const context={cwd:thread.cwd,threadId:thread.id,loginMessages:sessionSshMessages(thread,turn),execSessions,mode,interactive:!unattended,signal,
        approve:request=>approval(item,request),onOutput:delta=>publish(id,{text:item.text+delta}),
        onProcessStatus:processStatus=>{publish(id,{processStatus});session.store.save();}};
      try {
        const value=tool.run ? await tool.run(p.arguments,context) : await execute(tool.name,p.arguments,context);
        return {success:true,contentItems:[{type:'inputText',text:String(value)}]};
      } catch(e){return {success:false,contentItems:[{type:'inputText',text:e.message}]};}
    }
    if(method==='item/commandExecution/requestApproval' || method==='item/fileChange/requestApproval') {
      const command=method.startsWith('item/command');
      const item=items.get(id)??publish(id,{type:'tool',name:command?'exec_command':'edit_file'});
      const request=command?{type:'command',executable:p.command??item.args?.cmd??'shell',args:[],cwd:p.cwd,system:true}:
        {type:'file',name:'edit_file',path:p.grantRoot??item.args?.path??thread.cwd};
      return {decision:await approval(item,request)?'accept':'decline'};
    }
    if(method==='item/tool/requestUserInput') {
      const item=publish(id,{type:'tool',name:'ask_user'}),answers={};
      if(!unattended)for(const q of p.questions)answers[q.id]={answers:[await approval(item,{type:'question',question:q.question})]};
      return {answers};
    }
    throw Error('未支持的 Codex 请求 '+method);
  };
  function notify(method,p) {
    if(method==='child/event') {
      const agent=agents.get(p.threadId)??{id:p.threadId,key:p.threadId,role:'Agent',task:'',startedAt:Date.now(),status:'running',entries:[]};
      agents.set(agent.id,agent);
      const child=p.params;
      if(p.method==='thread/started')agent.role=child.thread.agentNickname??child.thread.agentRole??agent.role;
      if(p.method==='item/completed' && ['agentMessage','commandExecution','fileChange'].includes(child.item.type)) {
        const i=child.item;
        agent.entries.push({type:i.type==='agentMessage'?'assistant':'tool',name:i.type,status:i.status==='failed'?'failed':'completed',
          text:i.text??i.aggregatedOutput??i.changes?.map(c=>c.path).join('\n')??''});
      }
      if(p.method==='turn/completed') {
        agent.status=child.turn.status;agent.finishedAt=Date.now();
      }
      if(agent.spawnItem)publish(agent.spawnItem,{agents:[agent]});
      return;
    }
    if(method==='turn/diff/updated') {recordDiff(thread,turn,p.diff,event);return;}
    if(method==='turn/plan/updated') {turn.plan=p.plan.map(s=>({text:s.step,status:s.status}));event('turn/plan',{steps:turn.plan});return;}
    if(method==='thread/tokenUsage/updated') {
      const {last,modelContextWindow}=p.tokenUsage;
      turn.metrics={...usageMetrics('openai',{input_tokens:last.inputTokens,output_tokens:last.outputTokens,input_tokens_details:{cached_tokens:last.cachedInputTokens}},Date.now()-turn.startedAt,null),
        window:modelContextWindow,reportedLimits:{window:modelContextWindow}};
      event('turn/usage',{metrics:turn.metrics});return;
    }
    if(['item/agentMessage/delta','item/reasoning/summaryTextDelta','item/commandExecution/outputDelta'].includes(method)) {
      const item=items.get(p.itemId);
      if(item){item.text=(item.text+p.delta);event('item/textDelta',{id:item.id,delta:p.delta});
        const saved=turn.items.find(row=>row.id===item.id);if(saved)saved.text=item.text;}
      return;
    }
    if(!['item/started','item/completed'].includes(method))return;
    const i=p.item,finished=method==='item/completed';
    if(i.type==='userMessage')return;
    const fields={status:finished?(['failed','declined'].includes(i.status)||i.success===false?'failed':'completed'):'running'};
    if(finished)fields.finishedAt=Date.now();
    switch(i.type) {
      case 'agentMessage':
        Object.assign(fields,{type:'assistant',text:i.text});
        if(finished && i.text)turn.history.push({kind:'assistant',text:i.text,calls:[]});
        break;
      case 'reasoning':Object.assign(fields,{type:'reasoning',text:(i.summary??[]).join('\n')});break;
      case 'commandExecution':Object.assign(fields,{type:'tool',name:'exec_command',args:{cmd:i.command,workdir:i.cwd},text:i.aggregatedOutput??''});break;
      case 'fileChange':Object.assign(fields,{type:'tool',name:'edit_file',args:{path:i.changes[0]?.path},text:i.changes.map(c=>c.path).join('\n')});break;
      case 'dynamicToolCall':Object.assign(fields,{type:'tool',name:toolMap.get(i.tool)?.name??i.tool,args:i.arguments,text:i.contentItems?.map(c=>c.text).filter(Boolean).join('\n')??''});break;
      case 'collabAgentToolCall': {
        Object.assign(fields,{type:'tool',name:i.tool,label:'子 Agent · '+i.tool,text:JSON.stringify(i.agentsStates??{})});
        for(const id of i.receiverThreadIds??[]) {
          const agent=agents.get(id)??{id,key:id,role:'Agent',task:'',startedAt:Date.now(),status:'running',entries:[]};
          if(i.tool==='spawnAgent'){agent.spawnItem=i.id;agent.task=i.prompt??'';fields.agents=[agent];fields.agentGraph=true;}
          const update=i.agentsStates?.[id];
          if(update){agent.status=({errored:'failed',pendingInit:'queued',shutdown:'completed'})[update.status]??update.status;agent.text=update.message;}
          agents.set(id,agent);
          if(agent.spawnItem && agent.spawnItem!==i.id)publish(agent.spawnItem,{agents:[agent]});
        }
        break;
      }
      case 'contextCompaction':Object.assign(fields,{type:'tool',name:'compact_context',label:'压缩上下文'});break;
      case 'plan':Object.assign(fields,{type:'tool',name:'update_plan',text:i.text});break;
      default:Object.assign(fields,{type:'tool',name:i.type,text:i.tool??''});
    }
    publish(i.id,fields);
    if(finished && fields.type==='tool')session.store.save();
  }
  const developerInstructions='Work in the specified project. Answer in the user’s language. For small data transformations with known inputs and outputs, perform the read, computation, write and verification in one local tool call when no intermediate model decision is needed. Batch independent reads. Use another agent only for substantial independent work. Follow requests for a result-only reply. Verify artifacts before reporting completion.'+
    (review?' Review the current changes read-only and report findings.':'');
  await session.codexRuntime.run({thread,config,mode,team,tools:specs,signal,notify,respond,developerInstructions,
    save:()=>session.store.save(),input:resume=>historyInput(thread,turn,resume,skill)});
  thread.codexThread.after=turn.id;
  turn.status='completed';
}
