import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {Extensions} from '../src/extensions.js';
import {httpTool} from '../src/http-tool.js';

test('HTTP tool sends one authorized request and preserves error status and redirects',async t=>{
  let calls=0;
  const server=createServer(async(req,res)=>{
    calls++;
    if(req.url==='/redirect'){res.writeHead(307,{location:'/other'});res.end();return;}
    let body=''; for await (const chunk of req) body+=chunk;
    res.writeHead(422);res.end(body);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port,ctx={signal:AbortSignal.timeout(5000),approve:async()=>true};
  await assert.rejects(httpTool.run({url},{...ctx,approve:async()=>false}),/拒绝/);
  const result=JSON.parse(await httpTool.run({url,method:'POST',body:'check'},ctx));
  assert.equal(result.status,422);assert.equal(result.body,'check');
  assert.equal(JSON.parse(await httpTool.run({url:url+'/redirect'},ctx)).status,307);assert.equal(calls,2);
});

test('discover and invoke a real stdio MCP and read its resource',async t=>{
  const require=createRequire(import.meta.url);
  const url=name=>JSON.stringify(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/'+name)).href);
  const source=`
    import {Server} from ${url('server/index.js')};
    import {StdioServerTransport} from ${url('server/stdio.js')};
    import {ListToolsRequestSchema,CallToolRequestSchema,ListResourcesRequestSchema,ReadResourceRequestSchema} from ${url('types.js')};
    const s=new Server({name:'fixture',version:'1'},{capabilities:{tools:{},resources:{}}});
    s.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'echo',inputSchema:{type:'object',properties:{}}}]}));
    s.setRequestHandler(CallToolRequestSchema,async req=>({content:[{type:'text',text:req.params.arguments.value}]}));
    s.setRequestHandler(ListResourcesRequestSchema,async()=>({resources:[{name:'doc',uri:'fixture://docs'}]}));
    s.setRequestHandler(ReadResourceRequestSchema,async()=>({contents:[{uri:'fixture://docs',text:'resource verified'}]}));
    await s.connect(new StdioServerTransport());
  `;
  const server={id:'fixture',name:'local',command:process.execPath,args:['--input-type=module','-e',source],enabled:true};
  const extensions=new Extensions({state:{mcp:[server],plugins:[]}},{readSecret:()=>''});
  t.after(()=>extensions.stop());
  const ctx={approve:async()=>true,signal:AbortSignal.timeout(10000)};
  const tools=await extensions.tools(ctx.signal);
  const run=(name,args)=>tools.find(t=>t.name===name).run(args,ctx);
  assert.equal(JSON.parse(await run('list_mcp_tools',{}))[0].id,server.id);
  assert.equal(JSON.parse(await run('list_mcp_tools',{server:server.id})).tools[0].name,'echo');
  assert.equal(await run('call_mcp_tool',{server:server.id,name:'echo',arguments:{value:'OK'}}),'OK');
  assert.equal(JSON.parse(await run('list_mcp_resources',{server:server.id})).resources[0].uri,'fixture://docs');
  assert.equal(JSON.parse(await run('read_mcp_resource',{server:server.id,uri:'fixture://docs'}))[0].text,'resource verified');
});
