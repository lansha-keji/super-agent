// Pair deletions and insertions inside each edit block. Context rows keep both coordinates.
export function reviewRows(patch) {
  const rows=[];
  let oldNo,newNo,lastNew=0;
  let before=[],after=[];
  function flush() {
    const count=Math.max(before.length,after.length);
    for(let i=0;i<count;i++) rows.push({before:before[i],after:after[i]});
    before=[];after=[];
  }
  for (const line of (patch ?? '').split('\n')) {
    const header=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      flush();
      oldNo=Number(header[1]);newNo=Number(header[2]);
      const gap=newNo-lastNew-1;
      if (gap>0) rows.push({gap});
    } else if (line.startsWith('…')) {
      flush();rows.push({note:line});
    } else if (oldNo!==undefined) {
      const text=line.slice(1);
      if (line.startsWith('-')) before.push({number:oldNo++,text,style:'removed'});
      if (line.startsWith('+')) after.push({number:newNo++,text,style:'added'});
      if (line.startsWith(' ')) {
        flush();
        rows.push({before:{number:oldNo++,text},after:{number:newNo++,text}});
      }
    }
    if(newNo!==undefined) lastNew=newNo-1;
  }
  flush();
  return rows;
}
