import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pythonCommand, toolPath} from '../src/tool-runtime.js';
import {Extensions} from '../src/extensions.js';

test('macOS tool resolution skips Apple Python and preserves explicitly configured runtimes', {skip:process.platform!=='darwin'},t=>{
  const dir=mkdtempSync(join(tmpdir(),'sa-python-path-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  symlinkSync('/usr/bin/python3',join(dir,'python3'));
  assert.throws(()=>pythonCommand('python3',dir+':/usr/bin'),/运行时/);
  const local=join(dir,'python');
  writeFileSync(local,'#!/bin/sh\nexit 0\n',{mode:0o755});
  assert.equal(pythonCommand('python',toolPath(dir+':/usr/bin')),local);
  assert.equal(pythonCommand(local,'/usr/bin'),local);
});

test('an explicitly configured system Python MCP server handshakes with an independent interpreter', {skip:process.platform!=='darwin'},async t=>{
  const server={id:'fixture',type:'stdio',name:'fixture',enabled:true,command:'/usr/bin/python3',args:['-u','-c',`
import json,sys
for line in sys.stdin:
    msg=json.loads(line)
    if 'id' not in msg: continue
    if msg['method']=='initialize':
        result={'protocolVersion':msg['params']['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'fixture','version':'1'}}
    else:
        result={'tools':[{'name':'runtime','description':sys.executable,'inputSchema':{'type':'object'}}]}
    print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':result}),flush=True)
`]};
  const ext=new Extensions({state:{plugins:[],mcp:[server]}},{readSecret:()=>''});
  t.after(()=>ext.stop());
  const {tools}=await ext.inspect('fixture');
  assert.equal(tools[0].name,'runtime');
  assert.notEqual(tools[0].description,'/usr/bin/python3');
});
