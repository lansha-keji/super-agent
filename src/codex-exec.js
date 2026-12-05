import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {StringDecoder} from 'node:string_decoder';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

// Protocol of OpenAI Codex exec-server rust-v0.151.0. Each transport owns
// exactly one child. Closing it cannot affect another chat or process.
export function codexBinary() {
  if (import.meta.url.includes('/app.asar/')) return fileURLToPath(new URL('../native/codex',import.meta.url)).replace('/app.asar/','/app.asar.unpacked/');
  const arch=process.arch==='arm64'?'aarch64':'x86_64';
  const target=arch+(process.platform==='darwin'?'-apple-darwin':'-unknown-linux-musl');
  const require=createRequire(import.meta.url);
  const name='@openai/codex-'+process.platform+'-'+process.arch;
  const root=dirname(createRequire(require.resolve('@openai/codex/package.json')).resolve(name+'/package.json'));
  return join(root,'vendor',target,'bin','codex');
}

export async function codexProcess({id,file,args,cwd,env,tty,signal,output,finish,spawnServer=()=>spawn(codexBinary(),['exec-server','--listen','stdio'],{stdio:['pipe','pipe','ignore']})}) {
  signal.throwIfAborted();
  const proc=spawnServer();
  const lines=createInterface({input:proc.stdout});
  const pending=new Map(), decoders=new Map();
  let seq=0, exited=false,closed=false;
  const send=message=>proc.stdin.write(JSON.stringify(message)+'\n');
  const request=(method,params)=>{
    if (closed) return Promise.reject(Error('Codex 终端服务已关闭'));
    const id=++seq, response=Promise.withResolvers();
    pending.set(id,{...response,method});send({id,method,params});
    return response.promise;
  };
  function stop(error) {
    if (closed) return;
    closed=true;
    signal.removeEventListener('abort',abort);
    for (const response of pending.values()) response.reject(error);
    pending.clear();
    for (const decoder of decoders.values()) output(decoder.end());
    if (!exited) finish(null,null,error.message);
    proc.stdin.end();
  }
  function abort() {
    void request('process/terminate',{processId:id}).catch(()=>{});
    proc.stdin.end();
  }
  proc.once('error',stop);
  proc.stdin.on('error',stop);
  proc.once('close',()=>stop(Error('Codex 终端服务已关闭')));
  lines.on('line',line=>{
    let msg;
    try { msg=JSON.parse(line); } catch { stop(Error('Codex 终端返回无效数据')); return; }
    if (pending.has(msg.id)) {
      const response=pending.get(msg.id);pending.delete(msg.id);
      if (msg.error) response.reject(Error(msg.error.message)); else response.resolve(msg.result);
      return;
    }
    const p=msg.params;
    if (p?.processId!==id) return;
    if (msg.method==='process/output') {
      if (!decoders.has(p.stream)) decoders.set(p.stream,new StringDecoder('utf8'));
      output(decoders.get(p.stream).write(Buffer.from(p.chunk,'base64')));
    }
    if (msg.method==='process/exited') {
      for (const decoder of decoders.values()) output(decoder.end());
      decoders.clear();
      exited=true;finish(p.exitCode,null);
      // A fast process can exit after consuming stdin but before the RPC ack.
      // Let the session read the authoritative exit code/output instead of
      // replacing it with a synthetic transport error or replaying the input.
      for (const [requestId,response] of pending) {
        if (['process/start','process/write'].includes(response.method)) {
          pending.delete(requestId);response.resolve({});
        }
      }
      stop(Error('进程已退出'));
    }
  });
  signal.addEventListener('abort',abort,{once:true});
  try {
    await request('initialize',{clientName:'super-agent'});
    send({method:'initialized',params:{}});
    await request('process/start',{processId:id,argv:[file,...args],cwd:pathToFileURL(cwd).href,env,tty,pipeStdin:false,arg0:null});
    return {kill:abort,write:data=>request('process/write',{processId:id,writeId:randomUUID(),chunk:Buffer.from(data).toString('base64')})};
  } catch(error) {stop(error);throw error;}
}
