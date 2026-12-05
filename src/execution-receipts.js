// Bounded original remote stdout for independent acceptance. Never include
// terminal input, authentication material, shell prompts or arbitrary chat text.
const sensitive=/password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|(?:^|_)hash$/i;
function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (!value || typeof value!=='object') return value;
  return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,
    sensitive.test(key) && typeof item!=='boolean' && item!==null ? '[redacted]' : scrub(item)]));
}
function cleanOutput(output,input) {
  const echo=new Set(String(input??'').replace(/\r/g,'').split('\n').map(s=>s.trim()).filter(Boolean));
  let pem=false;
  return String(output??'').split(/\r?\n/).flatMap(raw=>{
    const line=raw.trim();
    if (/-----BEGIN .*PRIVATE KEY-----/.test(line)) pem=true;
    if (pem) {
      if (/-----END .*PRIVATE KEY-----/.test(line)) pem=false;
      return [];
    }
    if (!line || /[\r\x00\x1b]/.test(raw) || /^[>$#]/.test(line) ||
        /^[\w.-]+@[^\s]+.*[#$](?:\s|$)/.test(line) || echo.has(line)) return [];
    let text=line;
    // Both pure JSON and a labeled JSON response retain non-secret fields.
    const start=text.indexOf('{');
    if (start>=0) {
      try { text=text.slice(0,start)+JSON.stringify(scrub(JSON.parse(text.slice(start)))); } catch {}
    }
    text=text
      .replace(/\$(?:argon2(?:id|i|d)|2[aby])\$[^\s"']+/g,'[redacted]')
      .replace(/\b(?:Bearer|Basic)\s+[^\s"']+/gi,'[redacted]')
      .replace(/\b(?:sk|sess)-[A-Za-z0-9_-]+/g,'[redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,'[redacted]')
      .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g,'$1[redacted]@')
      .replace(/([?&](?:token|key|secret|password|api_key)=)[^&\s]+/gi,'$1[redacted]');
    // Drop opaque labeled secrets, including non-JSON responses and headers.
    if (/(?:password|passwd|secret|token|api[_-]?key|authorization|set-cookie|cookie|hash)["']?\s*[:=]\s*(?!["']?\[redacted\])\S/i.test(text)) return [];
    return [text];
  }).join('\n').slice(-24000);
}

export function executionReceipts(turn) {
  const hosts=new Map(),receipts=[];
  for (const item of turn?.items??[]) {
    if (item.type!=='tool' || !['completed','failed'].includes(item.status)) continue;
    let result;
    try {result=JSON.parse(item.text);} catch {continue;}
    if (item.name==='ssh_login' && item.status==='completed' && result.session_id) hosts.set(result.session_id,item.args?.host);
    if (item.name!=='write_stdin' || !hosts.has(item.args?.session_id) || typeof result.output!=='string') continue;
    const output=cleanOutput(result.output,item.args.chars);
    if (!output) continue;
    receipts.push({itemId:item.id,tool:item.name,at:item.finishedAt,host:hosts.get(item.args.session_id),
      status:result.status,exitCode:result.exit_code,output});
  }
  return receipts.slice(-40);
}

export function reviewExecutionReceipts(thread,turn) {
  const index=thread.turns.indexOf(turn);
  const request=String(turn.items?.[0]?.text??'');
  // Only an explicitly referenced prior turn in this same chat can supply
  // historical receipts. Their original identity and time remain visible.
  const prior=thread.turns.slice(0,Math.max(0,index)).filter(t=>
    t.id===turn.resumeTurnId || request.includes(t.id)).slice(-3);
  return [...prior,turn].flatMap(t=>executionReceipts(t).map(r=>({...r,sourceTurnId:t.id})));
}
