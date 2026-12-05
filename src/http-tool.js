export const httpTool = {
  name:'http_request',label:'调用 HTTP 接口',
  description:'Call an HTTP(S) API and inspect its actual status, headers and response body. Redirects are returned for inspection. Prefer configured MCP connectors for credentials.',
  parameters:{type:'object',additionalProperties:false,required:['url'],properties:{
    url:{type:'string'},method:{type:'string',enum:['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']},
    headers:{type:'object',additionalProperties:{type:'string'}},body:{type:'string'},
  }},
  async run({url,method='GET',headers={},body},ctx) {
    const target=new URL(url);
    if (!['https:','http:'].includes(target.protocol) || target.username || target.password) throw Error('需要 HTTP 或 HTTPS 接口地址');
    if (!await ctx.approve({type:'mcp',server:'HTTP',tool:method,input:{url:target.href,headers:Object.keys(headers),body}})) throw Error('用户拒绝 HTTP 调用');
    const signal=AbortSignal.any([ctx.signal,AbortSignal.timeout(45000)]);
    const response=await fetch(target,{method,headers,body,signal,redirect:'manual'});
    const reader=response.body?.getReader();
    const chunks=[];
    let size=0, truncated=false;
    try {
      while (reader) {
        const {done,value}=await reader.read();
        if (done) break;
        const room=20000-size;
        chunks.push(value.subarray(0,room));
        size+=Math.min(room,value.length);
        if (value.length>room) { truncated=true; break; }
      }
    } finally { if (reader) await reader.cancel(); }
    return JSON.stringify({status:response.status,ok:response.ok,url:response.url,
      headers:Object.fromEntries([...response.headers].filter(([key])=>['content-type','location','retry-after','etag'].includes(key))),
      body:Buffer.concat(chunks).toString('utf8'),truncated});
  },
};
