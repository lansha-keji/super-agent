import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {sshLoginTool,sshMessages,sessionSshMessages,suppliedPassword} from '../src/ssh-login.js';
import {execute} from '../src/tools.js';
import {Session} from '../src/session.js';
import {ExecSessions} from '../src/exec-sessions.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const host='fixture.example',user='operator',secret='example-!$42';
test('a direct worker continuation retains only its originating SSH credential scope',()=>{
  const row=(id,text,extra={})=>({id,items:[{type:'user',text}],...extra});
  const parent={turns:[row('auth',host+' '+secret),row('source','部署'),row('later','other.example private')]};
  const current=row('continue','继续');
  const worker={turns:[row('job','执行',{assignmentSource:'source'}),current]};
  const messages=sessionSshMessages(worker,current,parent);
  assert.equal(suppliedPassword(messages,{host}),secret);
  assert.ok(!messages.some(t=>t.includes('private')));
  assert.deepEqual(sessionSshMessages({turns:[current]},current,parent),['继续']);
  assert.deepEqual(sessionSshMessages(worker,{assignmentSource:'missing'},parent),[]);
});
test('delegated SSH resolves only original user messages through the source turn',()=>{
  const row=(id,text,extra={})=>({id,items:[{type:'user',text}],...extra});
  const rows=[row('initial',host+' '+secret+' 连接该服务器'),row('report',host+' fake',{assignmentReport:'other'}),row('dispatch','开始部署'),row('later',host+' another')];
  const messages=sshMessages({turns:rows},'dispatch');
  assert.deepEqual(messages,[rows[0].items[0].text,'开始部署']);
  assert.equal(suppliedPassword(messages,{host}),secret);
  assert.deepEqual(sshMessages({turns:rows},'missing'),[]);
  assert.throws(()=>suppliedPassword(messages,{host:'other.example',message_back:1,line:0}));
  assert.equal(suppliedPassword([host,'密码是 “test with spaces”'],{host}),'test with spaces');
});

test('automatic SSH secret is supplied once only to the matching OpenSSH prompt',async()=>{
  const messages=[host+' '+secret+' 部署'];
  const run=promisify(execFile);
  const result=await sshLoginTool(messages).run({host,user},{
    cwd:process.cwd(),approve:async()=>true,signal:new AbortController().signal,
    execSessions:{async start(file,argv,options){
      assert.equal(file,'/usr/bin/ssh');
      assert.ok(argv.includes('ServerAliveInterval=15'));
      assert.ok(argv.includes('ServerAliveCountMax=3'));
      assert.ok(argv.includes('ConnectTimeout=20'));
      assert.ok(!JSON.stringify([argv,options.env]).includes(secret));
      const ask=prompt=>run(options.env.SSH_ASKPASS,[prompt],{env:options.env,timeout:2000}).then(r=>r.stdout.trimEnd());
      try {
        assert.equal(await ask("other@fixture.example's password: "),'');
        assert.equal(await ask("operator@fixture.example's password: "),secret);
        assert.equal(await ask("operator@fixture.example's password: "),'');
      } finally {await options.cleanup();}
      return 'authenticated';
    }},
  });
  assert.equal(result,'authenticated');
});

test('ordinary SSH terminal entry points use the supplied login channel',async()=>{
  for(const [tool,args] of [
    ['run_command',{executable:'ssh',args:['-p','2202',user+'@'+host,'hostname']}],
    ['exec_command',{cmd:'ssh -p 2202 '+user+'@'+host+' hostname',tty:true}],
  ]) {
    const ctx={cwd:process.cwd(),interactive:true,mode:'full',loginMessages:[host+' '+secret],
      approve:async()=>true,signal:new AbortController().signal,execSessions:{async start(file,argv,options){
        assert.equal(file,'/usr/bin/ssh');assert.ok(options.env.SUPER_AGENT_SSH_SOCKET);
        assert.deepEqual(argv.slice(-5),['-p','2202','--',host,'hostname']);
        await options.cleanup();return 'receipt';
      }}};
    assert.equal(await execute(tool,args,ctx),'receipt');
  }
});

test('protected SSH tunnels bind only loopback and reject malformed or duplicate port requests',async()=>{
  const tool=sshLoginTool([host+' '+secret]);let approvals=0;
  const context={cwd:process.cwd(),signal:new AbortController().signal,approve:async()=>{approvals++;return true;},
    execSessions:{async start(_file,argv,options){
      assert.ok(argv.includes('ExitOnForwardFailure=yes'));
      assert.ok(argv.includes('127.0.0.1:18080:127.0.0.1:8080'));
      assert.ok(!JSON.stringify(argv).includes(secret));
      await options.cleanup();return 'tunnel';
    }}};
  assert.equal(await tool.run({host,forwards:[{local_port:18080,remote_port:8080}]},context),'tunnel');
  for(const forwards of [[{local_port:80,remote_port:8080}],[{local_port:18080,remote_port:8080,bind:'0.0.0.0'}],
    [{local_port:18080,remote_port:8080},{local_port:18080,remote_port:3000}]]) {
    await assert.rejects(tool.run({host,forwards},context),/隧道端口无效/);
  }
  assert.equal(approvals,1);
});

test('a remote deployment exceeds 24 rounds without replaying login and still requires review',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'sa-remote-budget-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[]}));
  let logins=0,operations=0,reviews=0;
  t.mock.method(ExecSessions.prototype,'start',async(_file,_args,options)=>{
    logins++;await options.cleanup();return JSON.stringify({status:'running',session_id:'remote',output:''});
  });
  t.mock.method(ExecSessions.prototype,'interact',async()=>JSON.stringify({status:'running',session_id:'remote',output:'verified operation '+(++operations)}));
  const worker={id:'worker',cwd,title:'deploy',turns:[]};
  const source={id:'source',items:[{type:'user',text:host+' '+secret}]};
  const store={state:{threads:{worker,'super-agent':{turns:[source]}}},save(){}};
  const done=Promise.withResolvers();
  const session=new Session(store,(name,p)=>{if(name==='turn/completed')done.resolve(p);});
  let steps=0;
  session.sampleTurn=async()=>{
    const step=steps++;
    if(step===34)return {kind:'assistant',text:'部署完成，提交核验',calls:[]};
    return {kind:'assistant',text:'',calls:[{id:'step-'+step,name:step?'write_stdin':'ssh_login',
      arguments:JSON.stringify(step?{session_id:'remote',chars:'verify\n'}:{host})}]};
  };
  session.start(worker,'部署并验收',null,{provider:'compatible',baseUrl:'http://localhost/v1',model:'fixture',auth:'none'},
    {assignmentSource:'source',dispatchMode:'full',projectStages:[{name:'部署',seconds:900,risk:'中断'}],
      criteria:[{kind:'test',expect:'完成全部步骤'}],assessDelivery:async()=>{
        reviews++;assert.equal(operations,33);return{status:'pass',summary:'verified',checks:[],evidence:[]};
      }});
  const result=await done.promise;
  assert.equal(result.status,'completed',result.error);
  assert.equal(logins,1);assert.equal(reviews,1);
  assert.equal(worker.turns[0].items.filter(i=>i.name==='continue_development').length,1);
  assert.equal(worker.turns[0].acceptance.phase,'passed');
});

test('repeated login reuses the unused live SSH connection without losing pending output',async()=>{
  const tool=sshLoginTool([host+' '+secret]);let starts=0;
  const sessions=new Map();
  const ctx={cwd:process.cwd(),signal:new AbortController().signal,approve:async()=>true,
    execSessions:{sessions,async start(_file,_args,options){
      const id='ssh-'+(++starts);sessions.set(id,{id,done:false,buffer:'pending banner'});
      await options.cleanup();return JSON.stringify({status:'running',session_id:id,output:''});
    }}};
  const first=JSON.parse(await tool.run({host},ctx));
  const reused=JSON.parse(await tool.run({host,port:22},ctx));
  assert.equal(starts,1);assert.equal(reused.session_id,first.session_id);assert.equal(reused.reused,true);
  assert.equal(sessions.get(first.session_id).buffer,'pending banner');
  assert.match(reused.next_action,/write_stdin/);
  sessions.get(first.session_id).sshInputUsed=true;
  assert.notEqual(JSON.parse(await tool.run({host},ctx)).session_id,first.session_id);
  sessions.get('ssh-2').done=true;
  assert.equal(JSON.parse(await tool.run({host},ctx)).session_id,'ssh-3');
  assert.equal(JSON.parse(await tool.run({host,forwards:[{local_port:18080,remote_port:8080}]},ctx)).session_id,'ssh-4');
});
