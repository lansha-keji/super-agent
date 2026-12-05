import test from 'node:test';
import assert from 'node:assert/strict';
import {assessQuestion} from '../src/project-monitor.js';

test('a truncated supervisor decision is retried as structured output without running worker tools',async()=>{
  let calls=0;
  const result=await assessQuestion({}, {question:'继续未完成任务'},new AbortController().signal,async(_config,options)=>{
    assert.deepEqual(options.tools,[]);
    calls++;
    return {calls:[],text:calls===1?'说明：{"action":"answer","text":"截断':'{"action":"answer","text":"核对已保存回执后继续"}'};
  });
  assert.equal(calls,2);assert.equal(result.action,'answer');
});

test('invalid decisions remain bounded and never invent user consent',async()=>{
  let calls=0;
  await assert.rejects(assessQuestion({}, {},new AbortController().signal,async()=>{
    calls++;return {calls:[],text:'{"action":"close_blocked","text":"未经允许关闭"}'};
  }),/连续两次/);
  assert.equal(calls,2);
  const controller=new AbortController();controller.abort();
  await assert.rejects(assessQuestion({}, {},controller.signal,async()=>{throw Error('must not call');}),{name:'AbortError'});
});
