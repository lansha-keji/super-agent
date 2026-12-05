// Extract observable service facts from one worker turn, including older saved turns.
// Keep request credentials, terminal input, response bodies and form values out of review.
function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}
function endpoint(address) {
  try {
    const url=new URL(address);
    if (['http:','https:'].includes(url.protocol)) return url.origin+url.pathname;
  } catch {}
}
function httpObservation(item,result) {
  const url=endpoint(result?.url ?? item.args?.url);
  if (!url || !['GET','HEAD'].includes(item.args?.method ?? 'GET')) return;
  if (item.status==='failed') return {url,outcome:'request failed'};
  if (!Number.isInteger(result?.status)) return;
  const body=parse(result.body);
  const fields={};
  for (const source of [body,body?.data]) {
    if (!source || typeof source!=='object') continue;
    for (const key of ['success','setup','initialized','healthy','running']) {
      if (typeof source[key]==='boolean') fields[key]=source[key];
    }
    if (typeof source.version==='string' && /^[\w.+-]{1,64}$/.test(source.version)) fields.version=source.version;
  }
  return {url,httpStatus:result.status,...fields};
}

// Reviewers need remote receipts, but must not receive terminal input or arbitrary
// response bodies. Extract narrowly typed facts, with line numbers for provenance.
function applicationFields(object) {
  const fields={};
  if (!object || Array.isArray(object) || typeof object!=='object') return fields;
  for (const source of [object,object.data]) {
    if (!source || typeof source!=='object') continue;
    for (const key of ['success','setup','initialized','healthy','running','required','registration_enabled','payment_enabled','purchase_subscription_enabled','password_reset_enabled']) {
      if (typeof source[key]==='boolean') fields[key]=source[key];
    }
    if (['ok','healthy','unhealthy','running','exited'].includes(source.status)) fields.status=source.status;
    if (['admin','root','user'].includes(source.role)) fields.role=source.role;
    if (typeof source.version==='string' && /^v?[\d.]+(?:-[\w.]+)?$/.test(source.version) && source.version.length<=64) fields.version=source.version;
    if (Number.isSafeInteger(source.total) && source.total>=0) fields.total=source.total;
  }
  return fields;
}
function terminalFacts(item, result) {
  const echoed=new Set(String(item.args?.chars ?? '').split(/\r?\n/).map(s=>s.trim()));
  const facts=[];
  for (const [index, raw] of String(result?.output ?? '').split(/\r?\n/).entries()) {
    const line=raw.trim();
    if (!line || raw.includes('\x1b') || echoed.has(line) || /^[#>$]/.test(line) || /[\r\x00]/.test(raw)) continue;
    let match, fact;
    if ((match=/^(\/[\w.-]+) running=(true|false) health=(healthy|unhealthy|starting|) restart=(no|always|on-failure|unless-stopped)$/i.exec(line))) {
      fact={container:match[1],running:match[2].toLowerCase()==='true',health:match[3],restart:match[4]};
    } else if ((match=/^(\/[\w/.-]+)(?:\?\S*)? (?:HTTP )?([1-5]\d\d) (?:code )?(-?\d{1,6}|None|null)(?: (\{.*\}))?$/.exec(line))) {
      fact={path:match[1],httpStatus:Number(match[2]),
        ...(!['None','null'].includes(match[3]) && {code:Number(match[3])}),...applicationFields(parse(match[4]))};
    } else if ((match=/^role (admin|root|user)$/i.exec(line))) {
      fact={role:match[1].toLowerCase()};
    } else if ((match=/^required (true|false) version (v[\d.]{1,32})$/i.exec(line))) {
      fact={required:match[1].toLowerCase()==='true',version:match[2]};
    } else if ((match=/^([0-7]{3,4}) (\/[\w./-]{1,512})$/.exec(line))) {
      fact={mode:match[1],path:match[2]};
    } else if ((match=/^(\/[\w.-]+) (?:ref=)?((?:[\w./:-]+@)?sha256:[a-f0-9]{64})((?:\s+(?:running=(?:true|false)|(?:health=)?(?:healthy|unhealthy|starting)|restart=(?:no|always|on-failure|unless-stopped)))*)\s+ports=(\{.*\})(.*)$/.exec(line))) {
      const source=parse(match[4]);
      if (source && typeof source==='object' && !Array.isArray(source)) {
        const ports={};
        for (const [port,bindings] of Object.entries(source).slice(0,32)) {
          if (!/^\d{1,5}\/(?:tcp|udp)$/.test(port)) continue;
          if (bindings===null) ports[port]=null;
          else if (Array.isArray(bindings)) ports[port]=bindings.slice(0,8).filter(b=>
            /^[\da-f:.]{1,45}$/i.test(b?.HostIp) && /^\d{1,5}$/.test(b?.HostPort))
            .map(b=>({host:b.HostIp,port:b.HostPort}));
        }
        const mounts=match[5].trim().replace(/^mounts=/,'').split(/\s+/).filter(p=>/^\/[\w./-]+:\/[\w./-]+$/.test(p)).slice(0,32);
        fact={container:match[1],image:match[2],ports,mounts};
        const running=/\brunning=(true|false)\b/.exec(match[3]);
        const health=/\b(healthy|unhealthy|starting)\b/.exec(match[3]);
        const restart=/\brestart=(no|always|on-failure|unless-stopped)\b/.exec(match[3]);
        if (running) fact.running=running[1]==='true';
        if (health) fact.health=health[1];
        if (restart) fact.restart=restart[1];
      }
    } else {
      const object=parse(line.startsWith('settings ')?line.slice(9):line);
      const fields=applicationFields(object);
      if (Object.keys(fields).length) fact=fields;
    }
    if (fact) facts.push({line:index+1,...fact});
  }
  return facts.slice(-40);
}
export function serviceObservations(turn) {
  const observations=[];
  const sshHosts=new Map();
  for (const item of turn?.items ?? []) {
    if (item.type!=='tool' || !['completed','failed'].includes(item.status) ||
        !['http_request','browser','ssh_login','write_stdin'].includes(item.name)) continue;
    const result=parse(item.text);
    let facts;
    if (item.name==='ssh_login' && result?.session_id && item.status==='completed') {
      sshHosts.set(result.session_id,item.args?.host);
    } else if (item.name==='http_request') {
      facts=httpObservation(item,result);
    } else if (item.name==='browser') {
      const url=endpoint(result?.address ?? item.args?.address);
      if (!url) continue;
      if (item.status==='failed') facts={url,outcome:'browser action failed'};
      else if (Array.isArray(result?.controls)) {
        facts={url,title:String(result.title ?? '').slice(0,100),controls:result.controls.slice(0,30).map(c=>({
          tag:c.tag,name:String(c.name || c.id || c.label || '').slice(0,60),
        }))};
      } else if (result?.path) facts={url,screenshot:result.path};
    } else if (item.name==='write_stdin' && sshHosts.has(item.args?.session_id)) {
      // Only retain structured state fields in output lines. Shell prompts and echoed commands are excluded.
      const output=result?.output ?? '';
      const fields=output.split(/\r?\n/).filter(line=>/^(Running|Status|RestartPolicy)=/i.test(line))
        .flatMap(line=>line.match(/\b(?:Running=(?:true|false)|Status=(?:running|paused|exited|dead|restarting|created)|RestartPolicy=(?:no|always|on-failure|unless-stopped))\b/gi) ?? []);
      const checks=terminalFacts(item,result);
      if (fields.length || checks.length) facts={host:sshHosts.get(item.args.session_id),
        ...(fields.length && {containerState:fields.slice(-12)}),...(checks.length && {checks}),
        ...(Number.isInteger(result?.exit_code) && {exitCode:result.exit_code})};
    }
    if (facts) observations.push({tool:item.name,itemId:item.id,at:item.finishedAt,...facts});
  }
  return observations.slice(-32);
}

// An interrupted live deployment with an unresolved probe and no final handoff
// needs fresh worker evidence. Offline filesystem inspection cannot supply it.
export function pendingDeploymentCheck(request,turn) {
  if (turn?.status!=='interrupted' || !/部署|\bdeploy(?:ment|ing)?\b/i.test(request) ||
      turn.items.some(i=>i.type==='assistant' && i.text?.trim() || ['write_file','edit_file'].includes(i.name) && i.status==='completed') || turn.acceptance?.rounds?.length) return;
  const records=serviceObservations(turn);
  const latest=new Map();
  for (const check of records.filter(r=>r.tool==='http_request')) latest.set(check.url,check);
  const lastRequest=records.findLast(r=>r.tool==='http_request');
  if (lastRequest?.outcome!=='request failed') return;
  const path=new URL(lastRequest.url).pathname;
  if (path!=='/' && !/\/(?:healthz?|readyz?|status)\/?$/i.test(path)) return;
  if (records.slice(records.indexOf(lastRequest)+1).some(r=>r.tool==='browser' &&
      r.url===lastRequest.url && (r.controls?.length || r.screenshot))) return;
  const facts=[...latest.values()].filter(r=>r.httpStatus && (r.version || r.healthy!==undefined ||
    r.success!==undefined || /\/(?:health[z]?|status)\/?$/i.test(new URL(r.url).pathname))).slice(-5);
  const lines=facts.map(r=>r.url+' 返回 HTTP '+r.httpStatus+(r.version?'，版本 '+r.version:''));
  lines.push(lastRequest.url+' 请求失败，仍待核验');
  return '执行中断时已记录以下检查。\n'+lines.map(line=>'· '+line).join('\n');
}
