// Script the reviewer's calls and candidate versions to reproduce a regression inside a real Chromium page.
import {app} from 'electron';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reviewDelivery} from '../src/delivery-review.js';
import {playPage} from '../src/play-page.js';

app.commandLine.appendSwitch('use-mock-keychain');
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'sa-three-games-')));
  let status=0;
  try {
    const names=['score','coins','laps'];
    const roots=names.map(name=>join(root,name));
    for (const path of roots) mkdirSync(path);
    const criteria=roots.map(path=>({kind:'play',path:join(path,'index.html'),expect:'gain one point and reset to zero'}));
    const actions=[{type:'click',selector:'#gain'},{type:'expect',selector:'#value',text:'1'},
      {type:'click',selector:'#reset'},{type:'expect',selector:'#value',text:'0'}];
    const previous=[],outcomes=[];
    for (const fixed of [[0,0,0],[1,0,0],[1,1,0],[0,1,1],[1,1,1]]) {
      for (const [i,c] of criteria.entries()) {
        const reset=fixed[i]?'points=0;output.textContent=points':'';
        writeFileSync(c.path,'<!doctype html><meta charset="utf-8"><button id="gain">+1</button><button id="reset">Reset</button><output id="value">0</output><script>let points=0;const output=document.querySelector("output");gain.onclick=()=>output.textContent=++points;reset.onclick=()=>{'+reset+'};</script>');
      }
      const result=await reviewDelivery({}, {task:'verify each game',roots,files:criteria.map(c=>c.path),criteria,
        play:playPage,previous,signal:AbortSignal.timeout(60000)},async(_config,{history})=>{
        const reads=history.filter(h=>h.kind==='results').flatMap(h=>h.results.map(r=>JSON.parse(r.text)));
        const next=criteria.findIndex(c=>!reads.some(r=>r.path===c.path));
        if(next>=0)return {kind:'assistant',text:'',calls:[{id:'play-'+next,name:'play_page',arguments:JSON.stringify({criterion:next,path:criteria[next].path,actions})}]};
        return {kind:'assistant',calls:[],text:JSON.stringify({status:'pass',summary:'Verified scores after reset',checks:criteria.map(c=>({
          met:true,evidence:reads.find(r=>r.path===c.path).id,finding:'1 then 0'}))})};
      });
      outcomes.push(result.evidence.find(e=>e.mismatch)?.criterion ?? result.status);
      previous.push({observations:result.evidence.filter(e=>e.mismatch)});
    }
    assert.deepEqual(outcomes,[0,1,2,0,'pass']);
    console.log(JSON.stringify({candidates:outcomes.length,observed:outcomes}));
  } catch (error) {
    status=1;console.error(error.message);
  } finally {
    rmSync(root,{recursive:true,force:true});
    app.exit(status);
  }
}).catch(error=>{console.error(error);app.exit(1);});
