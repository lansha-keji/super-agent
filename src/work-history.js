// Build a retrospective from original turns on demand, including records written by older clients.
export const memoryKinds = ['preference', 'decision', 'procedure', 'fact', 'summary'];
export const workLink = (threadId, turnId) => '#work/' + encodeURIComponent(threadId) + '/' + encodeURIComponent(turnId);

export function heartbeatHistory(beats = []) {
  const continued = new Set(beats.map(b => b.recheckOf).filter(Boolean));
  return beats.filter(b => !(continued.has(b.id) && b.state === 'checked' && !b.reviewId &&
    ['waiting','running'].includes(b.observed)));
}

function timestamp(value, label) {
  if (value == null) return null;
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(label + '需要带时区的 ISO 日期时间');
  return Date.parse(value);
}

export function activityPeriod(options) {
  const from = timestamp(options.from, '起始时间'), until = timestamp(options.until, '结束时间');
  if (from != null && until != null && from >= until) throw new Error('结束时间必须晚于起始时间');
  return at => (from == null || at != null && at >= from) && (until == null || at != null && at < until);
}

export function reviewWork(state, options = {}, currentTurnId) {
  const { projectId, kind = 'all', query = '', offset = 0 } = options;
  const inPeriod = activityPeriod(options);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('分页位置无效');
  if (!['all','task','memory','heartbeat'].includes(kind)) throw new Error('未知的记录类型');
  const coordinator = state.threads['super-agent'];
  const projectNames = new Map(state.projects.map(p => [p.id, p.name]));
  const needle = String(query).trim().toLowerCase();
  const records = [];
  const counts = {};
  const add = (record, searchable) => {
    if (kind !== 'all' && kind !== record.kind) return;
    if (projectId && record.projectId !== projectId && !(record.kind === 'memory' && !record.projectId)) return;
    if (!inPeriod(record.at)) return;
    record.project = projectNames.get(record.projectId);
    if (needle && ![record.project, ...searchable].some(v => typeof v === 'string' && v.toLowerCase().includes(needle))) return;
    records.push(record);
    const key = record.kind === 'task' ? record.status : record.kind;
    counts[key] = (counts[key] || 0) + 1;
  };
  // A fork carries copies of previous turns; cite the original copy when it is still available.
  const seen = new Set();
  for (const t of Object.values(state.threads)) {
    if (projectId && projectId !== t.projectId) continue;
    for (const turn of t.turns) {
      if (turn.heartbeat || turn.assignmentReport || turn.id === currentTurnId || seen.has(turn.id)) continue;
      seen.add(turn.id);
      const user = turn.items.find(i => i.type === 'user')?.text || '';
      const reply = turn.items.findLast(i => i.type === 'assistant')?.text || '';
      const waiting = turn.status === 'running' && turn.items.find(i => i.status === 'waiting');
      const status = waiting ? 'waiting' : turn.status;
      const tools = turn.items.filter(i => i.type === 'tool').slice(-8).map(i => ({name: i.name, status: i.status}));
      const agents = turn.items.flatMap(i => i.agents || []).slice(-8).map(a => ({role: a.role, status: a.status}));
      add({ kind: 'task', at: turn.finishedAt ?? turn.startedAt ?? null, projectId: t.projectId,
        title: t.title, threadId: t.id, turnId: turn.id, link: workLink(t.id, turn.id), status, archived: t.archived,
        request: user.slice(0,500), reply: reply.slice(0,900), error: turn.error?.slice(0,400),
        waitingFor: waiting?.label || waiting?.name, tools, agents }, [t.title,user,reply,turn.error]);
    }
  }
  for (const m of coordinator?.memory || []) {
    add({ kind: 'memory', category: m.category || 'fact', at: m.updatedAt, projectId: m.projectId, key: m.key,
      note: m.note, link: m.source && workLink(m.source.threadId, m.source.turnId) }, [m.key,m.note]);
  }
  for (const b of heartbeatHistory(coordinator?.heartbeats)) {
    add({ kind:'heartbeat', at:b.checkedAt ?? b.createdAt ?? b.dueAt, dueAt:b.dueAt, state:b.state, observed:b.observed,
      reason:b.reason, projectId:b.projectId ?? state.threads[b.threadId]?.projectId, link:b.turnId && workLink(b.threadId,b.turnId) }, [b.reason,b.observed]);
  }
  records.sort((a,b) => (b.at ?? 0) - (a.at ?? 0));
  const page = [];
  let length = 0;
  for (const r of records.slice(offset,offset+12)) {
    const size = JSON.stringify(r).length;
    if (length + size > 19000 && page.length) break;
    page.push(r); length += size;
  }
  return { counts, total:records.length, records:page, nextOffset:offset+page.length < records.length ? offset+page.length : null };
}
