import { validateWriteDirectories } from './tools.js';
import { estimatedSecondsSchema, taskGraph } from './task-graph.js';

const implementationAgentsSchema = {
  type: 'array', minItems: 2, maxItems: 8,
  description: 'Work in this workspace with concrete acceptance criteria. Give each writer a distinct relative directory. Omit write_directory for read-only investigations. Set depends_on only when a worker needs another result. Include estimated_seconds for each task to help prioritize the remaining critical path.',
  items: { type: 'object', additionalProperties: false, required: ['role', 'task'],
    properties: { role: { type: 'string', maxLength: 80 }, task: { type: 'string', maxLength: 4000, description:'Name the owned sections, output paths and locally testable result. Each agent receives the shared parent_task and first 6000 characters of the assignment. Refer to those requirements and add any missing specifics.' },
      key: { type: 'string', maxLength: 64 }, depends_on: { type: 'array', maxItems: 7, items: { type: 'string' } },
      estimated_seconds: estimatedSecondsSchema,
      paths: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 4096 } },
      write_directory: { type: 'string', maxLength: 512 } } },
};

export const implementationPlanSchema = {
  type: 'object', additionalProperties: false, required: ['parent_task', 'agents'],
  properties: { parent_task: { type: 'string', maxLength: 2000, description:'Lead deliverable and concrete shared interface for all agents. State dimensions, anchors or data format here once, so work can start immediately.' },
    integration_files: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 255 } },
    agents: implementationAgentsSchema },
};

export function validateImplementationPlan(plan) {
  if (!plan || typeof plan.parent_task !== 'string' || !plan.parent_task.trim() || plan.parent_task.length > 2000 ||
      (plan.integration_files !== undefined && (!Array.isArray(plan.integration_files) || plan.integration_files.length > 16))) {
    throw new Error('请提供主 Agent 的集成任务和有效的独立文件列表');
  }
  const files = plan.integration_files ?? [];
  if (files.some(file => typeof file !== 'string' || file.length > 255)) throw new Error('主 Agent 的集成文件路径无效');
  const agents = validateImplementations(plan.agents);
  taskGraph(agents);
  validateWriteDirectories([...files, ...agents.filter(a => a.write_directory !== undefined).map(a => a.write_directory)]);
  return {parent_task: plan.parent_task.trim(), integration_files: files, agents};
}

function validateImplementations(tasks) {
  if (!Array.isArray(tasks) || tasks.length < 2 || tasks.length > 8 || tasks.some(t =>
    typeof t?.role !== 'string' || !t.role.trim() || t.role.length > 80 ||
    typeof t.task !== 'string' || !t.task.trim() || t.task.length > 4000)) {
    throw new Error('并行实现需要 2 至 8 个独立交付物，每个都要提供角色、任务和负责目录');
  }
  return tasks.map(({role, task, write_directory, key, paths, depends_on, estimated_seconds}) =>
    ({role:role.trim(), task:task.trim(), write_directory, key, paths, depends_on, estimated_seconds}));
}
