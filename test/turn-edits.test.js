import test from 'node:test';
import assert from 'node:assert/strict';
import {turnEditRecorder,savedTurnEdits} from '../src/turn-edits.js';
import {reviewRows} from '../public/review-lines.js';

test('one round records net changes, drops reversals and reopens its own snapshot',()=>{
  const thread={cwd:'/project'};
  const turn={items:[]},events=[];
  const write=turnEditRecorder(thread,turn,e=>events.push(e));
  write('/project/a.js','first\n','intermediate\n');
  write('/project/a.js','intermediate\n','final\n');
  write('/project/empty',null,'');
  write('/project/temp','before','after');write('/project/temp','after','before');
  write('/project/.env','secret','new secret');write('/elsewhere/file',null,'outside');
  assert.equal(events.at(-1).file,null);
  const files=savedTurnEdits(thread,JSON.parse(JSON.stringify(turn)));
  assert.deepEqual(files.map(f=>[f.path,f.added,f.removed]),[['a.js',1,1],['empty',0,0]]);
  assert.match(files[0].patch,/-first\n\+final/);
  assert.doesNotMatch(files[0].patch,/intermediate/);
  write('/project/a.js','external changes\n','updated\n');
  assert.equal(turn.fileChanges[0].partial,true);
});

test('round history supports child receipts and distinguishes missing historical counts',()=>{
  const thread={cwd:'/project'};
  const turn={items:[{agents:[{entries:[{name:'write_file',path:'src/new',status:'completed',text:'Created src/new',fileChange:{added:2,removed:0}}]}]},
    {name:'write_file',args:{path:'readme',content:'hello\n'},status:'completed',text:'Created readme'},
    {name:'edit_file',args:{path:'lost'},status:'completed',text:'Updated lost'}]};
  const files=savedTurnEdits(thread,turn);
  assert.deepEqual(files.map(f=>f.path),['src/new','readme','lost']);
  assert.match(files[1].patch,/\+hello/);
  assert.equal(files[2].partial,true);
});

test('split view aligns replacement blocks, tracks line numbers and reports folded context',()=>{
  const rows=reviewRows('@@ -2,4 +2,3 @@\n context\n-old A\n-old B\n+new A\n context\n@@ -9,1 +8,2 @@\n context\n+extra\n');
  assert.equal(rows[0].gap,1);
  assert.deepEqual([rows[2].before.number,rows[2].after.number,rows[2].after.text],[3,3,'new A']);
  assert.equal(rows[3].after,undefined);
  assert.equal(rows[5].gap,3);
  assert.equal(rows.at(-1).after.number,9);
});
