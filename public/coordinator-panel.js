import {projectFlow} from './project-flow.js';
import {icon} from './icons.js';
export function coordinatorPanel({ node, button, rpc, openThread, replyQuestion, refresh, statusNames, openFolder, openDiff, openChat, workspace }) {
  let tab = 'projects';
  const flow=projectFlow({node,button,rpc,openFolder,openDiff,openChat,statusNames});
  const expanded = new Set();
  function show(data = {}, projects = [], focusId) {
    if (focusId) tab = 'heartbeats';
    const host = document.querySelector('#super-panel');
    const snapshot=workspace();
    const hero=node('div','flow-hero');
    const mark=node('span','flow-mark');mark.innerHTML=icon('routes');
    const live=snapshot.threads.filter(t=>!t.archived && !t.parentId && t.running).length;
    const activity=node('small','flow-live',live ? live+' 个会话运行中' : '当前空闲');
    activity.classList.toggle('on',!!live);
    hero.append(mark,node('strong','','Super Agent'),activity);
    const nav = node('div', 'super-tabs');
    for (const [key, label] of [['projects','项目流程'],['heartbeats', '任务与心跳'], ['memory', '记忆']]) {
      const control = button(label, () => { tab = key; show(data, projects); });
      control.insertAdjacentHTML('afterbegin',icon(({projects:'layers',heartbeats:'pulse',memory:'archive'})[key]));
      control.setAttribute('aria-pressed', String(tab === key));
      nav.append(control);
    }
    host.replaceChildren(hero,nav);
    if (tab==='projects') {
      flow(host,projects,snapshot.threads,snapshot.modelSettings.defaultSelection?.model,()=>show(workspace().coordinator,workspace().projects));
      return;
    }
    if (tab === 'memory') {
      for (const m of [...(data.memory || [])].reverse()) {
        const row = node('details', 'super-record');
        row.append(node('summary', '', m.key), node('small', '', [projects.find(p => p.id === m.projectId)?.name ?? '全局', ({preference:'偏好',decision:'决策',procedure:'流程',fact:'事实',summary:'工作摘要'})[m.category || 'fact']].filter(Boolean).join(' · ')),
          node('p', '', m.note));
        host.append(row);
      }
      if (!data.memory?.length) host.append(node('p', 'empty-note', '还没有保存的记忆'));
      return;
    }
    const awaiting = b => b.state === 'pending' || b.decisionAt || b.decisionStatus === 'running';
    const pending = (data.heartbeats || []).filter(awaiting).sort((a,b) => (a.decisionAt ?? a.dueAt ?? Infinity) - (b.decisionAt ?? b.dueAt ?? Infinity));
    const history = (data.heartbeats || []).filter(b => !awaiting(b)).sort((a,b) => (b.checkedAt ?? b.createdAt) - (a.checkedAt ?? a.createdAt));
    for (const [label, beats] of [['待回访', pending], ['回访记录', history]]) {
      if (!beats.length) continue;
      host.append(node('h4', '', label));
      for (const b of beats) {
        const row = node('div', 'super-record');
        row.append(node('strong', '', b.reason));
        const watching = ['assignment','task_change','finished'].includes(b.trigger);
        const queueLabel = b.after?.length ? '等待上游任务 · ' + b.after.length + ' 项' : '等待会话空闲';
        const cue = b.trigger === 'dependencies' ? queueLabel : b.quiet ? '后台巡查' : b.trigger === 'finished' ? '任务结束时' : watching ? '任务状态变化时' : b.delivery ? '云端回执' : b.eventId ? '事件结果' : '约定时间';
        const date = value => new Date(value).toLocaleString([], {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
        const labels = [cue];
        if (b.promisedAt || (!watching && !b.delivery && !b.eventId && b.dueAt)) labels.push(date(b.promisedAt || b.dueAt));
        if (b.state === 'pending' && b.delivery && !b.receipt) labels.push('下次查验 ' + date(b.dueAt));
        if (b.completionDelivery === 'received') labels.push('已收到执行回报');
        else if (b.checkedAt) labels.push('已查验 ' + date(b.checkedAt));
        const observed = b.state === 'pending' ? b.taskStatus || b.observed : b.observed || b.taskStatus;
        labels.push(statusNames[observed] || ({deleted:'聊天已删除',empty:'空会话',pending:'待处理',routed:'已路由',inconclusive:'待核实',dismissed:'已排除',filtered:'已过滤',ignored:'已忽略'})[observed]);
        if (b.state === 'cancelled') labels.push('已取消');
        if (b.acceptance || b.deadlineAt) {
          const a = b.acceptance;
          const at = a?.finishedAt ?? Date.now();
          if (b.deadlineAt) labels.push((at > b.deadlineAt ? '已逾期 · 截止 ' : '截止 ') + date(b.deadlineAt));
          else if (a && at > a.estimatedAt) labels.push('超出阶段总估时');
          if (a) labels.push(({reviewing:'独立验收中',repairing:'返工中',blocked:'独立验收受阻',passed:'验收通过',failed:'未通过验收',interrupted:'验收已中断'})[a.phase]);
          if (a?.repairs) labels.push('返工 ' + a.repairs + ' 次');
          if (a?.summary) row.append(node('p','',a.summary));
        }
        if (b.error) labels.push(b.error);
        if (b.decisionStatus === 'running') labels.push('Super Agent 正在决策');
        if (b.decisionAt) labels.push('下次决策 '+date(b.decisionAt)+(b.decisionReason ? ' · '+b.decisionReason : ''));
        if (b.decisionError) labels.push('决策未完成 · '+b.decisionError);
        if (b.reviewStatus) labels.push('回访' + (statusNames[b.reviewStatus] || b.reviewStatus));
        row.append(node('small', '', labels.filter(Boolean).join(' · ')));
        if (b.question) {
          const state = { running:'主 Agent 决策中', waiting:'等待你回答', completed:'已答复', interrupted:'已停止', failed:'判断失败' }[b.question.status];
          row.append(node('p', 'question-route', state + ' · ' + b.question.text));
          if (b.question.answer) row.append(node('small', 'question-answer', b.question.answer));
          if (b.question.status === 'waiting' && b.question.request) {
            row.append(button('回答问题', () => replyQuestion(b.threadId, b.question.request), 'subtle'));
          }
        }
        if (b.monitor) {
          const m = b.monitor;
          const details = node('details');
          details.open = expanded.has(b.id);
          details.append(node('summary','', '完成节点 '+(m.confirmed?.length ?? 0)+'/'+m.stages.length));
          details.ontoggle = () => {
            if (!details.isConnected) return;
            if (details.open) expanded.add(b.id); else expanded.delete(b.id);
          };
          for (const [index,s] of m.stages.entries()) {
            const receipt=m.confirmed?.[index];
            const time = s.seconds < 60 ? s.seconds + ' 秒' : Math.round(s.seconds/60) + ' 分钟';
            details.append(node('p','',s.name + (receipt ? ' · 已完成' : ' · 预计 ' + time)),node('small','',receipt?.summary ?? ('预计风险 · ' + s.risk)));
          }
          if (m.lastAt) details.append(node('small','','最近兜底检查 ' + date(m.lastAt) + ' · 共 ' + m.checks + ' 次'));
          if (b.state === 'pending' && ['running','waiting'].includes(b.taskStatus)) details.append(node('small','','下次兜底检查 ' + date(m.nextAt)));
          if (m.summary) details.append(node('p','',m.summary));
          if (m.risk) details.append(node('p','','观察到的风险 · ' + m.risk));
          if (m.error) details.append(node('small','','巡查暂未更新 · ' + m.error));
          row.append(details);
        }
        if (b.threadId && b.taskStatus !== 'deleted') row.append(button('打开聊天', () => openThread(b.threadId), 'subtle'));
        if (b.state !== 'cancelled' && (b.state === 'failed' || b.waitError || ['failed', 'interrupted'].includes(b.reviewStatus))) row.append(button('重新回访', async () => { await rpc('coordinator/retry', { id: b.id }); await refresh(); }, 'subtle'));
        if (b.decisionError) row.append(button('重新决策', async () => { await rpc('coordinator/retry',{id:b.id,decision:true}); await refresh(); },'subtle'));
        if (awaiting(b)) row.append(button(b.state !== 'pending' ? '取消决策回访' : b.trigger === 'dependencies' ? '取消排队任务' : '取消心跳', async () => { await rpc('coordinator/cancel', { id: b.id }); await refresh(); }, 'subtle'));
        host.append(row);
        if (b.id === focusId) {
          row.tabIndex = -1;
          row.focus();
          row.scrollIntoView({block:'nearest'});
        }
      }
    }
    if (!pending.length && !history.length) host.append(node('p', 'empty-note', '还没有安排心跳'));
  }
  show.updateActivity=flow.updateActivity;
  return show;
}
