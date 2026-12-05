import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

// Use the same Electron renderer and isolated world as a desktop acceptance run.
async function checkBrowser(cwd) {
  const {playPage} = await import('../src/play-page.js');
  const {localPageTool} = await import('../src/delivery-review.js');
  const signal = new AbortController().signal;
  await writeFile(join(cwd,'index.html'), `<!doctype html>
    <button onclick="setTimeout(() => this.className='active', 250)"><b>驾驶舱</b></button>
    <button value="submit-token">全景</button><input value="42">
    <textarea>original</textarea><select><option value="3">三个</option></select>
    <svg><text>场景</text></svg><script>document.querySelector('textarea').value=''</script>
    <div style="height:50px;overflow:auto"><div style="height:1500px"></div><div id="swatch" style="width:50px;height:40px;background:red"></div></div>`);
  const expect = (selector,text) => ({type:'expect',selector,text});
  const actions = [{type:'click',selector:'button'}, expect('button.active','驾驶舱'),
    expect('button[value]','全景'), expect('input','42'), expect('textarea',''),
    expect('select','3'), expect('svg text','场景')];
  const result = await playPage(cwd,'index.html',actions,signal);
  assert.equal(result.interacted,true);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.mismatch,undefined);
  const worker = localPageTool(playPage);
  const check = actions => worker.run({path:'index.html',actions},{cwd,signal});
  assert.equal(JSON.parse(await check(actions)).interacted,true);
  const navigation=[...actions,{type:'expect',selector:'button.active',count:1},
    {type:'expect',selector:'button[value]',attribute:'value',text:'submit-token'},
    {type:'expect',selector:'.absent',count:0}];
  assert.equal(JSON.parse(await check(navigation)).interacted,true);
  const badProbe=await playPage(cwd,'index.html',[actions[0],expect('button.active:only-of-type','')],signal,{screenshot:false});
  assert.equal(badProbe.mismatch.matches,0);
  assert.equal(badProbe.observations.at(-1).controls[0][2],'驾驶舱');
  await assert.rejects(check([{type:'expect',selector:'button',count:1}]), /"actual":2/);
  await assert.rejects(check([{type:'expect',selector:'svg',attribute:'viewBox',text:'0 0 20 20'}]), /"matches":1/);
  const page=JSON.parse(await worker.run({path:'index.html',actions:[],selectors:['button','svg text','.absent']},{cwd,signal}));
  assert.equal(page.interacted,false);
  assert.deepEqual(page.elements.map(e=>[e.count,e.text]),[[2,'驾驶舱'],[1,'场景'],[0,undefined]]);
  assert.ok(page.elements[0].bounds[2]>0);
  const {nativeImage} = await import('electron');
  const crop=await playPage(cwd,'index.html',[],signal,{focus:'button[value]'});
  assert.ok(nativeImage.createFromDataURL(crop.image).getSize().width>page.elements[0].bounds[2]);
  const swatch=await playPage(cwd,'index.html',[],signal,{focus:'#swatch'});
  const [blue,green,red]=nativeImage.createFromDataURL(swatch.image).resize({width:1,height:1}).toBitmap();
  assert.ok(red>230 && blue<25 && green<25,'focused screenshot should show the offscreen red swatch');
  await assert.rejects(playPage(cwd,'index.html',[],signal,{focus:'.absent'}),/没有可见区域/);
  await assert.rejects(check([expect('button[value]','submit-token')]), /"actual":"全景"/);
  await assert.rejects(check([expect('#missing','')]), /"actual":null/);
}

if (process.versions.electron) {
  const {app} = await import('electron');
  app.on('window-all-closed',()=>{});
  app.whenReady().then(()=>checkBrowser(process.argv.at(-1))).then(()=>app.exit(0),error=>{
    console.error(error);
    app.exit(1);
  });
} else {
  test('desktop reviewer and worker assert rendered labels, live form values and delayed state', {
    skip:process.platform !== 'darwin',
  }, async t=>{
    const {default:electron} = await import('electron');
    const cwd = await realpath(await mkdtemp(join(tmpdir(),'super-agent-play-')));
    t.after(()=>rm(cwd,{recursive:true,force:true}));
    await promisify(execFile)(electron, ['--user-data-dir='+join(cwd,'profile'),fileURLToPath(import.meta.url),cwd], {timeout:30000});
  });
}
