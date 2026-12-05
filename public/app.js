import {assignmentSource,finalGoalReport} from './assignment-updates.js';
import { channelName } from './window-mode.js';
import { coordinatorPanel } from './coordinator-panel.js';
import { slashMenu } from './slash-menu.js';
import { chatCommands, messageCommand } from './chat-commands.js';
import { marked } from '../node_modules/marked/lib/marked.esm.js';
import DOMPurify from '../node_modules/dompurify/dist/purify.es.mjs';
import { browserPanel } from './browser-panel.js';
import { launcher } from './launcher.js';
import { sideChats } from './side-chat.js';
import { terminalPanel } from './terminal-panel.js';
import { createDock } from './dock.js';
import { turnReview } from './turn-review.js';
import { changedFiles } from './changed-files.js';
import { filePanel } from './files.js';
import { featureActions } from './features.js';
import { icon, installIcons } from './icons.js';
import { contextLimits } from './model-context.js';
import { usageMetrics, cacheDisplay } from './context-metrics.js';
import {modelCaption, resolveModel, effectiveEffort, effortLabels, effortLevels} from './model-effort.js';
import { modelActions } from './models.js';

const $ = selector => document.querySelector(selector);
const rpc = (method, params = {}) => window.agent.request(method, params);
const node = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
};
const errorText = error => String(error.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
let snapshot = { projects: [], threads: [], modelSettings: { profiles: [], defaultSelection: null } };
let current = null;
let slash;
let projectId = null;
let draftMode = 'workspace';
let activeAgentId;
const modeOptions = {
  workspace: ['请求批准', '执行命令、访问项目外路径和调用 MCP 工具前询问'],
  auto: ['帮我批准', '自动批准已识别的低风险命令，其余操作请求批准'],
  full: ['完全访问权限', '允许当前会话直接访问文件和网络、执行命令'],
  readOnly: ['只读审核', '检查项目和代码变更，仅使用只读工具'],
};
let draftModel = null;
let draftTeam = true;
let skillId = '';
let draftImage = null;
let sending = false;
let submittedDraft;
let shownCommands;
let filterArchive = false;
let revision = 0;
let noticeTimer;
const activeProject = () => snapshot.projects.find(entry => entry.id === projectId);
const resource = id => {
  if (current && (!id || id === current.id)) return { id: current.id, name: current.title, cwd: current.cwd };
  const owner=snapshot.projects.find(project => project.id === id) ?? snapshot.threads.find(t=>t.id===id);
  return owner && {id:owner.id,name:owner.name ?? owner.title,cwd:owner.cwd};
};
const compacting = new Set();
const running = () => current?.turns.at(-1)?.status === 'running' || compacting.has(current?.id);
const explicitModel = () => current ? current.modelSelection : draftModel;
const modelSelection = () => resolveModel(explicitModel(), snapshot.modelSettings.defaultSelection);
const profileFor = selection => snapshot.modelSettings.profiles.find(profile => profile.id === selection?.profileId && profile.models.includes(selection.model));
const toolTitles = { continue_development:'继续开发', resume_request: '模型超时，正在续办', git_changes: '查看 Git 变更', read_file: '读取文件', list_files: '浏览目录', search_files: '搜索文件', write_file: '写入文件', edit_file: '编辑文件', run_command: '执行命令', update_plan: '更新计划', ask_user: '询问用户' };
const toolIcons = { git_changes: 'diff', read_file: 'edit', list_files: 'folder', search_files: 'search', write_file: 'edit', edit_file: 'edit', run_command: 'terminal', update_plan: 'layers', delegate_agents: 'team', ask_user: 'chat' };
const statusNames = { queued: '排队中', skipped: '已跳过', running: '进行中', waiting: '等待确认', completed: '完成', failed: '失败', interrupted: '已停止' };
const esc = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(error => toast(errorText(error)));
function toast(text) {
  $('#toast').textContent = text;
  $('#toast').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('#toast').hidden = true; }, 4800);
}
function button(label, action, className = '') {
  const el = node('button', className, label);
  el.type = 'button';
  el.addEventListener('click', esc(action));
  return el;
}
const superMode = () => current?.kind === 'coordinator';
const showCoordinator = coordinatorPanel({ node, button, rpc, openThread: id => changeSurface(false, id), replyQuestion, refresh, statusNames, workspace:()=>snapshot,
  openChat:async t=>{const thread=await rpc('thread/read',{id:t.id});if(superMode())await side.open(thread,()=>changeSurface(false,t.id));},
  openFolder, openDiff:p=>openChanges(p.id,p.name+' · 变更') });
let ordinaryLocation = null;
const modeDrafts = new Map();
async function changeSurface(toSuper, targetId) {
  if (toSuper === !!superMode()) return;
  const key = current?.id || ('draft-' + projectId);
  modeDrafts.set(key, { text: $('#prompt').value, image: draftImage, mode: draftMode, model: draftModel });
  if (toSuper) {
    ordinaryLocation = { threadId: current?.id, projectId };
    await selectThread(await rpc('coordinator/open'));
  } else if (targetId) {
    await selectThread(targetId);
  } else if (ordinaryLocation?.threadId && snapshot.threads.some(t => t.id === ordinaryLocation.threadId)) {
    await selectThread(ordinaryLocation.threadId);
  } else newView(ordinaryLocation?.projectId ?? snapshot.workspaceId);
  const draft = modeDrafts.get(current?.id || ('draft-' + projectId));
  if (draft) {
    $('#prompt').value = draft.text;
    draftMode = draft.mode; draftModel = draft.model;
    if (draft.image) showImage(draft.image);
  }
  drawHeader(); $('#prompt').focus();
}
function drawSidebar() {
  document.body.classList.toggle('super-mode', !!superMode());
  $('#super-panel').hidden = !superMode();
  for (const el of document.querySelectorAll('.surface-picker span')) el.textContent = superMode() ? 'Super Agent' : 'Agent';
  if (superMode()) { showCoordinator(snapshot.coordinator, snapshot.projects); return; }
  const host = $('#projects');
  host.replaceChildren();
  const nested = snapshot.projects.filter(p => p.workspaceId);
  const roots = snapshot.projects.filter(p => !p.workspaceId);
  for (const p of roots.flatMap(root => [root, ...nested.filter(p => p.workspaceId === root.id)])) {
    const projectButton = button('', () => newView(p.id), 'project-row' + (p.id === projectId && !current ? ' selected' : ''));
    projectButton.innerHTML = icon('folder');
    projectButton.append(node('span', '', p.name));
    projectButton.title = p.cwd;
    projectButton.classList.toggle('nested', !!p.workspaceId);
    host.append(projectButton);
    for (const t of snapshot.threads.filter(t => t.projectId === p.id && !t.parentId && !t.archived)) {
      const threadButton = button('', () => selectThread(t.id), 'thread-row' + (t.id === current?.id ? ' selected' : ''));
      threadButton.classList.toggle('nested', !!p.workspaceId);
      threadButton.append(node('span', '', (t.running ? '◦ ' : '') + t.title));
      host.append(threadButton);
    }
  }
  if (!snapshot.projects.length) host.append(node('p', 'empty-note', '尚未打开项目'));
}
function modelIssue(profile) {
  if (!profile) return '请选择一个可用的模型。';
  if (!profile.hasKey && profile.auth !== 'none' && profile.provider !== 'compatible') return '请为「' + profile.name + '」填写 API Key 后发送。';
  return '';
}
const tokenLabel = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
function usageState(profile, selected) {
  if (!profile) return {};
  const last = current?.turns.findLast(turn => !turn.assignmentReport);
  const source = [profile.id, profile.provider, profile.baseUrl, selected.model];
  const match = last?.modelSource?.every((value, index) => source[index] === value);
  let m = match && (last.pendingMetrics || last.metrics);
  if (!m && match) {
    const reported = last.history?.findLast(item => item.usage)?.usage;
    if (reported) m = usageMetrics(profile.provider, reported, 0, null);
  }
  const manual = current?.compaction?.manual;
  if (manual && last?.id === manual.after && source.every((v, i) => v === manual.modelSource[i])) {
    m = { ...m, used: manual.used, contextEstimated: true, reportedLimits: manual.reportedLimits, checkpoint: current.compaction.count };
  }
  const limits = contextLimits({ model: selected.model, provider: profile.provider, reportedLimits: m?.reportedLimits,
    contextWindow: Object.hasOwn(profile.contextWindows || {}, selected.model) ? profile.contextWindows[selected.model] : undefined });
  const used = m?.used;
  const ratio = used == null || limits.window == null ? null : Math.round(100 * used / limits.window);
  const previous=m?.pending && (last.metrics ?? current.turns.findLast(t=>t.metrics && source.every((v,i)=>v===t.modelSource?.[i]))?.metrics);
  return { limits, used, ratio, m, previous };
}
function drawUsage(profile, selected) {
  const host = $('#usage');
  host.replaceChildren();
  if (!profile) return;
  const { limits, used, ratio, m, previous } = usageState(profile, selected);
  const cache = cacheDisplay(m,previous);
  const field = (value, hint) => {
    const span = node('span', '', value);
    span.title = hint;
    host.append(span);
  };
  const prefix = m?.input == null || m.contextEstimated ? '≈' : '';
  const occupied = used == null ? '—' : prefix + (ratio == null ? tokenLabel.format(used) + ' tokens' : ratio + '%');
  const windowLabel = limits.window == null ? '未知' : tokenLabel.format(limits.window);
  field('上下文 ' + occupied + ' / ' + windowLabel, [
    used == null ? '等待本次模型用量' : '使用 ' + used.toLocaleString() + ' tokens',
    limits.window == null ? '模型窗口未知' : '窗口 ' + limits.window.toLocaleString() + ' tokens',
    limits.source, limits.rule + (limits.limit == null ? '' : ' ' + limits.limit.toLocaleString() + ' 输入 tokens'),
    limits.policySource,
  ].filter(Boolean).join(' · '));
  field('缓存 ' + cache.label, cache.hint);
  field((m?.tps == null ? '—' : m.tps.toFixed(1)) + ' TPS', '最近一次主模型输出 token ÷ 请求耗时（含首 token 等待，不含工具执行）');
  if (m?.checkpoint) field('已压缩 ' + m.checkpoint + ' 次', '当前会话已保存的上下文摘要次数');
}
function drawPendingCommands() {
  const panel = $('#pending-commands');
  const rows = superMode() ? snapshot.coordinator?.pendingCommands ?? [] : [];
  const key = JSON.stringify(rows);
  if (key === shownCommands) return;
  shownCommands = key;
  panel.hidden = !rows.length;
  panel.replaceChildren();
  for (const {id, label, error} of rows) {
    const row = node('div', 'pending-command');
    const description = node('span', '', label);
    description.title = label;
    row.append(node('small', '', error ? '暂未启动' : '等待派工'), description);
    if (error) {
      row.append(node('small', 'command-error', error),
        button('重试', () => rpc('coordinator/retryCommand', {turnId:id}), 'subtle'));
    }
    row.append(button('撤回', () => rpc('coordinator/cancelCommand', {turnId:id}), 'subtle'));
    panel.append(row);
  }
}

function drawModelHeader() {
  const selected = modelSelection();
  const profile = profileFor(selected);
  const notice = $('#model-notice');
  if (!notice.hidden) {
    const issue = modelIssue(profile);
    notice.hidden = !issue;
    notice.querySelector('span').textContent = issue;
    notice.querySelector('button').textContent = profile ? '填写 API Key' : '选择模型';
  }
  const effort = effectiveEffort(profile, selected);
  const label = effortLabels[effort] || (effortLevels(profile?.provider,selected?.model).length ? '默认' : '');
  $('#effort-label').textContent = label;
  $('#model-label').textContent = profile ? modelCaption(selected.model) : (explicitModel() ? '重新选择模型' : '配置模型');
  const modelButton = $('.model-button');
  modelButton.title = profile ? [profile.name,selected.model,label].filter(Boolean).join(' · ') : '切换模型';
  modelButton.setAttribute('aria-label', '选择模型与思考强度 · '+modelButton.title);
  drawUsage(profile, selected);
}

function drawHeader() {
  const proj = activeProject();
  $('#title').textContent = current?.title ?? 'Agent';
  $('#welcome h1').textContent = superMode() ? '想让 Super Agent 跟进什么？' : '今天想做什么？';
  $('#prompt').placeholder = superMode() ? '交代任务，或安排一次回访' : '描述你的任务，或询问项目中的代码';
  $('#subtitle').textContent = superMode() ? '' : proj?.name ?? '';
  $('#choose-project span').textContent = proj?.name ?? '选择项目文件夹';
  $('#thread-actions').hidden = !current;
  const lastTurn = current?.turns.at(-1);
  const mode = (lastTurn?.status === 'running' && lastTurn.dispatchMode) || current?.mode || draftMode;
  $('#mode-label').textContent = modeOptions[mode][0];
  $('[data-action="mode-menu"]').disabled = running() || sending || !!current?.archived;
  drawModelHeader();
  const busy = running();
  $('.model-button').disabled = busy || sending || !!current?.archived;
  const skills = snapshot.extensions?.skills ?? [];
  const selectedSkill = skills.find(skill => skill.id === skillId);
  if (!selectedSkill) skillId = '';
  $('#team-toggle').setAttribute('aria-pressed', String(draftTeam));
  $('#team-toggle').disabled = busy;
  $('#skill-toggle').hidden = !skills.length;
  $('#skill-toggle').disabled = busy;
  $('#skill-label').textContent = selectedSkill?.name ?? '技能';
  drawPendingCommands();
  const sendButton = $('#composer .send[type=submit]');
  sendButton.hidden = busy && !superMode();
  sendButton.title = busy && superMode() ? '加入待派工列表' : '发送任务';
  sendButton.setAttribute('aria-label', sendButton.title);
  $('#composer .send[type=submit]').disabled = sending || !!current?.archived || (!$('#prompt').value.trim() && !draftImage);
  $('.stop').hidden = !busy;
  $('.stop').title = superMode() ? '停止当前指令' : '停止任务';
  $('.stop').setAttribute('aria-label', $('.stop').title);
  $('#prompt').disabled = !!current?.archived;
  $('#archived-message').hidden = !current?.archived;
  slash?.refresh();
  $('#status').textContent = busy && lastTurn?.modelRetry ? lastTurn.modelRetry : busy ? (compacting.has(current.id) || current.turns.at(-1)?.compacting ? '正在压缩上下文…' : current.turns.at(-1)?.waitingForAgents ? '正在等待子智能体报告…' : 'Agent 正在工作…') : (superMode() ? '全局对话' : current?.cwd ?? proj?.cwd ?? '');
  $('#review').disabled = !proj || busy;
}
function scrollBottom(force = false) {
  const el = $('#scroll');
  if (force || el.scrollHeight - el.scrollTop - el.clientHeight < 150) requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
}
function activityIndicator(label = 'thinking') {
  const indicator = node('span', 'thinking-indicator');
  indicator.setAttribute('aria-label', label);
  indicator.setAttribute('role', 'status');
  for (let index = 0; index < 3; index++) indicator.append(node('span', 'thinking-dot'));
  return indicator;
}
function renderReasoning(item, host) {
  host.classList.add('activity-item', 'reasoning');
  host.classList.toggle('thinking-live', item.status === 'running');
  host.dataset.status = item.status;
  const details = node('details', 'activity-details');
  const summary = activitySummary(item, 'thinking');
  details.open = false;
  details.append(summary);
  if (item.text?.trim()) details.append(node('div', 'activity-content reasoning-text', item.text));
  host.replaceChildren(details);
}
function activitySummary(item, label, hint = '') {
  const summary = node('summary', 'activity-summary');
  const glyph = node('span', 'activity-icon');
  glyph.innerHTML = icon(item.type === 'reasoning' ? 'sparkle' : (toolIcons[item.name] ?? 'terminal'));
  summary.append(glyph, node('span', 'activity-label', label));
  if (hint) summary.append(node('span', 'activity-hint', hint));
  if (item.status === 'running') summary.append(activityIndicator(item.type === 'reasoning' ? 'thinking' : '进行中'));
  if (item.status !== 'completed' || item.type !== 'reasoning') summary.append(node('small', 'activity-state', statusNames[item.status] ?? ''));
  const chevron = node('span', 'activity-chevron');
  chevron.innerHTML = icon('chevron-down');
  summary.append(chevron);
  return summary;
}
function renderItem(item, turn, threadId = current?.id) {
  if (item.type === 'reasoning' && item.status !== 'running' && !item.text?.trim()) return null;
  const host = node('div', 'item');
  if (threadId) host.dataset.owner=threadId;
  host.dataset.id = item.id;
  if (item.type === 'user') {
    host.className += ' message user';
    host.textContent = turn.heartbeat ? item.text.split('\n已查验的任务状态')[0] : item.text;
    if (turn.qqOrigin) host.prepend(node('small','dispatch-source','来自我的 QQ 私聊'));
    if (turn.dispatchMode) host.prepend(node('small', 'dispatch-source', 'Super Agent 派发 · ' + modeOptions[turn.dispatchMode][0]));
    if (turn.heartbeat) host.classList.add('heartbeat-message');
    if (item.image) {
      const image = node('img', 'user-image');
      image.alt = '用户上传的图片';
      image.src = item.image;
      host.append(image);
    }
  } else if (item.type === 'assistant') {
    host.className += ' message assistant';
    if (turn.assignmentReport) {
      const source = turn.assignmentReport;
      const link = node(source.link ? 'a' : 'span', 'dispatch-source', (source.label || '本机 Agent 回报')+' · '+(source.title || '任务记录'));
      if (source.link) link.setAttribute('href', source.link);
      host.append(link);
      const split=item.text?.indexOf('\n\n') ?? -1;
      if (turn.id.startsWith('goal-') && split>0) {
        host.append(node('div','assignment-result',item.text.slice(0,split)));
        const details=node('details','assignment-checks');
        details.append(node('summary','','逐项验收记录'),node('div','assignment-result',item.text.slice(split+2)));
        host.append(details);
      } else host.append(node('div','assignment-result',item.text));
      return host;
    }
    host.innerHTML = DOMPurify.sanitize(marked.parse(item.text ?? ''), { ALLOWED_TAGS: ['p','br','strong','em','del','blockquote','ul','ol','li','pre','code','h1','h2','h3','h4','hr','table','thead','tbody','tr','th','td','a'], ALLOWED_ATTR: ['href'], ALLOW_DATA_ATTR: false });
    const paths = [...turnFilePaths(turn, true)];
    for (const code of host.querySelectorAll('code')) {
      if (code.closest('pre, a')) continue;
      const name = code.textContent.trim();
      if (!name || /[\r\n]/.test(name)) continue;
      const matches = paths.filter(path => path === name || path.endsWith('/' + name));
      const direct = /^[^\s<>:"|?*]+\.[\w-]{1,12}$/.test(name);
      const path = paths.includes(name) ? name : matches.length === 1 ? matches[0] : !matches.length && direct ? name : null;
      if (path) {
        const link = node('a', 'file-reference');
        link.setAttribute('href', path.split('/').map(encodeURIComponent).join('/'));
        link.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void openProjectFile(path, undefined, workspaceOwner(turn, path, threadId)); });
        code.replaceWith(link);
        link.append(code);
      }
    }
  } else if (item.type === 'reasoning') {
    renderReasoning(item, host);
  } else {
    host.classList.add('activity-item');
    host.dataset.status = item.status;
    const hint = item.args?.path || item.args?.executable || item.args?.query || '';
    const output = item.text || (item.status === 'running' || item.status === 'waiting' ? JSON.stringify(item.args, null, 2) : '（无输出）');
    const details = node('details', 'activity-details tool');
    details.open = false;
    const content = node('div', 'activity-content tool-content');
    if (item.permissionReview) content.append(node('p','', (item.permissionReview.approved ? 'Super Agent 已批准 · ' : 'Super Agent 已审核 · ')+item.permissionReview.reason));
    content.append(node('pre', '', output));
    details.append(activitySummary(item, item.label ?? toolTitles[item.name] ?? item.name, hint), content);
    host.append(details);
    if (item.request && item.status === 'waiting') {
      const req = item.request;
      const card = node('div', 'approval');
      const controls = node('div', 'tool-controls');
      if (item.permissionReview) card.append(node('p','','Super Agent 已审核，需要你确认此次操作。'));
      const id = threadId;
      const reply = async value => { await rpc('request/reply', { id, requestId: req.id, value }); };
      if (req.type === 'question') {
        const answer = node('input');
        answer.placeholder = '输入回复';
        card.append(node('p', '', req.question), answer);
        controls.append(button('回复', () => reply(answer.value), 'accent-button'));
      } else {
        if (req.type === 'mcp') {
          card.append(node('p', '', '批准调用 ' + req.server + ' · ' + req.tool + '？'), node('pre', '', JSON.stringify(req.input, null, 2)));
        } else if (req.type === 'file') {
          card.append(node('p', '', '批准访问项目外文件？'), node('pre', '', (toolTitles[req.name] ?? req.name) + ' · ' + req.path));
        } else {
          card.append(node('p', '', req.system ? '批准以系统权限运行此命令（可访问项目外文件和网络）？' : '批准在此项目中执行命令？'), node('pre', '', JSON.stringify([req.executable, ...(req.args ?? [])]) + '\n' + req.cwd));
        }
        controls.append(button('批准一次', () => reply(true), 'accent-button'), button('拒绝', () => reply(false), 'subtle'));
      }
      card.append(controls);
      host.append(card);
    }
    if (item.status === 'completed' && item.name === 'browser') {
      let result;
      try { result=JSON.parse(item.text); } catch {}
      if (result?.path) host.append(button('查看浏览器截图', () => openProjectFile(result.path,undefined,threadId), 'subtle preview-file-action'));
      else if (result?.tab_id) host.append(button('查看浏览器标签页', () => browser.open(result.address,threadId,result.tab_id), 'subtle preview-file-action'));
    }
    if (item.status === 'completed' && ['read_file', 'write_file', 'edit_file'].includes(item.name) && item.args?.path) {
      host.append(button('在右侧预览 · ' + item.args.path.split('/').pop(), () => openProjectFile(item.args.path, undefined, workspaceOwner(turn, item.args.path, threadId)), 'subtle preview-file-action'));
    }
  }
  return host;
}
function renderPlan(steps) {
  if (!steps?.length) return node('div', 'plan');
  const plan = node('details', 'plan activity-details');
  const summary = node('summary', 'activity-summary');
  const glyph = node('span', 'activity-icon');
  glyph.innerHTML = icon('layers');
  summary.append(glyph, node('span', 'activity-label', '更新计划'));
  const status = steps.every(step => step.status === 'completed') ? '完成' :
    (steps.some(step => step.status === 'inProgress') ? '进行中' : '待处理');
  summary.append(node('small', 'activity-state', status));
  const chevron = node('span', 'activity-chevron');
  chevron.innerHTML = icon('chevron-down');
  summary.append(chevron);
  const content = node('div', 'activity-content plan-content');
  for (const step of steps) content.append(node('div', '', ({ completed: '✓ ', inProgress: '◉ ', pending: '○ ' })[step.status] + step.text));
  plan.append(summary, content);
  return plan;
}
const openAgents = new Map();
function turnFilePaths(turn, includeReads = false) {
  const paths = new Set();
  function collect(step, path) {
    if (step.status === 'completed' && typeof path === 'string' &&
        (step.name === 'write_file' || step.name === 'edit_file' || (includeReads && step.name === 'read_file'))) paths.add(path);
  }
  for (const item of turn.items) {
    collect(item, item.args?.path);
    for (const agent of item.agents ?? []) {
      for (const entry of agent.entries ?? []) collect(entry, entry.path);
    }
  }
  return paths;
}

function openAgent(agent) {
  const graph = current?.turns.flatMap(turn => turn.items)
    .find(entry => entry.agents?.some(child => child.id === agent.id));
  agent = { ...agent, graphAgents: agent.graphAgents ?? graph?.agents };
  const key = current.id + ':' + agent.id;
  openAgents.set(key, agent);
  dock.open('agent', agent.id, agent.role, () => {
    if (activeAgentId !== key) $('#agent-log').replaceChildren();
    activeAgentId = key;
    renderAgent(openAgents.get(key));
  }, () => openAgents.delete(key));
}

function renderAgent(agent) {
  const log = $('#agent-log');
  const follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 60;
  $('#agent-title').textContent = agent.role;
  $('#agent-status').textContent = statusNames[agent.status];
  const expanded = new Set([...log.querySelectorAll('details[open]')].map(el => el.dataset.index));
  const fragment = document.createDocumentFragment();
  fragment.append(node('h4', '', '分配的任务'), node('div', 'agent-message', agent.task));
  if (agent.writeDirectory) fragment.append(node('small', 'agent-dependencies', '负责目录 · ' + agent.writeDirectory + '/'));
  if (agent.dependsOn?.length) {
    const dependencies = agent.dependsOn.map(key => agent.graphAgents?.find(entry => entry.key === key)?.role ?? key);
    fragment.append(node('small', 'agent-dependencies', '依赖 · ' + dependencies.join('、')));
  }
  if (agent.blockedBy) fragment.append(node('small', 'agent-dependencies', '未运行 · 依赖「' +
    (agent.graphAgents?.find(entry => entry.key === agent.blockedBy)?.role ?? agent.blockedBy) + '」未完成'));
  if (agent.startedAt) fragment.append(node('small', 'agent-dependencies', '运行时间 · ' +
    (((agent.finishedAt ?? Date.now()) - agent.startedAt) / 1000).toFixed(1) + ' 秒'));
  if (agent.sources?.length) fragment.append(node('small', '', '参考报告 · ' + agent.sources.map(source => source.role).join('、')));
  for (const [index, entry] of (agent.entries ?? []).entries()) {
    if (entry.type === 'assistant') fragment.append(node('p', 'agent-message', entry.text));
    else {
      const detail = node('details', 'agent-step');
      detail.dataset.index = String(index);
      detail.open = expanded.has(String(index));
      detail.append(node('summary', '', [entry.label ?? toolTitles[entry.name] ?? entry.name, entry.path, statusNames[entry.status]].filter(Boolean).join(' · ')),
        node('pre', '', entry.text));
      if (entry.status === 'completed' && ['write_file', 'edit_file'].includes(entry.name) && entry.path) {
        detail.append(button('在右侧预览 · ' + entry.path.split('/').pop(), () => openProjectFile(entry.path, undefined, workspaceOwner(turn, entry.path, threadId)), 'subtle preview-file-action'));
      }
      fragment.append(detail);
    }
  }
  if (agent.text && (!agent.entries?.length || agent.status !== 'completed')) fragment.append(node('p', 'agent-message', agent.text));
  log.replaceChildren(fragment);
  if (follow) log.scrollTop = log.scrollHeight;
}

function renderAgentGraph(graph) {
  const host = node('div', 'agent-graph');
  const agents = graph.agents ?? [];
  const starts = agents.map(agent => agent.startedAt ?? agent.queuedAt).filter(Number.isFinite);
  const ends = agents.map(agent => agent.finishedAt ?? (agent.status === 'running' ? Date.now() : agent.queuedAt)).filter(Number.isFinite);
  const first = Math.min(...starts), last = Math.max(...ends), span = Math.max(1, last - first);
  host.setAttribute('aria-label', '多智能体任务依赖和并行时间线');
  for (const agent of agents) {
    const row = node('div', 'agent-lane');
    const label = button(agent.role + ' · ' + statusNames[agent.status],
      () => openAgent({ ...agent, graphAgents: agents }), 'agent-lane-label');
    const track = node('span', 'agent-lane-track');
    const start = agent.startedAt ?? agent.queuedAt;
    const end = agent.finishedAt ?? Date.now();
    const bar = node('span', 'agent-lane-bar ' + agent.status);
    bar.style.left = Math.max(0, ((start - first) / span) * 100) + '%';
    bar.style.width = Math.max(3, ((Math.max(20, end - start)) / span) * 100) + '%';
    bar.title = [agent.role, statusNames[agent.status], agent.dependsOn?.length ? '依赖 ' + agent.dependsOn.map(key =>
      agents.find(entry => entry.key === key)?.role ?? key).join('、') : '无前置依赖'].join(' · ');
    if (agent.startedAt) track.append(bar);
    row.append(label, track);
    if (agent.dependsOn?.length) row.append(node('small', 'agent-lane-dependencies',
      '← ' + agent.dependsOn.map(key => agents.find(entry => entry.key === key)?.role ?? key).join('、')));
    host.append(row);
  }
  return host;
}

function renderTurn(el, turn, changedId) {
  const previous = new Map([...el.querySelectorAll('.item')].map(item => [item.dataset.id, item]));
  const expanded = new Set([...el.querySelectorAll('details[open][data-group]')].map(group => group.dataset.group));
  const planOpen = el.querySelector('.plan.activity-details')?.open;
  const fragment = document.createDocumentFragment();
  let activities = [];
  function flush() {
    if (!activities.length) return;
    const group = node('details', 'activity-group');
    group.dataset.group = activities[0].item.id;
    group.open = expanded.has(group.dataset.group);
    const summary = node('summary');
    const titles = new Set();
    const agents = [];
    let waiting = false;
    for (const { item, element } of activities) {
      titles.add(item.type === 'reasoning' ? 'thinking' : item.label ?? toolTitles[item.name] ?? item.name);
      waiting ||= item.status === 'waiting';
      group.append(element);
      if (item.agents) agents.push(...item.agents);
      if (item.agentGraph) group.append(renderAgentGraph(item));
      if (item.name === 'update_plan' && item.id === lastPlan && turn.plan?.length) {
        const plan = renderPlan(turn.plan);
        plan.open = !!planOpen;
        group.append(plan);
      }
    }
    summary.textContent = [...titles].join(' · ');
    if (activities.some(({ item }) => item.status === 'running')) summary.append(activityIndicator('进行中'));
    if (waiting) group.open = true;
    group.prepend(summary);
    fragment.append(group);
    if (agents.length) {
      const row = node('div', 'agent-links');
      for (const agent of agents) {
        const link = button(agent.role + ' · ' + statusNames[agent.status], () => {
          const latest = turn.items.flatMap(item => item.agents ?? []).find(entry => entry.id === agent.id);
          if (latest) openAgent(latest);
        }, 'agent-link');
        link.dataset.agent = agent.id;
        row.append(link);
      }
      fragment.append(row);
    }
    activities = [];
  }
  const finalAnswer = turn.items.findLast(item => item.type === 'assistant');
  const lastPlan = turn.items.findLast(item => item.name === 'update_plan')?.id;
  for (const item of turn.items) {
    if (item.internal || turn.dispatchHandoff && item===finalAnswer) continue;
    const old = previous.get(item.id);
    const element = old && item.id !== changedId ? old : renderItem(item, turn);
    if (!element) continue;
    if (old && element !== old) {
      const detail = element.querySelector('details');
      if (detail) detail.open = !!old.querySelector('details')?.open;
    }
    if (item.type === 'tool' || item.type === 'reasoning') activities.push({ item, element });
    else {
      flush();
      element.classList.toggle('final-answer', item === finalAnswer);
      fragment.append(element);
      if (item.type === 'user' && turn.projectStages?.length) {
        const preview = node('details', 'plan dispatch-estimate');
        preview.dataset.group = 'dispatch-estimate';
        preview.open = expanded.has(preview.dataset.group);
        preview.append(node('summary', '', '派工阶段预估'));
        for (const stage of turn.projectStages) {
          preview.append(node('div', '', stage.name + ' · ' + stage.seconds + ' 秒 · ' + stage.risk));
        }
        fragment.append(preview);
      }
      if (item.type === 'user' && turn.startedAt && turn.finishedAt) {
        const seconds = Math.max(0, Math.round((turn.finishedAt - turn.startedAt) / 1000));
        const duration = button('用时 ' + (seconds >= 60 ? Math.floor(seconds / 60) + '分钟 ' : '') + seconds % 60 + '秒', () => {
          const collapsed = el.classList.toggle('hide-process');
          duration.setAttribute('aria-expanded', String(!collapsed));
        }, 'turn-duration');
        duration.setAttribute('aria-label', '展开或收起本轮过程');
        duration.setAttribute('aria-expanded', String(!el.classList.contains('hide-process')));
        fragment.append(duration);
      }
    }
  }
  flush();
  if (!lastPlan && turn.plan?.length) fragment.append(renderPlan(turn.plan));
  const outputs = turnFilePaths(turn);
  if (outputs.size && turn.status !== 'running') {
    const row = node('div', 'output-files');
    for (const path of outputs) row.append(button(path, () => openProjectFile(path, undefined, workspaceOwner(turn, path, current?.id)), 'file-output'));
    fragment.append(row);
  }
  if (turn.error) {
    const errors={'fetch failed':'网络请求失败，此轮已结束。', 'The operation was aborted due to timeout':'请求超时，此轮已结束。'};
    fragment.append(node('div','turn-error',Object.hasOwn(errors,turn.error) ? errors[turn.error] : turn.error));
  }
  el.replaceChildren(fragment);
}

function drawConversation() {
  reviewFiles.drawBadge();
  $('#welcome').hidden = !!current?.turns.length;
  const transcript = $('#transcript');
  const expanded = new Set([...transcript.querySelectorAll('details[data-source][open]')].map(el=>el.dataset.source));
  transcript.replaceChildren();
  const timelines = new Map();
  const turns = current?.turns ?? [];
  const goals = new Map(turns.filter(t=>t.goalReview).map(t=>[t.id,null]));
  for (const turn of turns) {
    const source = assignmentSource(turn);
    if (goals.has(source) && finalGoalReport(turn,source)) goals.set(source,turn.id);
  }
  for (const turn of turns) {
    if (turn.internalReport) continue;
    const el = node('article', 'turn');
    el.dataset.turn = turn.id;
    renderTurn(el, turn);
    const source = assignmentSource(turn);
    if (!goals.has(source) || goals.get(source)===turn.id || turn.assignmentReport?.label==='需要你处理') {
      transcript.append(el);
      continue;
    }
    let group = timelines.get(source);
    if (!group) {
      group = node('details','activity-group assignment-timeline');
      group.dataset.source = source;
      group.open = expanded.has(source);
      group.append(node('summary'));
      timelines.set(source,group);
      transcript.append(group);
    }
    group.append(el);
    group.firstChild.textContent = '执行记录（'+(group.childElementCount-1)+'） · '+(turn.assignmentReport?.label || '心跳回访');
  }
  drawHeader();
}
async function refresh() {
  snapshot = await rpc('workspace/read');
  if (!projectId && !superMode()) projectId = snapshot.workspaceId;
  drawSidebar();
  drawHeader();
}
function clearDraft() {
  slash.close();
  $('#model-notice').hidden = true;
  $('#prompt').value = '';
  draftImage = null;
  $('#image-input').value = '';
  $('#draft-image').replaceChildren();
  $('#draft-image').hidden = true;
}
function newView(id = projectId) {
  localStorage.setItem('agentSurface', 'agent');
  revision++;
  draftMode = 'workspace';
  current = null;
  draftModel = null;
  switchDock(null);
  projectId = id;
  clearDraft();
  drawSidebar();
  drawConversation();
  $('#prompt').focus();
}
async function selectThread(id) {
  const sequence = ++revision;
  const thread = await rpc('thread/read', { id });
  if (sequence !== revision) return;
  if (thread.parentId) {
    if (current?.id !== thread.parentId) await selectThread(thread.parentId);
    if (current?.id === thread.parentId) await side.open(thread);
    return;
  }
  const changed = current?.id !== thread.id;
  current = thread;
  localStorage.setItem('agentSurface', superMode() ? 'super' : 'agent');
  projectId = thread.projectId ?? null;
  if (changed) switchDock(thread.id);
  clearDraft();
  drawSidebar();
  drawConversation();
  scrollBottom(true);
}
async function openProject() {
  const result = await rpc('project/add');
  if (!result) return false;
  await refresh();
  newView(result.id);
  return true;
}
let starting;
async function ensureThread() {
  if (current) return current;
  const version = revision;
  if (starting?.version !== version) {
    const promise = rpc('thread/start', { projectId: projectId ?? snapshot.workspaceId, mode: draftMode, modelSelection: draftModel });
    starting = { version, promise };
  }
  const request = starting;
  try {
    const thread = await request.promise;
    if (revision !== version) return null;
    if (!current) {
      current = thread;
      projectId = thread.projectId;
      switchDock(thread.id);
      drawSidebar();
      drawHeader();
    }
    return current;
  } finally { if (starting === request) starting = null; }
}
function createProject() {
  const dialog = $('#project-dialog');
  dialog.querySelector('small').textContent = snapshot.projects.find(p => p.id === snapshot.workspaceId)?.cwd ?? '';
  dialog.querySelector('input').value = '';
  dialog.showModal();
}
async function send(review = false, reviewRef) {
  if (sending || (running() && !superMode()) || current?.archived) return;
  const text = reviewRef ? '审查当前提交相对于 ' + reviewRef + ' 的更改，列出有证据的问题、文件和行号。' : review ? '审查本项目的本地变更，按影响程度列出问题，并标明文件和行号。' : $('#prompt').value.trim();
  if (!text && !draftImage) return;
  const command = !review && !draftImage && messageCommand(text);
  const profile = profileFor(modelSelection());
  if (command && (command === 'inbox' || text.startsWith('/') || modelIssue(profile))) {
    clearDraft(); drawHeader();
    await features.messaging(command === 'inbox' ? undefined : command);
    return;
  }
  if (modelIssue(profile)) {
    $('#model-notice').hidden = false;
    drawHeader();
    return;
  }
  sending = true;
  drawHeader();
  try {
    const thread = await ensureThread();
    if (!thread) return;
    const id = thread.id;
    const image = review ? null : draftImage;
    let requestId;
    if (superMode()) {
      if (!submittedDraft || submittedDraft.text !== text || submittedDraft.image !== image) {
        submittedDraft = {text, image, id:crypto.randomUUID()};
      }
      requestId = submittedDraft.id;
    }
    const receipt = await rpc('turn/start', { id, requestId, text, image, review, reviewRef, team: draftTeam, skillId });
    submittedDraft = undefined;
    if (current?.id === id && (review || ($('#prompt').value.trim() === text && draftImage === image))) {
      clearDraft();
      if (receipt.status !== 'queued') scrollBottom(true);
    }
    await refresh();
  } finally { sending = false; drawHeader(); }
}
function showMenu(anchor, entries) {
  const popup = $('#popup');
  popup.replaceChildren(...entries.map(([title, action]) => button(title, async () => { popup.hidden = true; await action(); })));
  popup.hidden = false;
  const rect = anchor.getBoundingClientRect();
  popup.style.left = Math.max(8, Math.min(innerWidth - popup.offsetWidth - 8, rect.left)) + 'px';
  popup.style.top = (rect.bottom + popup.offsetHeight < innerHeight - 6 ? rect.bottom + 4 : rect.top - popup.offsetHeight - 4) + 'px';
}
async function changeMode(mode) {
  if (running()) throw new Error('请在任务结束后切换权限');
  if (current) { await rpc('thread/mode', { id: current.id, mode }); current.mode = mode; }
  if (!current) draftMode = mode;
  drawHeader();
}
async function changeArchive(archived) {
  if (!current) return;
  await rpc('thread/archive', { id: current.id, archived });
  if (archived) newView();
  else current.archived = false;
  await refresh();
  drawConversation();
}
const changes=changedFiles({node,button,rpc,errorText});
const reviewFiles=turnReview({$,node,button,current:()=>current,open:openRound,workspace:openChanges});
function openRound(turnId,path) {
  if (!current) return;
  const id=current.id;
  return dock.open('diff','round:'+id,'变更',()=>{
    if (current?.id!==id) return;
    reviewFiles.drawPanel(turnId,path);
    path=undefined;
  });
}
function chooseDockProject(anchor,open) {
  return showMenu(anchor,snapshot.projects.map(p=>[p.name,()=>open(p)]));
}
function openChanges(id,title='文件变更') {
  return dock.open('diff',id,title,()=>changes.mount($('#git-diff'),id));
}
async function selectModel(selection) {
  const thread = current;
  if (!thread) {
    draftModel = selection;
    drawModelHeader();
    return;
  }
  if (selection) thread.modelSelection = selection;
  else delete thread.modelSelection;
  drawModelHeader();
  try {
    await rpc('thread/model', {id:thread.id, selection});
  } catch (error) {
    // Another slider event may already have committed a newer selection.
    const saved = await rpc('thread/read', {id:thread.id});
    if (current===thread && thread.modelSelection===(selection ?? undefined)) {
      thread.modelSelection = saved.modelSelection;
      drawModelHeader();
    }
    throw error;
  }
}
function renderSearch() {
  const query = $('#thread-filter').value.toLowerCase();
  const list = snapshot.threads.filter(t => !t.parentId && t.archived === filterArchive && t.title.toLowerCase().includes(query));
  $('#search-results').replaceChildren(...list.map(t => button(t.title, async () => {
    $('#threads-dialog').close();
    await selectThread(t.id);
  })));
  if (!list.length) $('#search-results').append(node('p', 'empty-note', '没有匹配的会话'));
}
function search(archived) {
  filterArchive = archived;
  $('#threads-heading').textContent = archived ? '已归档会话' : '搜索会话';
  $('#thread-filter').value = '';
  renderSearch();
  $('#threads-dialog').showModal();
}
const features = featureActions({ rpc, node, button, errorText, projects: () => snapshot.projects, activeProject: () => projectId, openThread: selectThread, openProject });
const models = modelActions({
  rpc, node, errorText, settings: () => snapshot.modelSettings, selection: modelSelection,
  update: modelSettings => { snapshot.modelSettings = modelSettings; drawHeader(); },
  reportError:error=>toast(errorText(error)), select: selectModel, followingDefault: () => !explicitModel()?.profileId,
});
let folderRevision = 0;
const dock = createDock({ $, button, node, syncBounds: () => browser.bounds(), changed(type) {
  folderRevision++;
  changes.reset();
  reviewFiles.reset();
  files.cancelPending();
  if (type !== 'agent') activeAgentId = null;
  $('#file-toggle').setAttribute('aria-pressed', String(!!type));
  $('#diff-toggle').setAttribute('aria-pressed', String(type === 'diff'));
  $('#preview-toggle').setAttribute('aria-pressed', String(type === 'preview'));
  browser.bounds();
} });
const files = filePanel({ $, node, rpc, project: resource, ensureProject: ensureThread, dock, showMenu, toast });
function switchDock(id) {
  files.reset();
  void Promise.resolve(dock.switchTo(id)).catch(error => toast(errorText(error)));
}
async function openFolder(path = '.', id = current?.id) {
  if (superMode() && id===current.id) return chooseDockProject($('#file-toggle'),p=>openFolder(path,p.id));
  if (!id) return;
  const owner=resource(id);
  const title = path === '.' ? owner.name || owner.title : path.split('/').pop();
  await dock.open('folder', id+':'+path, title, async () => {
    const version = ++folderRevision;
    const pane = $('#folder-panel');
    const section=node('section','folder-changes');
    pane.replaceChildren(section,node('h4','',path === '.' ? title : path));
    void changes.mount(section,id,path);
    const entries = await rpc('folder/list', { id, path });
    if (version !== folderRevision) return;
    if (!entries.length) pane.append(node('p', 'empty-note', '空文件夹'));
    const list = document.createDocumentFragment();
    for (const entry of entries) {
      const row = button(entry.name, () => entry.directory ? openFolder(entry.path,id) : openProjectFile(entry.path,undefined,id), 'folder-entry');
      row.insertAdjacentHTML('afterbegin', icon(entry.directory ? 'folder' : 'edit'));
      list.append(row);
    }
    pane.append(list);
  });
}
function workspaceOwner(turn, path, threadId) {
  for (const workspace of [...(turn?.workspaces ?? []), ...(turn?.upstreamWorkspaces ?? [])]) {
    if (typeof workspace.cwd === 'string' && (path === workspace.cwd || path.startsWith(workspace.cwd.replace(/\/$/, '') + '/'))) {
      return workspace.id;
    }
  }
  return threadId;
}
function openProjectFile(path, line, ownerId = current?.id) {
  return /\.html?$/i.test(path) ? browser.open(path, ownerId) : files.open(path, line, ownerId);
}
const ensureProject = ensureThread;
const browser = browserPanel({ $, dock, projectId: id => id ?? current?.id, ensureProject, toast, esc });
const openHome = launcher({ $, node, button, dock, rpc, project:()=>superMode() ? null : resource(), openFile: openProjectFile, openFolder, showChanges:(host,id)=>{
  if (id) return changes.mount(host,id);
  if (superMode()) host.append(node('div','launch-heading','查看项目变更'),...snapshot.projects.map(p=>
    button(p.name,()=>openChanges(p.id,p.name+' · 变更'),'folder-entry')));
}, openWeb: browser.open, sites: browser.sites,
  sideHistory: () => snapshot.threads.filter(t => t.parentId === current?.id && !t.archived), openSide: selectThread, esc });
const terminal = terminalPanel({ $, node, dock, rpc, project: resource, ensureProject, esc });
const side = sideChats({ $, node, button, dock, rpc, project: activeProject, ensureProject, parent: () => current?.id,
  selection: modelSelection, modelIssue: s => modelIssue(profileFor(s)), renderItem, esc, errorText });
const actions = {
  surface: anchor => showMenu(anchor, [['Agent', () => changeSurface(false)], ['Super Agent', () => changeSurface(true)]]),
  ...files.actions, 'agent-close': dock.close,
  files: async () => { if (await ensureThread()) return !$('#dock').hidden ? dock.hide() : dock.size ? dock.restore() : openHome(); },
  'file-hide': dock.hide, 'file-expand': dock.toggleExpand,
  'dock-add': openHome, 'launch-chat': () => side.open(), 'launch-terminal': terminal.open, 'launch-folder': () => openFolder(),
  'launch-more': el => showMenu(el, [
    ['会话文件夹', () => openFolder()], ['打开文件…', files.actions['file-pick']], ['打开 HTML 预览…', browser.pick],
  ]),
  'resolve-model': () => {
    const profile = profileFor(modelSelection());
    if (profile) models.editCredentials(profile);
    else models.pick();
  },
  'chat-windows': () => features.windows(),
  messaging: () => features.messaging(),
  events: () => features.events(),
  'work-review': () => {
    const prompt = $('#prompt');
    const question = '请总结最近七天各项目的工作、未解决的事项和相关记忆，并引用原始记录。';
    if (!prompt.value.includes(question)) prompt.value = [prompt.value, question].filter(Boolean).join('\n\n');
    drawHeader(); prompt.focus();
  },
  extensions: features.extensions, cloud: features.cloud, automations: features.automations,
  team: () => { draftTeam = !draftTeam; drawHeader(); },
  skills: el => showMenu(el, [
    ['不使用技能', () => { skillId = ''; drawHeader(); }],
    ...(snapshot.extensions?.skills ?? []).map(skill => [skill.name + ' · ' + skill.plugin, () => { skillId = skill.id; drawHeader(); }]),
  ]),
  sidebar() {
    const collapsed = document.body.classList.toggle('sidebar-hidden');
    $('#sidebar').hidden = collapsed;
    $('#show-sidebar').hidden = !collapsed;
    requestAnimationFrame(browser.bounds);
  },
  new: () => newView(), open: () => openProject(), 'new-project': createProject, settings: models.open, 'model-picker': models.pick,
  search: () => search(false), 'archive-list': () => search(true),
  'project-menu': el => !snapshot.projects.length ? openProject() : showMenu(el, [
    ...snapshot.projects.map(p => [p.name, () => newView(p.id)]),
    ['新建项目…', createProject], ['打开已有项目文件夹…', () => openProject()],
    ['更换默认工作区…', async () => {
      const root = await rpc('workspace/choose');
      if (root) { await refresh(); newView(root.id); }
    }],
  ]),
  'thread-menu': el => showMenu(el, [
    ['重命名', () => { $('#rename').elements.title.value = current.title; $('#rename-dialog').showModal(); }],
    ['复制会话', async () => { const t = await rpc('thread/fork', { id: current.id }); await refresh(); await selectThread(t.id); }],
    [current.archived ? '恢复会话' : '归档会话', () => changeArchive(!current.archived)],
    ['在访达中显示会话文件夹', () => rpc('project/reveal', { id: current.id })],
  ]),
  'mode-menu': el => {
    const entries = Object.entries(modeOptions);
    showMenu(el, entries.map(([mode, [label]]) => [label, () => changeMode(mode)]));
    const popup = $('#popup');
    popup.prepend(node('div', 'permission-heading', '应如何批准 Agent 操作？'));
    popup.querySelectorAll('button').forEach((row, index) => {
      const [mode, [, description]] = entries[index];
      row.className = 'permission-option';
      row.dataset.mode = mode;
      row.insertAdjacentHTML('afterbegin', icon(({workspace:'hand', auto:'terminal', full:'shield', readOnly:'file-search'})[mode]));
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', String(mode === (current?.mode ?? draftMode)));
      row.append(node('small', '', description));
    });
    popup.style.top = Math.max(4, el.getBoundingClientRect().top - popup.offsetHeight - 6) + 'px';
  },
  stop: () => rpc('turn/interrupt', { id: current.id, turnId:compacting.has(current.id) ? null : current.turns.at(-1)?.id }), attach: () => $('#image-input').click(),
  restore: () => changeArchive(false), 'close-dialog': el => el.closest('dialog').close(),
  diff: async anchor => {
    if (!$('#diff-panel').hidden) return dock.close();
    if (superMode()) return chooseDockProject(anchor,p=>openChanges(p.id,p.name+' · 变更'));
    const thread=await ensureThread();
    if (thread) {
      const round=thread.turns.findLast(t=>t.fileChanges?.length);
      return round ? openRound(round.id) : openChanges(thread.id);
    }
  },
  review: () => send(true),
  preview: async () => { if (await ensureThread()) return browser.toggle(); }, 'preview-pick': browser.pick,
  'preview-close': dock.close,
  'preview-back': browser.back,
  'preview-forward': browser.forward,
  'preview-reload': browser.reload,
};
document.addEventListener('click', esc(async e => {
  const action = e.target.closest('[data-action]');
  if (!e.target.closest('#popup')) $('#popup').hidden = true;
  if (action) { await actions[action.dataset.action]?.(action); return; }
  const template = e.target.closest('[data-template]')?.dataset.template;
  if (template) { $('#prompt').value = template; $('#prompt').focus(); drawHeader(); }
}));
document.addEventListener('click', e => {
  const link = e.target.closest('.message a');
  if (!link) return;
  e.preventDefault();
  void esc(async () => {
    const href = link.getAttribute('href');
    if (href?.startsWith('#work/')) {
      const [,threadId,turnId] = href.split('/').map(decodeURIComponent);
      const record = await rpc('thread/read', {id:threadId});
      if (!record.turns.some(t=>t.id===turnId)) {
        const overview = await rpc('coordinator/overview');
        const beat = overview.heartbeats.find(b=>b.threadId===threadId && b.turnId===turnId);
        if (!beat || beat.taskStatus==='deleted') throw Error('原任务已不存在');
        await changeSurface(true);
        if ($('#sidebar').hidden) actions.sidebar();
        showCoordinator(overview,snapshot.projects,beat.id);
        return;
      }
      if (threadId !== current?.id) {
        if (superMode()) await changeSurface(false,threadId);
        else if (record.kind === 'coordinator') await changeSurface(true);
        else await selectThread(threadId);
      }
      requestAnimationFrame(()=>document.querySelector('[data-turn="'+CSS.escape(turnId)+'"]')?.scrollIntoView({block:'start'}));
      return;
    }
    if (/^https?:\/\//i.test(href)) return browser.open(href);
    if (href && !/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)) {
      const [name, anchor] = href.split('#');
      let path = decodeURIComponent(name);
      const suffix = path.match(/:(\d+)(?::\d+)?$/);
      if (suffix) path = path.slice(0, -suffix[0].length);
      const line = Number(suffix?.[1] ?? anchor?.match(/^L(\d+)/)?.[1]);
      await openProjectFile(path,line,link.closest('[data-owner]')?.dataset.owner ?? current?.id);
    }
  })();
});
function commandDialog(title, ...content) {
  $('#command-heading').textContent = title;
  $('#command-body').replaceChildren(...content);
  $('#command-dialog').showModal();
}
function replyQuestion(threadId, request) {
  const field = node('textarea');
  field.setAttribute('aria-label', request.question);
  field.maxLength = 8000;
  const submit = button('回复执行代理', async () => {
    await rpc('request/reply', { id:threadId, requestId:request.id, value:field.value });
    $('#command-dialog').close();
    await refresh();
  }, 'accent-button');
  submit.disabled = true;
  field.oninput = () => { submit.disabled = !field.value.trim(); };
  commandDialog('回答任务问题', node('p', '', request.question), field, submit);
  field.focus();
}
function showStatus() {
  const selected = modelSelection();
  const { m, used, limits } = usageState(profileFor(selected), selected);
  const rates = Object.entries(m?.rateLimits || {}).map(([name, value]) => name + '　' + value);
  const list = node('dl');
  for (const [label, value] of [
    ['聊天 ID', current?.id ?? '尚未创建'], ['模型', selected?.model ?? '尚未选择'],
    ['上下文', (used == null ? '暂无用量' : ((m.contextEstimated || m.input == null) ? '约 ' : '') + used.toLocaleString()) + ' / ' + (limits?.window?.toLocaleString() ?? '未知') + ' tokens'],
    ['最近请求', m?.input == null ? '暂无用量' : '输入 ' + m.input + ' · 缓存读取 ' + (m.cached ?? '—') + ' · 输出 ' + (m.output ?? '—')],
    ['速率限制', rates.join('\n') || '供应商未提供'],
  ]) list.append(node('dt', '', label), node('dd', '', value));
  commandDialog('状态', list);
}
function showFeedback() {
  const id = current?.id, field = node('textarea');
  field.setAttribute('aria-label', '聊天反馈');
  field.placeholder = '描述问题或建议…';
  field.maxLength = 8000;
  const save = button('导出反馈…', async () => {
    if (await rpc('feedback/export', { id, text: field.value })) $('#command-dialog').close();
  }, 'accent-button');
  save.disabled = true;
  field.oninput = () => { save.disabled = !field.value.trim(); };
  commandDialog('聊天反馈', field, save);
  field.focus();
}
function confirmDelete() {
  const thread = current;
  const dialog = $('#command-dialog');
  const controls = node('div', 'dialog-actions');
  controls.append(button('取消', () => dialog.close(), 'subtle'), button('永久删除', async () => {
    await rpc('thread/delete', { id: thread.id });
    dock.forget(thread.id);
    dialog.close();
    if (current?.id === thread.id) newView(thread.projectId);
    await refresh();
  }, 'accent-button'));
  commandDialog('永久删除聊天？', node('p', '', '“' + thread.title + '”及其侧边聊天记录将被永久删除。项目文件会保留。'), controls);
  controls.firstChild.focus();
}
slash = slashMenu({
  input: $('#prompt'), menu: $('#slash-menu'), changed: drawHeader, onError: error => toast(errorText(error)),
  commands: chatCommands({
    chat: () => current, busy: () => running() || sending, usage() {
      const selected = modelSelection();
      const { ratio, used, limits, m } = usageState(profileFor(selected), selected);
      return { percent: ratio == null ? null : 100 * used / limits.window,
        label: ratio == null ? '' : (m.input == null || m.contextEstimated ? '≈' : '') + ratio + '%' };
    },
    servers: () => [...(snapshot.extensions?.servers ?? []), ...(snapshot.extensions?.pluginServers ?? [])],
    messaging: features.messaging, inspect: features.inspect, manage: features.extensions, review: ref => send(true, ref),
    branches: () => rpc('project/branches', { id: current?.id ?? projectId }),
    async fork(location) {
      const version = revision;
      const t = await rpc('thread/fork', { id: current.id, location });
      if (version === revision) await selectThread(t.id);
    },
    async compact() {
      const thread = current;
      compacting.add(thread.id); drawHeader();
      try {
        const checkpoint = await rpc('thread/compact', { id: thread.id });
        if (current?.id === thread.id) current.compaction = checkpoint;
        toast('聊天上下文已压缩');
      } finally { compacting.delete(thread.id); drawHeader(); }
    },
    side: async () => { if (await ensureThread()) await side.open(); },
    feedback: showFeedback, archive: () => changeArchive(true),
    async newChat() {
      if (!current) return newView();
      const version = revision;
      const t = await rpc('thread/start', { projectId, workspaceThreadId: current.id, mode: current.mode, modelSelection: current.modelSelection });
      if (version === revision) { await selectThread(t.id); $('#prompt').focus(); }
    },
    companion: () => rpc('companion/toggle'), remove: confirmDelete, status: showStatus,
  }),
});
$('#composer').addEventListener('submit', e => { e.preventDefault(); if (!slash.submit()) void esc(send)(); });
$('#preview-navigation').addEventListener('submit', e => {
  e.preventDefault();
  void esc(async () => {
    await browser.navigate($('#preview-address').value);
  })();
});
$('#prompt').addEventListener('input', drawHeader);
$('#prompt').addEventListener('keydown', e => {
  if (slash.key(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); void esc(send)(); }
});
$('#thread-filter').addEventListener('input', renderSearch);
$('#project-create').addEventListener('submit', e => {
  e.preventDefault();
  void esc(async () => {
    const result = await rpc('project/create', { name: e.target.elements.name.value });
    $('#project-dialog').close();
    await refresh();
    newView(result.id);
  })();
});
$('#rename').addEventListener('submit', e => {
  e.preventDefault();
  void esc(async () => {
    const title = e.target.elements.title.value.trim();
    await rpc('thread/rename', { id: current.id, title });
    current.title = title;
    $('#rename-dialog').close();
    await refresh();
  })();
});
$('#image-input').addEventListener('change', esc(async () => {
  const file = $('#image-input').files[0];
  if (!file) return;
  if (file.size > 5_000_000 || !['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)) throw new Error('请选择 5 MB 以内的 PNG、JPEG、WebP 或 GIF 图片');
  const reader = new FileReader();
  reader.readAsDataURL(file);
  await new Promise((resolve, reject) => { reader.onload = resolve; reader.onerror = reject; });
  showImage(reader.result);
}));
function showImage(value) {
  draftImage = value;
  const preview = node('img');
  preview.src = draftImage;
  preview.alt = '附件预览';
  $('#draft-image').replaceChildren(preview, button('移除', () => {
    draftImage = null; $('#image-input').value = ''; $('#draft-image').hidden = true; drawHeader();
  }, 'subtle'));
  $('#draft-image').hidden = false;
  drawHeader();
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('#popup').hidden = true; });
window.addEventListener('resize', browser.bounds);
new ResizeObserver(browser.bounds).observe($('#preview-viewport'));
installIcons();
function windowStatus(state) {
  const status = $('#window-monitor');
  status.hidden = !state.length;
  status.textContent = '监听 '+state.filter(s=>!s.error).length+' 个窗口'+(state.some(s=>s.error)?' · 部分暂停':'');
}
window.agent.subscribe(esc(async ({ method, params }) => {
  if (method.startsWith('terminal/')) { terminal.event(method, params); return; }
  side.event(method, params);
  const tool=params?.item;
  if (method==='turn/completed' || method==='project/activity' && params.filesChanged ||
      method==='item/updated' && tool.status==='completed' &&
      ['write_file','edit_file','run_command','exec_command','write_stdin','delegate_agents'].includes(tool.name)) changes.schedule();
  if(method==='project/activity') {
    const t=snapshot.threads.find(t=>t.id===params.threadId);
    if(t && t.lastTurnId===params.turnId) {
      t.stepTitle=params.title;
      t.progress=params.progress;
      if(superMode())showCoordinator.updateActivity(params);
    }
    return;
  }
  if (method === 'messaging/repairSettings') { await features.repairSettings(); return; }
  if (method === 'messaging/windowPicker') { await features.windows(params.channels); return; }
  if (method === 'messaging/windows') {
    windowStatus(params.state);
    return;
  }
  if (method === 'messaging/pairing') {
    await features.messaging(params.channels.length===1 ? params.channels[0] : undefined, false);
    return;
  }
  if (method === 'messaging/feedback') { toast(params.message.slice(0,160)); return; }
  if (method === 'messaging/important') { toast(channelName(params.channel) + ' 有新的重要来信'); return; }
  if (method === 'coordinator/risk') { toast('项目巡查 · ' + params.task.slice(0,45) + ' · ' + params.risk); return; }
  if (method === 'ui/focus') { $('#prompt').focus(); return; }
  if (method === 'preview/agentTab') {
    if (current?.id === params.projectId) await browser.open(params.address,params.projectId,params.id);
    return;
  }
  if (method === 'preview/state') { browser.update(params); return; }
  if (method === 'ui/new') return superMode() ? $('#prompt').focus() : newView();
  if (method === 'ui/open' && !superMode()) return openProject();
  if (method === 'thread/modelChanged') {
    const summary=snapshot.threads.find(thread=>thread.id===params.threadId);
    if (summary) summary.modelSelection=params.selection;
    if (current?.id===params.threadId) {
      current.modelSelection=params.selection;
      drawModelHeader();
    }
    return;
  }
  if (method === 'workspace/changed') { await refresh(); await features.refresh(); return; }
  if (method === 'item/updated' && params.item.agents) {
    for (const agent of params.item.agents) {
      const key = params.threadId + ':' + agent.id;
      const opened = openAgents.get(key);
      if (opened) openAgents.set(key, { ...agent, graphAgents: params.item.agents });
      if (key === activeAgentId) renderAgent(openAgents.get(key));
    }
  }
  if (!current || params?.threadId !== current.id) {
    if (method === 'turn/completed' || method === 'turn/started' ||
        superMode() && method==='item/updated' && (params.item.status==='waiting' || snapshot.threads.some(t=>t.id===params.threadId && t.lastStatus==='waiting'))) await refresh();
    return;
  }
  if (method === 'turn/started' || method === 'coordinator/report') {
    if (!current.turns.some(turn => turn.id === params.turn.id)) current.turns.push(params.turn);
    if (current.turns.length === 1 && current.title === '新会话') current.title = params.turn.items[0].text.split('\n')[0].slice(0,55) || '图片任务';
    drawConversation();
    scrollBottom(method === 'turn/started');
    return;
  }
  const turn = current.turns.find(t => t.id === params.turnId);
  if (!turn) return;
  const el = document.querySelector('[data-turn="' + turn.id + '"]');
  if (method==='turn/modelRetry') {
    turn.modelRetry=params.label;
    drawHeader();
    return;
  }
  if (method==='item/removed') {
    turn.items=turn.items.filter(item=>item.id!==params.id);
    renderTurn(el,turn);
    return;
  }
  if (method==='turn/fileChange') {
    const files=(turn.fileChanges ?? []).filter(f=>f.path!==params.path);
    if (params.file) files.push(params.file);
    turn.fileChanges=files;
    reviewFiles.update(turn);
    return;
  }
  if (method === 'item/updated') {
    const item = params.item;
    const index = turn.items.findIndex(i => i.id === item.id);
    if (index >= 0) turn.items[index] = item;
    else turn.items.push(item);
    renderTurn(el, turn, item.id);
    if (item.status === 'completed' && ['write_file', 'edit_file'].includes(item.name)) {
      const ownerId = workspaceOwner(turn, item.args?.path ?? '', current.id);
      const owner = ownerId === current.id ? current : snapshot.projects.find(project => project.id === ownerId);
      await Promise.all([
        files.refresh(item.args?.path, owner?.cwd, ownerId),
        browser.refresh(item.args?.path, owner?.cwd, ownerId),
      ]);
    }
  } else if (method === 'item/textDelta') {
    const item = turn.items.find(i => i.id === params.id);
    if (!item) return;
    item.text += params.delta;
    const host = el.querySelector('[data-id="' + item.id + '"]');
    if (!host) {
      renderTurn(el, turn, item.id);
    } else if (item.type === 'assistant') host.textContent = item.text;
    else if (item.type === 'reasoning') {
      const body = host.querySelector('.reasoning-text');
      if (body) body.textContent = item.text;
      else renderReasoning(item, host);
    } else if (host.querySelector('pre')) host.querySelector('pre').textContent = item.text;
  } else if (method === 'turn/plan') {
    turn.plan = params.steps;
    renderTurn(el, turn);
  } else if (method === 'turn/compacting') {
    turn.compacting = true;
  } else if (method === 'turn/waitingForAgents') {
    turn.waitingForAgents = params.waiting;
  } else if (method === 'turn/usage') {
    turn.compacting = false;
    turn.pendingMetrics = params.metrics;
    if (!params.metrics.pending) turn.metrics = params.metrics;
  } else if (method === 'turn/completed') {
    delete turn.pendingMetrics;
    turn.status = params.status;
    turn.error = params.error;
    turn.finishedAt = params.finishedAt;
    turn.dispatchHandoff=params.dispatchHandoff;
    reviewFiles.update(turn);
    renderTurn(el, turn);
    await refresh();
  }
  drawHeader();
  scrollBottom();
}));
await esc(refresh)();
await esc(async()=>windowStatus(await rpc('windows/state')))();
if (localStorage.getItem('agentSurface') === 'super') await esc(() => changeSurface(true))();
