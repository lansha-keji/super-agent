import {isDeepStrictEqual} from 'node:util';
import {parseArguments} from './providers.js';

// A non-dispatch tool can observe or change state. Only adjacent assignments can move.
export function* dispatchSteps(calls) {
  for (let start = 0; start < calls.length;) {
    let end = start + 1;
    if (calls[start].name !== 'dispatch_task') {
      yield {call:calls[start], index:start};
    } else {
      while (end < calls.length && calls[end].name === 'dispatch_task') end++;
      yield* orderAssignments(calls.slice(start,end).map((call,i) => ({call,index:start+i,args:parseArguments(call.arguments)})));
    }
    start = end;
  }
}

export function* orderAssignments(entries) {
  const producers = new Map();
  const pending = entries.map(entry => {
    const {task_key:key, after = [], handoff, ...assignment} = entry.args ?? {};
    const step = {...entry, key, parents:Array.isArray(after) ? after : []};
    if (typeof key === 'string') {
      const definition = {...assignment, after};
      const producer = producers.get(key);
      if (producer) {
        producer.conflict ||= !isDeepStrictEqual(definition,producer.definition);
        producer.remaining++;
      } else producers.set(key,{definition,remaining:1,conflict:false,accepted:false});
    }
    return step;
  });

  while (pending.length) {
    // Keep proposal order among ready jobs, including independent work in a faulty plan.
    const index = pending.findIndex(step => producers.get(step.key)?.conflict ||
      step.parents.every(key => !producers.get(key)?.remaining));
    if (index < 0) {
      for (const step of pending) {
        step.error = '工单存在或依赖循环引用，请修正 after：' + step.parents.join(', ');
        yield step;
      }
      return;
    }
    const [step] = pending.splice(index,1);
    const producer = producers.get(step.key);
    const blocked = step.parents.find(key => producers.has(key) && !producers.get(key).accepted);
    if (producer?.conflict) step.error = '同批多个不同工单使用同一短名：' + step.key;
    else if (blocked !== undefined) step.error = '本批上游工单未获派工回执：' + blocked;
    // The session sets failed from the actual tool result before requesting the next step.
    yield step;
    if (producer) {
      producer.remaining--;
      producer.accepted ||= !step.failed;
    }
  }
}
