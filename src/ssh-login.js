import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../native/ssh-askpass', import.meta.url)).replace('/app.asar/', '/app.asar.unpacked/');
const string = {type:'string'};
const index = {type:'integer',minimum:0};

export function sshMessages(thread, sourceId) {
  const turns = thread?.turns ?? [];
  const last = sourceId ? turns.findIndex(t=>t.id===sourceId) : turns.length-1;
  return turns.slice(0,last+1).filter(t=>!t.heartbeat && !t.assignmentSource && !t.projectStages && !t.assignmentReport && !t.decision && t.items?.[0]?.type==='user')
    .flatMap(t=>[t.items[0].text,...(t.userDecisions ?? []).map(d=>d.answer)])
    .filter(t=>typeof t==='string');
}

// A human may continue a delegated chat directly after its assignment stops.
// Retain the original, bounded credential provenance without exposing other chats.
export function sessionSshMessages(thread, turn, coordinator) {
  if (turn.assignmentSource) return sshMessages(coordinator, turn.assignmentSource);
  const index=thread.turns.indexOf(turn);
  const prior=thread.turns.slice(0,index<0 ? 0 : index).findLast(t=>t.assignmentSource);
  return [...(prior ? sshMessages(coordinator,prior.assignmentSource) : []),...sshMessages(thread,turn.id)];
}

function mentions(text, host) {
  const tokens=text.toLowerCase().match(/[\da-z_.:%-]+/g) ?? [];
  return tokens.some(token=>token===host || token.replace(/:\d+$/,'')===host || token.replace(/:$/,'')===host);
}

function labeledPassword(text) {
  const label=/(?:密码|密碼|口令|\bpassword\b|\bpasswd\b)[ \t]*(?:(?:是|为|為|is\b)[ \t]*)?(?:[:：=][ \t]*)?(?:\r?\n[ \t]*)?(?:`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”|([^\s，。；]+))/gi;
  const matches=[...text.matchAll(label)];
  if (matches.length!==1) return;
  return matches[0].slice(1).find(x=>x!==undefined);
}

export function suppliedPassword(messages, {host, user, message_back, line, start, end}) {
  const target=host.toLowerCase();
  const latest=messages.length-1;
  const matchesTarget=text=>{
    if (!mentions(text,target)) return false;
    const accounts=[...text.matchAll(/([a-z0-9._-]+)@([a-z0-9.:-]+)/gi)]
      .filter(match=>match[2].toLowerCase().replace(/:\d+$/,'')===target);
    return !user || !accounts.length || accounts.some(match=>match[1]===user);
  };
  const bounds=(n,limit)=>Number.isInteger(n) && n>=0 && n<=limit;
  if ([message_back,line,start,end].some(n=>n!==undefined)) {
    if (!bounds(message_back ?? 0,latest) || !bounds(line,65535)) throw Error('密码引用的用户消息或行号无效');
    const position=latest-(message_back ?? 0);
    const source=messages[position];
    if (!matchesTarget(source) && !(position>0 && matchesTarget(messages[position-1]) && !/[a-z0-9-]+\.[a-z0-9-]+/i.test(source))) throw Error('密码引用与 SSH 目标不匹配');
    const value=source.split(/\r?\n/)[line];
    if (value===undefined || !bounds(start ?? 0,value.length) || !bounds(end ?? value.length,value.length) ||
        (end ?? value.length)<=(start ?? 0)) throw Error('密码引用的位置无效');
    return value.slice(start ?? 0,end ?? value.length);
  }
  for (let i=latest;i>=0;i--) {
    const text=messages[i];
    if (!matchesTarget(text)) continue;
    const next=messages[i+1];
    // An adjacent password-only reply can complete the preceding server details.
    if (next && /^(?:密码|密碼|口令|password|passwd)\s*[:：=是为為]/i.test(next.trim()) && next.trim().split(/\s+/).length<=4) {
      const value=labeledPassword(next);
      if (value) return value;
    }
    const value=labeledPassword(text);
    if (value) return value;
    for (const row of text.split(/\r?\n/)) {
      const [address, candidate]=row.trim().split(/\s+/);
      if (address?.toLowerCase()===target && candidate && !/^https?:/i.test(candidate) && !/[\u3400-\u9fff]/u.test(candidate)) return candidate;
    }
  }
  throw Error('请用 line、start、end 引用用户给出的原文密码，message_back=0 是最近一条用户消息。不要把密码写进工具参数。');
}

// Only the askpass invocation for this SSH process gets a private socket. It can
// consume one response. Host-key confirmation and key passphrases use OpenSSH's usual UI.
async function passwordChannel(password, user, host) {
  const dir=await mkdtemp('/tmp/sa-ssh-');
  const path=join(dir,'auth');
  const sockets=new Set();
  const server=createServer(socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    socket.on('error',()=>{});
    socket.setTimeout(3000,()=>socket.destroy());
    let request='';
    socket.on('data',chunk=>{
      request+=chunk.toString();
      if (request.length>2048) return socket.destroy();
      if (!request.includes('\n')) return;
      const prompt=request.trim().toLowerCase();
      if (password!==undefined && prompt===user.toLowerCase()+'@'+host.toLowerCase()+"'s password:") {
        socket.end(password+'\n');
        password=undefined;
      } else socket.end();
    });
  });
  try {
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(path,ok);});
  } catch (error) { await rm(dir,{recursive:true,force:true}); throw error; }
  let closed;
  return {path,close() {
    return closed ??= (async()=>{
      password=undefined;
      for (const socket of sockets) socket.destroy();
      await new Promise(done=>server.close(done));
      await rm(dir,{recursive:true,force:true});
    })();
  }};
}

// A simple direct invocation uses the same authentication path even if the
// model chooses the general command tool instead of ssh_login.
export function directSshLogin(executable, argv) {
  if (!['ssh','/usr/bin/ssh'].includes(executable)) return;
  let user,port,i=0;
  while (argv[i]==='-p' || argv[i]==='-l') {
    const option=argv[i++],value=argv[i++];
    if (!value) return;
    if (option==='-p') port=Number(value);
    else user=value;
  }
  if (argv[i]==='--') i++;
  const match=/^(?:([a-z0-9._-]+)@)?([a-z0-9:][a-z0-9.:%_-]*)$/i.exec(argv[i] ?? '');
  if (!match || !(user || match[1])) return;
  return {host:match[2],user:user || match[1],port,remote:argv.slice(i+1)};
}

export function sshLoginTool(messages) {
  return {
    name:'ssh_login',label:'使用已提供的密码登录 SSH',
    description:'Open an SSH session using the password already supplied by the user. Provide the host. For IP/password-only server requests the default username is root and the default port is 22. Pass any username/port specified by the user. Optional forwards create loopback-only local SSH tunnels to loopback services on that server; open http://127.0.0.1:local_port with the browser and keep this SSH session alive. For unlabelled or ambiguous passwords select the original user message (message_back counts backwards from 0), zero-based line and optional UTF-16 start/end columns. Never pass the password literal. Continue with write_stdin.',
    parameters:{type:'object',additionalProperties:false,required:['host'],properties:{
      host:string,user:string,port:{type:'integer',minimum:1,maximum:65535},message_back:index,line:index,start:index,end:index,
      forwards:{type:'array',maxItems:4,items:{type:'object',additionalProperties:false,required:['local_port','remote_port'],properties:{
        local_port:{type:'integer',minimum:1024,maximum:65535},remote_port:{type:'integer',minimum:1,maximum:65535}}}},
    }},
    async run(args,ctx,remote=[]) {
      const {host,user='root',port,forwards=[]}=args;
      if (typeof host!=='string' || !/^[a-z0-9:][a-z0-9.:%_-]{0,252}$/i.test(host) ||
          typeof user!=='string' || !/^[a-z0-9_][a-z0-9._-]{0,127}$/i.test(user) ||
          (port!==undefined && (!Number.isInteger(port) || port<1 || port>65535))) throw Error('SSH 目标、账号或端口无效');
      if (!Array.isArray(forwards) || forwards.length>4 || forwards.some(f=>!f || Object.keys(f).some(k=>!['local_port','remote_port'].includes(k)) ||
          !Number.isInteger(f.local_port) || f.local_port<1024 || f.local_port>65535 || !Number.isInteger(f.remote_port) || f.remote_port<1 || f.remote_port>65535) ||
          new Set(forwards.map(f=>f.local_port)).size!==forwards.length) throw Error('SSH 隧道端口无效，只允许本机回环到远端回环的端口转发');
      const password=suppliedPassword(messages,args);
      if (!password || /[\r\n\0]/.test(password)) throw Error('需要引用一行有效的登录密码');
      const loginKey=JSON.stringify([host.toLowerCase(),user,port??22,[...forwards].sort((a,b)=>a.local_port-b.local_port),
        createHash('sha256').update(password).digest('hex')]);
      if(!remote.length){
        const pending=[...(ctx.execSessions.sessions?.values()??[])].find(s=>!s.done && !s.sshInputUsed && s.sshLoginKey===loginKey);
        if(pending)return JSON.stringify({status:'running',session_id:pending.id,reused:true,output:'',
          next_action:'This SSH session already exists and has not received command input. Use write_stdin with this session_id to poll authentication or continue the intended work. Do not open another connection.'});
      }
      const argv=['-o','BatchMode=no','-o','NumberOfPasswordPrompts=1','-o','StrictHostKeyChecking=accept-new','-o','PasswordAuthentication=yes',
        '-o','ConnectTimeout=20','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
        ...(forwards.length ? ['-o','ExitOnForwardFailure=yes',...forwards.flatMap(f=>['-L',`127.0.0.1:${f.local_port}:127.0.0.1:${f.remote_port}`])] : []),
        '-o','PreferredAuthentications=publickey,password','-l',user,...(port ? ['-p',String(port)] : []),'--',host,...remote];
      if (!await ctx.approve({type:'command',executable:'/usr/bin/ssh',args:argv,cwd:ctx.cwd,system:true})) throw Error('用户拒绝 SSH 连接');
      ctx.signal.throwIfAborted();
      const channel=await passwordChannel(password,user,host);
      try {
        const result=await ctx.execSessions.start('/usr/bin/ssh',argv,{cwd:ctx.cwd,signal:ctx.signal,tty:true,system:true,
          env:{...process.env,SSH_ASKPASS:helper,SSH_ASKPASS_REQUIRE:'force',SUPER_AGENT_SSH_SOCKET:channel.path},
          onExit:channel.close,cleanup:channel.close,onStatus:ctx.onProcessStatus});
        if(!remote.length){
          try{const id=JSON.parse(result).session_id;const session=ctx.execSessions.sessions?.get(id);if(session)session.sshLoginKey=loginKey;}catch{}
        }
        return result;
      } catch(error) { await channel.close(); throw error; }
    },
  };
}
