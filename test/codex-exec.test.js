import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {codexProcess} from '../src/codex-exec.js';

for(const early of ['process/write','process/start'])test('terminal exit before '+early+' acknowledgement retains the actual result',async()=>{
  const proc=new EventEmitter();proc.stdout=new PassThrough();
  let writes=0,exits=[],output='';
  const send=value=>proc.stdout.write(JSON.stringify(value)+'\n');
  proc.stdin=new Writable({write(chunk,_encoding,done){
    const message=JSON.parse(chunk.toString());
    if(message.method==='process/write')writes++;
    if(message.method===early){
      send({method:'process/output',params:{processId:'p',stream:'stdout',chunk:Buffer.from('accepted:blue').toString('base64')}});
      send({method:'process/exited',params:{processId:'p',exitCode:early==='process/write'?0:17}});
      // A late ack must not cause a second completion or reject a completed write.
      send({id:message.id,result:{}});
    }else if(message.id)send({id:message.id,result:{}});
    done();
  }});
  const handle=await codexProcess({id:'p',file:'zsh',args:[],cwd:'/tmp',tty:true,
    signal:new AbortController().signal,spawnServer:()=>proc,output:text=>{output+=text;},finish:(...args)=>exits.push(args)});
  if(early==='process/write')await handle.write('blue\n');
  assert.equal(writes,early==='process/write'?1:0);
  assert.equal(output,'accepted:blue');
  assert.deepEqual(exits,[[early==='process/write'?0:17,null]]);
  proc.stdout.end();
});
