// Run with ./node_modules/.bin/electron benchmarks/playtest.mjs --user-data-dir=/path/to/empty/profile
import {app} from 'electron';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,realpathSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {Store} from '../src/store.js';
import {ModelSettings} from '../src/model-settings.js';
import {localSecrets} from '../src/local-secrets.js';
import {createService} from '../src/service.js';
import {playPage} from '../src/play-page.js';

app.commandLine.appendSwitch('use-mock-keychain');
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'sa-play-acceptance-')));
  const cwd=join(base,'score-game');
  mkdirSync(cwd);
  // The first click works, but restart silently fails. The user asks the team to inspect and repair it.
  writeFileSync(join(cwd,'index.html'),`<!doctype html><html lang="zh"><meta charset="utf-8"><title>计分小游戏</title><button id="point">得分</button><button id="reset">重新开始</button><output id="score">0</output><script>let n=0;point.onclick=()=>score.textContent=++n;reset.onclick=()=>{};</script></html>`);
  const data=join(homedir(),'Library/Application Support/Super Agent');
  const {modelSettings}=JSON.parse(readFileSync(join(data,'state.json')));
  const config=new ModelSettings({state:{modelSettings}},localSecrets(data)).config();
  const profile=modelSettings.profiles.find(p=>p.id===config.profileId);
  const stateDir=join(base,'state');
  const store=new Store(stateDir);
  store.state.modelSettings={profiles:[profile],defaultSelection:modelSettings.defaultSelection};
  store.save();
  const service=createService({directory:stateDir,chooseFolder:()=>cwd,emit(){},playPage,readSecret:id=>id===profile.secretId?config.key:''});
  const deadline=Date.now()+540000;
  try {
    const project=await service.request('project/add');
    await service.request('thread/start',{projectId:project.id});
    const id=await service.request('coordinator/open');
    // First candidate is the unchanged release. All judgments, fixes and retests are made by the configured models.
    const text='验收已有 score-game 的 index.html 计分小游戏。请先把现有版本提交给独立验收员试玩，如有缺陷由执行 Agent 自动修复后再次试玩。验收标准是连续点击两次“得分”显示 2，点击“重新开始”归零，再点击得分显示 1。保留现有文件和两个按钮。';
    const {turnId}=await service.request('turn/start',{id,text});
    console.log('Run directory',base);
    while(Date.now()<deadline) {
      const c=await service.request('thread/read',{id});
      const foreground=c.turns.find(t=>t.id===turnId);
      const bs=c.heartbeats.filter(b=>b.turnId&&(b.monitor||b.assignment));
      const turns=[];
      for(const b of bs) turns.push((await service.request('thread/read',{id:b.threadId})).turns.find(t=>t.id===b.turnId));
      if(foreground.status!=='running' && !turns.some(t=>!t||t.status==='running')){
        assert.ok(turns.length,'No dispatched project');
        const audit=turns[0].acceptance;
        console.log(JSON.stringify({status:turns[0].status,error:turns[0].error,repairs:audit?.repairs,rounds:audit?.rounds.map(r=>({status:r.status,summary:r.summary,tools:r.evidence.map(e=>e.tool).filter(Boolean)}))}));
        assert.equal(turns[0].status,'completed');
        assert.equal(audit.rounds[0].status,'revise');
        assert.ok(audit.rounds[0].evidence.some(e=>e.kind==='play' && (e.mismatch || e.detail.includes('重新开始3'))));
        assert.ok(audit.repairs>=1);
        assert.ok(audit.rounds.at(-1).evidence.some(e=>e.kind==='play'&&!e.failed));
        const clicks=['#point','#point','#reset','#point'].map(selector=>({type:'click',selector}));
        const check=await playPage(cwd,'index.html',clicks,new AbortController().signal);
        assert.deepEqual(check.observations.map(o=>o.text.trim().at(-1)),['0','1','2','0','1']);
        console.log('Independent replay passed: 0 → 1 → 2 → 0 → 1');
        return;
      }
      await delay(300);
    }
    throw Error('End-to-end review exceeded test timeout');
  } finally {service.stop();}
}).then(()=>app.exit(0),e=>{console.error(e.message);app.exit(1);});
