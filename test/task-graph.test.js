import assert from 'node:assert/strict';
import test from 'node:test';
import {taskGraph} from '../src/task-graph.js';

test('prioritizes the remaining estimated critical path and falls back to stage depth', () => {
  const {depth, remainingWork} = taskGraph([
    {key:'source', estimated_seconds:12},
    {key:'integration', depends_on:['source'], estimated_seconds:35},
    {key:'independent', estimated_seconds:40},
    {key:'small', estimated_seconds:2},
  ]);
  assert.equal(depth.get('source'),2);
  assert.equal(remainingWork.get('source'),47);
  assert.equal(remainingWork.get('independent'),40);

  const fallback = taskGraph([
    {key:'root'},
    {key:'child', depends_on:['root']},
    {key:'independent', estimated_seconds:100},
  ]);
  assert.equal(fallback.remainingWork.get('root'),fallback.depth.get('root'));
  assert.equal(fallback.remainingWork.get('independent'),fallback.depth.get('independent'));
});

test('rejects invalid subtask duration estimates', () => {
  for (const estimated_seconds of [0,1.5,604801,Number.NaN]) {
    assert.throws(() => taskGraph([{key:'task',estimated_seconds}]),/预计秒数/);
  }
});
