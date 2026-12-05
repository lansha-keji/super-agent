// Run one real three-chat batch against the model selected in the desktop app.
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {CodexRuntime} from '../src/codex-runtime.js';
import {createService} from '../src/service.js';
import {localSecrets} from '../src/local-secrets.js';
import {Store} from '../src/store.js';

const mode=process.argv[2];
if (!['legacy','codex'].includes(mode)) throw Error('Usage: node benchmarks/ordinary-chats.mjs legacy|codex');
const profile=join(homedir(),'Library/Application Support/Super Agent');
const {modelSettings}=JSON.parse(await readFile(join(profile,'state.json'),'utf8'));
const directory=await mkdtemp(join(tmpdir(),'ordinary-chats-'));
const waiting=new Map();
const stop=AbortSignal.timeout(300_000);
let app;
try {
  const store=new Store(directory);
  store.state.modelSettings=modelSettings;
  store.save();
  const codexRuntime=mode==='codex' ? new CodexRuntime(join(directory,'runtime')) : undefined;
  app=createService({directory,codexRuntime,readSecret:localSecrets(profile).readSecret,emit(method,payload){
    if (method==='turn/completed') waiting.get(payload.threadId)?.(payload);
  }});
  const start=performance.now();
  const results=await Promise.all([[11,17,5],[19,3,7],[23,5,13]].map(async numbers=>{
    const {id,cwd}=await app.request('thread/start',{mode:'full'});
    await writeFile(join(cwd,'data.json'),JSON.stringify(numbers));
    const completion=Promise.withResolvers();
    waiting.set(id,completion.resolve);
    const abort=()=>completion.reject(stop.reason);
    stop.addEventListener('abort',abort,{once:true});
    try {
      stop.throwIfAborted();
      await app.request('turn/start',{id,text:'读取本目录 data.json，把数组的和作为十进制整数写入 result.txt，只回复该整数。',team:false});
      const turn=await completion.promise;
      assert.equal(turn.status,'completed',turn.error);
      const answer=(await readFile(join(cwd,'result.txt'),'utf8')).trim();
      assert.equal(answer,String(numbers.reduce((a,b)=>a+b)));
      return Number(answer);
    } finally {
      waiting.delete(id);
      stop.removeEventListener('abort',abort);
    }
  }));
  console.log(JSON.stringify({mode,model:modelSettings.defaultSelection.model,elapsedMs:Math.round(performance.now()-start),results,servers:codexRuntime?.servers.size??0}));
} finally {
  app?.stop();
  await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:150});
}
