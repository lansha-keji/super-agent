import {pendingDeploymentCheck} from './service-observations.js';
import {savedTurnEdits} from './turn-edits.js';
import {workspaceChanges} from './workspace-changes.js';
import {projectWrites,runTitle,runProgress} from './project-activity.js';
import { projectGitSummary, branches, compareBranch, createChatWorktree } from './chat-git.js';
import { terminalSessions } from './terminals.js';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { snapshotFiles } from './snapshot.js';
import { openEventStore } from './event-store.js';
import { MessageInbox } from './message-inbox.js';
import { ChatWindows } from './chat-windows.js';
import { dispatchedResult } from './qq-dialog.js';
import { Messaging } from './messaging.js';
import { eventHost } from './event-host.js';
import { Coordinator, coordinatorId } from './coordinator.js';
import { Automations } from './automations.js';
import { Cloud } from './cloud.js';
import { Extensions } from './extensions.js';
import { ModelSettings } from './model-settings.js';
import { Store, defaults } from './store.js';
import { Session } from './session.js';
import { canonicalProject, searchPaths, folderEntries, resolvePreviewFile, sourceFile } from './tools.js';

const modes = ['workspace', 'auto', 'full', 'readOnly'];

export function createService({ directory, codexRuntime, playPage, controlBrowser, workspacePath = join(directory, '工作区'), emit, chooseFolder, choosePlugin = chooseFolder, revealFolder, copyText, readSecret = () => '', writeSecret = () => {}, hasSecret = id => Boolean(readSecret(id)) }) {
  const store = new Store(directory);
  if (!store.state.workspaceId) {
    mkdirSync(workspacePath, { recursive: true });
    const cwd = canonicalProject(workspacePath);
    let root = store.state.projects.find(p => p.cwd === cwd);
    if (!root) {
      root = { id: randomUUID(), cwd, name: '工作区' };
      store.state.projects.unshift(root);
    }
    root.managed = true;
    store.state.workspaceId = root.id;
    store.save();
  }
  const notify = () => emit('workspace/changed', {});
  const models = new ModelSettings(store, { readSecret, writeSecret, hasSecret, notify });
  const view = () => ({
    workspaceId: store.state.workspaceId, projects: store.state.projects, threads: store.summaries(), modelSettings: models.overview(),
    extensions: extensions.overview(), coordinator: coordinator.overview(), routerSelection:store.state.routerSelection,
  });
  const project = id => {
    const result = store.state.projects.find(entry => entry.id === id);
    if (!result) throw new Error('请选择项目文件夹');
    return result;
  };
  function ordinary(id) {
    const t = store.thread(id);
    if (t.id === coordinatorId) throw new Error('Super Agent 使用独立的全局会话');
    return t;
  }
  const resource = id => Object.hasOwn(store.state.threads, id) ? ordinary(id) : project(id);
  function prepareDirectory(thread, entry, copyFrom) {
    let created;
    try {
      if (entry.managed && !thread.sideChat) {
        const cwd = join(canonicalProject(entry.cwd), '会话-' + thread.id);
        mkdirSync(cwd);
        created = cwd;
        if (copyFrom) cpSync(copyFrom, cwd, { recursive: true, verbatimSymlinks: true });
        thread.cwd = cwd;
      }
      return created;
    } catch (error) {
      if (created) rmSync(created, { recursive: true, force: true });
      throw error;
    }
  }
  function saveThread(thread, entry, copyFrom) {
    const created = prepareDirectory(thread, entry, copyFrom);
    store.state.threads[thread.id] = thread;
    try { save(); } catch (error) {
      delete store.state.threads[thread.id];
      if (created) rmSync(created, { recursive: true, force: true });
      throw error;
    }
    return thread;
  }
  const save = () => {
    store.save();
    notify();
  };
  const extensions = new Extensions(store, { chooseFolder: choosePlugin, readSecret, writeSecret, changed: save });
  const activityTitles=new Map();
  const session = new Session(store, (method, params) => {
    emit(method, params);
    const thread=store.state.threads[params.threadId];
    if(thread?.projectId && thread.turns.at(-1)?.id===params.turnId && (method==='turn/plan' || method==='item/updated' && params.item.type==='tool')) {
      const turn=thread.turns.at(-1);
      const title=runTitle(turn),progress=runProgress(turn);
      const signature=JSON.stringify([title,progress]);
      const fileChange=params.item?.fileChange || params.item?.agents?.some(a=>a.entries?.at(-1)?.fileChange);
      if (activityTitles.get(thread.id)!==signature || fileChange) {
        activityTitles.set(thread.id,signature);
        emit('project/activity',{threadId:thread.id,turnId:params.turnId,projectId:thread.projectId,title,progress,filesChanged:Boolean(fileChange)});
      }
    }
    if (method === 'turn/completed') {
      activityTitles.delete(params.threadId);
      coordinator.turnCompleted(params);
      automations.complete(params);
    }
    if (method === 'item/updated' && params.item.status === 'waiting') coordinator.arm();
    if (method === 'turn/plan' || method === 'turn/acceptance' || method === 'turn/childFailure' || method === 'turn/reviewFailure' || method === 'item/updated' &&
        (['waiting','failed'].includes(params.item.status) || params.item.questionRoute === 'coordinator' && params.item.status === 'completed')) coordinator.taskEvent(method,params);
    if (method === 'turn/acceptance' || method === 'item/updated' && params.item.questionRoute) notify();
  }, extensions, controlBrowser);
  session.codexRuntime=codexRuntime;
  const cloud = new Cloud(store, { readSecret, writeSecret, changed: save, project });
  const automations = new Automations(store, { session, config: () => models.config(), changed: save, project, prepareDirectory });
  const terminals = terminalSessions(resource, emit);
  const eventStore = openEventStore(directory);
  const localEvents = eventHost({...eventStore, config:()=>models.config(), filterConfig:()=>models.config(store.state.routerSelection), onResult:group=>{if (!group.inboxRepair) coordinator.eventFinished(group);}, repairRoot:(id,source)=>store.state.repairBindings?.[source.slice(6)]===id && project(id).cwd, directory});
  const inbox = new MessageInbox(directory, { selection: () => store.state.routerSelection,
    dialog:{
      lookup:id=>{
        const thread=store.state.threads[coordinatorId];
        const turn=thread?.turns.find(t=>t.id===id);
        if (turn) return turn;
        const pending=thread?.pendingCommands?.find(row=>row.id===id);
        if (pending) return {status:pending.error?'blocked':'queued',error:pending.error};
        if (thread?.cancelledCommands?.[id]) return {status:'cancelled'};
      },
      dispatch:(id,seen)=>dispatchedResult(store.state.threads[coordinatorId],id,seen),
      start:(text,id)=>coordinator.submit(text.trim(),null,id,{qqOrigin:true}),
      cancelPending:id=>{
        if (store.state.threads[coordinatorId]?.pendingCommands?.some(row=>row.id===id && row.qqOrigin)) coordinator.changeCommand(id,true);
      },
      reply:(...args)=>messaging.reply(...args),
      notify:message=>emit('messaging/feedback',{channel:'qq',message}),
    },
    repair:{
      binding:channel=>store.state.repairBindings?.[channel],
      route:data=>localEvents.router.incident(data),receipt:key=>localEvents.router.receipt(key),
      reply:(...args)=>messaging.reply(...args),
      notify:(channel,message)=>{
        const t=coordinator.open();
        coordinator.writeReport(t,{},{},'feedback-'+randomUUID(),'来信修复',message);
        emit('messaging/feedback',{channel,message});
      },
    },
    config: selection => models.config(selection), notify: channel => emit('messaging/important', { channel }) });
  const messaging = new Messaging({ inbox, readSecret, writeSecret, hasSecret });
  const connectionTool = messaging.connectionTool(channels => emit('messaging/pairing',{channels}),
    channels => emit('messaging/windowPicker',{channels}), () => emit('messaging/repairSettings',{}));
  const windows = new ChatWindows(inbox, state=>emit('messaging/windows',{state}));
  const handlers = {
    ...terminals.handlers,
    'workspace/read': view,
    'windows/list': ({channels}) => windows.list(channels),
    'windows/preferences': () => store.state.chatWindowSelection || {},
    async 'windows/select'({channels,selections}) {
      await windows.select(channels,selections);
      const state=windows.state();
      store.state.chatWindowSelection ??= {};
      for (const channel of channels) store.state.chatWindowSelection[channel]=state.filter(w=>w.channel===channel)
        .map(({id,pid,title,width,height,area,sidebar})=>({id,pid,title,width,height,area,sidebar}));
      save();
      return state;
    },
    'windows/state': () => windows.state(),
    'windows/names': ({window,area,rows})=>windows.names(window,area,rows),
    'windows/preview': ({id,window,sidebar}) => windows.preview(id,window,sidebar),
    'windows/start': ({id,area}) => windows.start(id,area),
    'windows/stop': ({channel,id}) => windows.stop(channel,id),
    'messaging/read': () => ({...messaging.overview(),qqDialog:inbox.qqDialog.recent(),repairs:inbox.repairs.list(),bindings:store.state.repairBindings || {}}),
    'messaging/bindRepair': ({channel,projectId}) => {
      if (!['wechat','qq','wechat-window','qq-window'].includes(channel)) throw Error('请选择来信来源');
      if (projectId && !localEvents.projects().some(p=>p.id===projectId && p.fileCount)) throw Error('请先选择可修复的本机项目文件');
      store.state.repairBindings ??= {};
      if (projectId) store.state.repairBindings[channel]=projectId;
      else delete store.state.repairBindings[channel];
      save();
    },
    'messaging/important': query => inbox.list(query),
    'messaging/connect': ({ channel }) => messaging.connect(channel),
    'messaging/qqPair': () => messaging.issueOwnerCode(),
    'messaging/verify': ({ channel, code }) => messaging.verify(channel, code),
    'messaging/disconnect': ({ channel }) => messaging.disconnect(channel),
    'events/model': ({selection}) => {
      store.state.routerSelection = selection ? models.selection(selection) : undefined;
      save();
      inbox.modelChanged();
    },
    'events/projects': ({remote}) => remote ? cloud.call('/events/projects') : localEvents.projects(),
    async 'events/register'({remote,projectId,paths}) {
      const p=project(projectId);
      const url=store.state.cloud.url;
      const entry={id:p.id,name:p.name,files:await snapshotFiles(p.cwd,paths)};
      if(remote && url!==store.state.cloud.url) throw Error('Worker 地址已更改');
      return remote ? cloud.call('/events/projects','POST',entry) : localEvents.register(entry);
    },
    'events/send': ({remote, ...event}) => remote ? cloud.call('/events','POST',event) : localEvents.router.ingest(event),
    'events/receipt': ({remote,key}) => remote ? cloud.call('/events/receipts/'+encodeURIComponent(key)) : localEvents.router.receipt(key),
    'events/report': ({remote,...query}) => remote ? cloud.call('/events/report','POST',query) : localEvents.router.report(query),
    'events/detail': ({remote,id}) => remote ? cloud.call('/events/batches/'+encodeURIComponent(id)) : localEvents.detail(id),
    'coordinator/open': () => coordinator.open().id,
    'coordinator/overview': () => coordinator.overview(),
    'coordinator/cancelCommand': ({turnId}) => coordinator.changeCommand(turnId,true),
    'coordinator/retryCommand': ({turnId}) => coordinator.changeCommand(turnId,false),
    'coordinator/retry': ({ id, decision }) => coordinator.retry(id,decision),
    'coordinator/cancel': ({ id }) => coordinator.cancel(id),
    'models/save': input => models.save(input),
    'models/default': input => models.setDefault(input),
    'models/remove': ({ id }) => models.remove(id),
    'models/discover': input => models.probe(input, true),
    'models/test': input => models.probe(input, false),
    'extensions/read': () => extensions.overview(),
    'mcp/save': input => extensions.saveServer(input),
    'mcp/inspect': ({ id }) => extensions.inspect(id),
    'mcp/content': input => extensions.content(input),
    'extension/toggle': ({ id, enabled }) => extensions.toggle(id, enabled),
    'extension/remove': ({ id }) => extensions.remove(id),
    'plugin/install': () => extensions.install(),
    'cloud/settings': () => cloud.settings(),
    'cloud/configure': input => cloud.save(input),
    'cloud/test': () => cloud.call('/health'),
    'cloud/list': () => cloud.call('/jobs'),
    'cloud/submit': input => cloud.submit(input),
    'cloud/read': ({ id }) => cloud.job(id),
    'cloud/copyPatch': async ({ id }) => {
      const job = await cloud.job(id);
      if (typeof job.patch !== 'string' || !job.patch) throw new Error('此任务没有补丁');
      copyText(job.patch);
    },
    'cloud/cancel': ({ id }) => cloud.job(id, true),
    'automation/list': () => automations.list(),
    'automation/save': input => automations.save(input),
    'automation/toggle': ({ id, enabled }) => automations.toggle(id, enabled),
    'automation/remove': ({ id }) => automations.remove(id),
    'automation/run': ({ id }) => automations.start(automations.get(id)),
    'automation/cancel': ({ id }) => automations.cancel(id),
    'project/create': ({ name }) => {
      name = typeof name === 'string' ? name.trim() : '';
      if (!name || name.startsWith('.') || /[\/\\:\x00-\x1f]/.test(name) || Buffer.byteLength(name) > 200)
        throw new Error('请输入有效的项目文件夹名称');
      const root = project(store.state.workspaceId);
      const cwd = join(canonicalProject(root.cwd), name);
      if (store.state.projects.some(entry => entry.cwd === cwd)) throw new Error('同名项目已存在');
      try { mkdirSync(cwd); }
      catch (error) { if (error.code === 'EEXIST') throw new Error('工作区已有同名文件或文件夹'); throw error; }
      const entry = { id: randomUUID(), cwd, name, managed: true, workspaceId: root.id };
      store.state.projects.push(entry);
      try { save(); } catch (error) { store.state.projects.pop(); rmdirSync(cwd); throw error; }
      return entry;
    },
    async 'workspace/choose'() {
      const selected = await chooseFolder();
      if (!selected) return null;
      const cwd = canonicalProject(selected);
      const entries = store.state.projects;
      let root = entries.find(entry => entry.cwd === cwd);
      if (root?.workspaceId || Object.values(store.state.threads).some(thread => thread.cwd === cwd && thread.cwd !== root?.cwd))
        throw new Error('请选择工作区根目录');
      if (!root) {
        root = { id: randomUUID(), cwd, name: basename(cwd) || cwd };
        entries.unshift(root);
      }
      root.managed = true;
      store.state.workspaceId = root.id;
      save();
      return root;
    },
    async 'project/add'() {
      const selected = await chooseFolder();
      if (!selected) return null;
      const cwd = canonicalProject(selected);
      if (!statSync(cwd).isDirectory()) throw new Error('请选择文件夹');
      let entry = store.state.projects.find(candidate => candidate.cwd === cwd);
      if (!entry) {
        entry = { id: randomUUID(), cwd, name: basename(cwd) || cwd };
        store.state.projects.push(entry);
        save();
      }
      return entry;
    },
    'project/reveal': ({ id }) => revealFolder(resource(id).cwd),
    'project/previewRoot': ({ id }) => ({ cwd: canonicalProject(resource(id).cwd) }),
    'file/search': ({ id, query }) => searchPaths(canonicalProject(resource(id).cwd), query),
    'folder/list': ({ id, path }) => folderEntries(canonicalProject(resource(id).cwd), path),
    'file/read': ({ id, path }) => sourceFile(canonicalProject(resource(id).cwd), path),
    'file/changes': ({ id, path }) => workspaceChanges(resource(id),Object.values(store.state.threads),path),
    'project/preview': async ({ id, path }) => {
      const cwd = canonicalProject(resource(id).cwd);
      const target = await resolvePreviewFile(cwd, path);
      return { cwd, path: target, relative: relative(cwd, target).split(sep).join('/') };
    },
    'thread/read': ({id}) => {
      const thread=store.thread(id);
      const turns=thread.turns.map(turn=>({...turn,fileChanges:savedTurnEdits(thread,turn)}));
      if (id===coordinatorId) {
        for (const report of turns.filter(r=>r.assignmentReport?.label==='整体验收未通过')) {
          const source=thread.turns.find(t=>t.id===report.assignmentReport.dispatchTurnId);
          const jobs=source && thread.heartbeats.filter(b=>b.dispatchKey && b.dispatchTurnId===source.id);
          if (jobs?.length!==1 || source.goalReview?.phase!=='blocked' || source.goalReview?.protectedProjects?.length) continue;
          const job=jobs[0];
          const worker=store.state.threads[job.threadId]?.turns.find(t=>t.id===job.turnId);
          if (pendingDeploymentCheck(source.items[0].text,worker)) {
            report.assignmentReport={...report.assignmentReport,label:'执行中断，部分待核验'};
          }
        }
      }
      return {...thread,turns};
    },
    'thread/start': ({ projectId = store.state.workspaceId, mode = 'workspace', modelSelection, sideChat, parentId, workspaceThreadId }) => {
      const entry = project(projectId);
      const { cwd } = entry;
      if (!modes.includes(mode)) throw new Error('未知的会话权限');
      const thread = { id: randomUUID(), projectId, cwd, mode, title: '新会话', archived: false, updatedAt: Date.now(), turns: [] };
      if (sideChat) {
        thread.sideChat = true;
        thread.mode = 'readOnly';
        const parent = ordinary(parentId);
        if (parent.sideChat || parent.projectId !== projectId) throw new Error('请选择本项目中的主会话');
        thread.parentId = parent.id;
        thread.cwd = parent.cwd;
        thread.parentContext = parent.turns.flatMap(turn => turn.items)
          .filter(item => ['assistant', 'user'].includes(item.type))
          .slice(-12).map(item => item.type + ': ' + item.text).join('\n').slice(-12000);
      }
      if (modelSelection) thread.modelSelection = models.threadSelection(modelSelection);
      if (workspaceThreadId && !sideChat) {
        const origin = ordinary(workspaceThreadId);
        if (origin.projectId !== projectId) throw new Error('会话工作区不匹配');
        thread.cwd = origin.cwd;
        return saveThread(thread, { managed: false });
      }
      return saveThread(thread, entry);
    },
    'thread/rename': ({ id, title }) => {
      if (typeof title !== 'string' || !title.trim() || title.length > 100) throw new Error('会话名称需为 1 至 100 个字符');
      ordinary(id).title = title.trim();
      save();
    },
    'thread/archive': ({ id, archived }) => {
      const thread = ordinary(id);
      if (session.active.has(id)) throw new Error('请先停止当前任务');
      if (archived) void session.closeTerminals(id);
      thread.archived = archived === true;
      save();
    },
    'thread/compact': ({ id }) => {
      const thread = store.thread(id);
      return session.compact(thread, models.config(thread.modelSelection)).finally(() => coordinator.arm());
    },
    'thread/delete': ({ id }) => {
      ordinary(id);
      const removed = Object.values(store.state.threads).filter(t => t.id === id || t.parentId === id);
      if (removed.some(t => session.active.has(t.id))) throw new Error('请先结束此聊天及侧边聊天中的任务');
      for (const t of removed) { void session.closeTerminals(t.id); delete store.state.threads[t.id]; }
      try { save(); } catch (error) {
        for (const t of removed) store.state.threads[t.id] = t;
        throw error;
      }
      coordinator.arm();
    },
    'project/branches': ({ id }) => branches(resource(id).cwd),
    async 'thread/fork'({ id, location }) {
      const source = ordinary(id);
      if (session.active.has(id)) throw new Error('请等待当前任务结束');
      const thread = { ...structuredClone(source), id: randomUUID(), archived: false, title: (source.title + '（副本）').slice(0, 100), updatedAt: Date.now() };
      const entry = project(thread.projectId);
      if (location === 'current' || location === 'worktree') {
        const tree = location === 'worktree' ? await createChatWorktree(source.cwd, directory, thread.id) : null;
        thread.cwd = tree?.cwd ?? source.cwd;
        thread.title = (source.title + '（分支）').slice(0, 100);
        try {
          if (store.thread(id) !== source || session.active.has(id)) throw new Error('会话状态已变更，请重试');
          return saveThread(thread, { managed: false });
        } catch (error) { await tree?.rollback(); throw error; }
      }
      return saveThread(thread, entry, source.cwd !== entry.cwd ? source.cwd : undefined);
    },
    'thread/mode': ({ id, mode }) => {
      const thread = ordinary(id);
      if ((thread.sideChat && mode !== 'readOnly') || !modes.includes(mode) || thread.archived || session.active.has(id)) throw new Error('无法切换当前会话权限');
      if (mode!==thread.mode) void session.closeTerminals(id);
      thread.mode = mode;
      save();
    },
    'thread/model': ({ id, selection }) => {
      const thread = store.thread(id);
      if (thread.archived || session.active.has(id)) throw new Error('请在任务结束后切换模型');
      const previous = thread.modelSelection;
      if (selection) thread.modelSelection = models.threadSelection(selection);
      else delete thread.modelSelection;
      try { store.save(); }
      catch (error) {
        if (previous) thread.modelSelection=previous;
        else delete thread.modelSelection;
        throw error;
      }
      emit('thread/modelChanged',{threadId:id,selection:thread.modelSelection});
    },
    async 'turn/start'({ id, text, image, review, reviewRef, skillId, team, requestId }) {
      if (typeof text !== 'string' || text.length > 64_000 || (!text.trim() && !image)) throw new Error('请输入任务，最多 64,000 字符');
      if (image && (typeof image !== 'string' || image.length > 7_000_000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(image))) throw new Error('图片须为 PNG、JPEG、WebP 或 GIF，最大 5 MB');
      const thread = store.thread(id);
      if (id === coordinatorId) return coordinator.submit(text.trim(), image, requestId);
      if (review === true && reviewRef) {
        const diff = await compareBranch(thread.cwd, reviewRef);
        if (store.thread(id) !== thread) throw new Error('会话已变更');
        text += '\n\nGit diff (' + reviewRef + '...HEAD)\n' + diff;
      }
      return session.start(thread, text.trim(), image, models.config(thread.modelSelection), { review: review === true, skill: extensions.skill(skillId), team: team === true,
        reviewPermission:request=>coordinator.reviewPermission(request),
        connectionTool:review || thread.sideChat ? undefined : connectionTool });
    },
    'turn/interrupt': ({ id, turnId }) => session.stop(id, turnId),
    'request/reply': ({ id, requestId, value }) => {
      session.reply(id, requestId, value);
      // Session.wait clears the waiting item in the promise continuation.
      queueMicrotask(() => coordinator.arm());
    },
    'project/git-summary': async ({ id }) => {
      const p=project(id),git=await projectGitSummary(p.cwd);
      if (git.repository || git.error) return git;
      const {entries,...stats}=projectWrites(Object.values(store.state.threads),p);
      return stats;
    },
    'project/diff': ({id}) => workspaceChanges(resource(id),Object.values(store.state.threads)),
    'settings/save': ({ provider, baseUrl, model, effort, key, clearKey }) => {
      const entry = models.data.profiles.find(profile => profile.id === 'legacy-' + provider);
      models.save({ id: entry?.id, name: entry?.name ?? provider, provider, baseUrl: baseUrl || defaults.baseUrl,
        models: [model], effort, key, clearKey, makeDefault: true });
      return view();
    },
  };

  const coordinator = new Coordinator(store, session, { handlers, playPage, connectionTool, config: selection => models.config(selection), notify,
    publish:turn => emit('coordinator/report',{threadId:coordinatorId,turn}),
    alertRisk:(task,risk) => emit('coordinator/risk',{task,risk}) });

  return {
    async request(method, params = {}) {
      if (!Object.hasOwn(handlers, method)) throw new Error('未知请求');
      return await handlers[method](params);
    },
    closeTerminals: terminals.stop,
    resume: () => coordinator.arm(),
    closeChatWindows:()=>windows.close(),
    stop() { windows.close(); messaging.close(); coordinator.stop(); void localEvents.router.stop().finally(eventStore.close); terminals.stop(); automations.stop(); session.stopAll(); codexRuntime?.close(); extensions.stop(); },
  };
}
