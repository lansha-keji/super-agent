export const estimatedSecondsSchema = {
  type:'integer', minimum:1, maximum:604800,
  description:'Expected execution time for this worker alone, in seconds. Include on all workers when their costs differ.',
};

// Use the same keys and edges when accepting a plan and when scheduling it.
export function taskGraph(tasks) {
  const keys = tasks.map((task, i) => task.key ?? 'task-' + (i + 1));
  if (new Set(keys).size !== keys.length || keys.some(k => typeof k !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(k))) {
    throw new Error('子 Agent 任务 key 须唯一，并由字母、数字、下划线或连字符组成');
  }
  if (tasks.some(task => task.estimated_seconds !== undefined &&
      (!Number.isSafeInteger(task.estimated_seconds) || task.estimated_seconds < 1 || task.estimated_seconds > estimatedSecondsSchema.maximum))) {
    throw new Error('子 Agent 预计秒数需要是 1 至 604800 的整数');
  }
  const successors = new Map(keys.map(key => [key, []]));
  // Avoid treating unknown durations as one second next to real time estimates.
  const allEstimated = tasks.every(task => task.estimated_seconds !== undefined);
  const weights = new Map(keys.map((key, index) => [key, allEstimated ? tasks[index].estimated_seconds : 1]));
  for (const [i, task] of tasks.entries()) {
    const parents = task.depends_on === undefined ? [] : task.depends_on;
    if (!Array.isArray(parents) || parents.length > 7 || new Set(parents).size !== parents.length) {
      throw new Error('子 Agent 依赖关系无效');
    }
    for (const parent of parents) {
      if (!successors.has(parent) || parent === keys[i]) throw new Error('子 Agent 依赖必须指向本批次的其他任务 key');
      successors.get(parent).push(keys[i]);
    }
    if (task.paths !== undefined && (!Array.isArray(task.paths) || task.paths.length > 16 ||
        task.paths.some(p => typeof p !== 'string' || !p.trim() || p.length > 4096))) throw new Error('请提供有效的子任务文件路径');
  }
  const remainingWork = new Map(), depth = new Map(), visiting = new Set();
  function visit(key) {
    if (remainingWork.has(key)) return remainingWork.get(key);
    if (visiting.has(key)) throw new Error('子 Agent 任务图中存在循环依赖');
    visiting.add(key);
    const children = successors.get(key);
    const cost = weights.get(key) + Math.max(0, ...children.map(visit));
    depth.set(key, 1 + Math.max(0, ...children.map(child => depth.get(child))));
    visiting.delete(key);
    remainingWork.set(key, cost);
    return cost;
  }
  keys.forEach(visit);
  return {keys, depth, remainingWork};
}
