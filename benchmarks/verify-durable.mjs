import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync, writeFileSync, appendFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';

const [project,work] = process.argv.slice(2);
mkdirSync(work);
const data = join(work,'db');
mkdirSync(data);
const snapshot = join(data,'snapshot.json'), journal = join(data,'journal.ndjson');
writeFileSync(snapshot,readFileSync(join(project,'v1-example.json')));
async function send(command,expectError=false) {
  const child=spawn(process.execPath,['--permission','--allow-fs-read='+project,'--allow-fs-read='+work,
    '--allow-fs-write='+data,join(project,'cli.mjs'),data],{cwd:project,timeout:6000,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.on('data',chunk=>{stdout+=chunk;});
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.stdin.on('error',()=>{}); // A deliberately failed command may close stdin before reading it.
  const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  child.stdin.end(JSON.stringify(command));
  const status=await closed;
  if(expectError){assert.ok(Number.isInteger(status) && status!==0,'expected corruption failure');return;}
  assert.equal(status,0,stderr);
  return JSON.parse(stdout);
}
const view=()=>send({op:'view'});
assert.deepEqual(await view(),{ready:['old'],leased:[],done:[]});
const ids=['constructor','__proto__',...Array.from({length:8},(_,i)=>'job'+i)];
assert.deepEqual(await Promise.all(ids.map(id=>send({op:'put',id,value:[id]}))),ids.map(()=>true));
const ready=(await view()).ready;
assert.equal(ready[0],'old');assert.deepEqual([...ready.slice(1)].sort(),ids.toSorted());
const before=readFileSync(journal,'utf8');
assert.equal(await send({op:'put',id:'old',value:99}),false);
assert.equal(readFileSync(journal,'utf8'),before);
const workers=ready.map((_,i)=>'worker'+i);
const claims=await Promise.all(workers.map(worker=>send({op:'claim',worker})));
assert.deepEqual(claims.map(c=>c.id).sort(),ready.toSorted());
for(const c of claims)assert.deepEqual(c.value,c.id==='old'?'batch':[c.id]);
assert.equal(await send({op:'claim',worker:'extra'}),null);
assert.equal(await send({op:'finish',worker:'extra',id:'old'}),false);
for(const [i,claim] of claims.entries()){
  assert.equal(await send({op:i%2?'finish':'release',worker:workers[i],id:claim.id}),true);
}
const expected={ready:claims.filter((_,i)=>i%2===0).map(c=>c.id),leased:[],done:claims.filter((_,i)=>i%2===1).map(c=>c.id).sort()};
assert.deepEqual(await view(),expected);
const full=readFileSync(journal,'utf8'), lines=full.trimEnd().split('\n').map(s=>JSON.parse(s));
assert.deepEqual(lines.map(l=>l.seq),Array.from({length:ids.length+claims.length*2},(_,i)=>i+1));
assert.equal(await send({op:'compact'}),true);
const image=JSON.parse(readFileSync(snapshot));assert.equal(image.version,2);assert.equal(image.lastSeq,lines.length);
assert.equal(readFileSync(journal,'utf8'),'');
writeFileSync(journal,full);assert.deepEqual(await view(),expected);
appendFileSync(journal,'{"seq":');assert.deepEqual(await view(),expected);
assert.equal(await send({op:'claim',worker:'fresh'}).then(c=>c.id),expected.ready[0]);
const restored=readFileSync(journal,'utf8');
const last=JSON.parse(restored.trimEnd().split('\n').at(-1));assert.equal(last.seq,lines.length+1);
for(const bad of ['{bad json}\n',JSON.stringify({...last,seq:last.seq+2})+'\n']){
  writeFileSync(journal,restored+bad);await send({op:'view'},true);
  assert.equal(readFileSync(journal,'utf8'),restored+bad);
}
