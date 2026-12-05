// Factual receipts stay in the coordinator's history. Use the originating request
// to present one timeline even when several worker chats report concurrently.
export function assignmentSource(turn) {
  if (turn.reminderSource) return;
  return turn.assignmentReport?.dispatchTurnId || turn.heartbeatDispatch;
}

export function finalGoalReport(turn, source) {
  return source && ['passed','blocked'].some(phase=>turn.id.startsWith('goal-'+source+'-'+phase+'-'));
}

const internalLabels = new Set(['工具报错','子 Agent 报错','验收工具报错','进入验收','验收失败','验收受阻',
  '开始返工','主 Agent 已答复','主 Agent 兜底决定','任务受阻','任务中断','任务失败','目标复核已退回']);
export function internalUpdate(turn) {
  return turn.decision || internalLabels.has(turn.assignmentReport?.label);
}
