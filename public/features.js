import { windowMode, channelName } from './window-mode.js';
export function featureActions({ rpc, node, button, errorText, projects, activeProject, openThread, openProject }) {
  const dialog = document.querySelector('#feature-dialog');
  const host = document.querySelector('#feature-content');
  const title = document.querySelector('#feature-title');
  const error = node('p', 'form-error');
  error.setAttribute('role', 'alert');
  let page;
  let generation = 0;
  dialog.addEventListener('close', () => { if (!dialog.open) generation++; });

  function view(name, heading) {
    page = name;
    generation++;
    title.textContent = heading;
    error.textContent = '';
    host.replaceChildren(error);
    if (!dialog.open) dialog.showModal();
    return generation;
  }

  function task(fn) {
    return async () => {
      error.textContent = '';
      try { await fn(); }
      catch (failure) { if (dialog.open) error.textContent = errorText(failure); }
    };
  }

  function action(label, fn, primary = false) {
    return button(label, task(fn), primary ? 'accent-button' : 'subtle');
  }

  function toolbar(...actions) {
    const bar = node('div', 'feature-toolbar');
    bar.append(...actions);
    return bar;
  }

  function row(name, description, ...controls) {
    const element = node('section', 'feature-row');
    const intro = node('div', 'feature-intro');
    intro.append(node('strong', '', name));
    if (description) intro.append(node('small', '', description));
    element.append(intro, toolbar(...controls));
    return element;
  }

  function field(form, label, name, value = '', options = {}) {
    const wrapper = node('label', options.type === 'checkbox' ? 'checkbox' : '');
    const input = node(options.choices ? 'select' : options.rows ? 'textarea' : 'input');
    input.name = name;
    if (options.choices) {
      for (const [key, display] of options.choices) {
        const option = node('option', '', display);
        option.value = key;
        input.append(option);
      }
    } else if (options.rows) input.rows = options.rows;
    else input.type = options.type || 'text';
    if (options.type === 'checkbox') {
      input.checked = value;
      wrapper.append(input, document.createTextNode(label));
    } else {
      input.value = value;
      input.required = options.required === true;
      input.placeholder = options.placeholder || '';
      if (options.type === 'password') input.autocomplete = 'off';
      wrapper.append(document.createTextNode(label), input);
    }
    form.append(wrapper);
    return input;
  }

  function form(back, submitLabel, submit) {
    const element = node('form', 'feature-form');
    const finish = node('button', 'accent-button', submitLabel);
    finish.type = 'submit';
    element.addEventListener('submit', event => {
      event.preventDefault();
      finish.disabled = true;
      const data = Object.fromEntries(new FormData(element));
      void task(() => submit(data))().finally(() => { finish.disabled = false; });
    });
    host.append(element, toolbar(action('返回', back)));
    return { element, finish: () => element.append(toolbar(finish)) };
  }

  const windows = windowMode({view,host,node,action,row,rpc,current:v=>v===generation && dialog.open});

  async function extensions() {
    const current = view('extensions', '扩展');
    const state = await rpc('extensions/read');
    if (current !== generation || !dialog.open) return;
    host.append(toolbar(
      action('微信与 QQ', () => messaging()), action('本机聊天窗口', windows),
      action('添加 MCP 服务', () => editServer(), true),
      action('导入插件文件夹', async () => { await rpc('plugin/install'); await extensions(); }),
    ));
    host.append(node('h3', '', 'MCP 服务'));
    for (const server of [...state.servers, ...state.pluginServers]) {
      const controls = [
        action(server.enabled ? '停用' : '启用', async () => {
          await rpc('extension/toggle', { id: server.id, enabled: !server.enabled });
          await extensions();
        }),
      ];
      if (server.enabled) controls.push(action('查看能力', () => inspect(server)));
      if (!server.plugin) controls.push(action('编辑', () => editServer(server)));
      host.append(row(server.name, [server.type === 'http' ? server.url : server.command, server.plugin, server.enabled ? '已启用' : '已停用'].filter(Boolean).join(' · '), ...controls));
    }
    if (!state.servers.length && !state.pluginServers.length) host.append(node('p', 'empty-note', '还没有 MCP 服务'));
    host.append(node('h3', '', '已安装插件'));
    for (const plugin of state.plugins) {
      host.append(row(plugin.name, [plugin.version, plugin.description, plugin.skills.join('、')].filter(Boolean).join(' · '),
        action(plugin.enabled ? '停用' : '启用', async () => {
          await rpc('extension/toggle', { id: plugin.id, enabled: !plugin.enabled });
          await extensions();
        }), action('移除', async () => { await rpc('extension/remove', { id: plugin.id }); await extensions(); })));
    }
    if (!state.plugins.length) host.append(node('p', 'empty-note', '还没有插件'));
  }

  function editServer(server = {}) {
    view('mcp-edit', server.id ? '编辑 MCP 服务' : '添加 MCP 服务');
    const { element, finish } = form(extensions, '保存服务', async data => {
      const settings = { id: server.id, name: data.name, type: data.type, enabled: data.enabled === 'on' };
      if (data.type === 'stdio') {
        try { settings.args = JSON.parse(data.args || '[]'); } catch { throw new Error('命令参数应为 JSON 字符串数组'); }
        settings.command = data.command;
        settings.envNames = data.envNames.split(/[\s,]+/).filter(Boolean);
      } else Object.assign(settings, { url: data.url, token: data.token, clearToken: data.clearToken === 'on' });
      await rpc('mcp/save', settings);
      await extensions();
    });
    field(element, '服务名称', 'name', server.name, { required: true });
    const type = field(element, '传输协议', 'type', server.type || 'stdio', { choices: [['stdio', 'stdio · 本地进程'], ['http', 'Streamable HTTP']] });
    const stdio = [
      field(element, '命令', 'command', server.command, { placeholder: '/usr/local/bin/your-mcp' }),
      field(element, '命令参数（JSON 数组）', 'args', JSON.stringify(server.args || [])),
      field(element, '传入的环境变量名', 'envNames', (server.envNames || []).join(', ')),
    ];
    const http = [
      field(element, '服务地址', 'url', server.url, { type: 'url' }),
      field(element, 'Bearer 令牌', 'token', '', { type: 'password', placeholder: '可选' }),
      field(element, '移除保存的令牌', 'clearToken', false, { type: 'checkbox' }),
    ];
    function sync() {
      for (const input of [...stdio, ...http]) {
        const hidden = (type.value === 'stdio') !== stdio.includes(input);
        input.closest('label').hidden = hidden;
        input.disabled = hidden;
      }
    }
    type.addEventListener('change', sync);
    sync();
    field(element, '启用服务', 'enabled', server.enabled ?? true, { type: 'checkbox' });
    finish();
    if (server.id) host.append(toolbar(action('移除服务', async () => {
      await rpc('extension/remove', { id: server.id });
      await extensions();
    })));
  }

  async function inspect(server) {
    const current = view('mcp-inspect', server.name);
    host.append(toolbar(action('返回扩展', extensions)));
    const list = await rpc('mcp/inspect', { id: server.id });
    if (current !== generation || !dialog.open) return;
    const render = (heading, values, display) => {
      host.append(node('h3', '', heading));
      for (const value of values) host.append(display(value));
      if (!values.length) host.append(node('p', 'empty-note', '无'));
    };
    render('工具', list.tools, item => row(item.name, item.description));
    render('资源', list.resources, item => row(item.name, item.uri, action('读取', () => readContent(server, item, true))));
    render('提示', list.prompts, item => row(item.name, item.description, action('查看提示', () => readContent(server, item, false))));
  }

  async function readContent(server, item, resource) {
    view('mcp-content', item.name);
    const output = node('pre', 'feature-output');
    if (resource) {
      host.append(toolbar(action('返回服务', () => inspect(server))), output);
      output.textContent = await rpc('mcp/content', { id: server.id, uri: item.uri });
      return;
    }
    const { element, finish } = form(() => inspect(server), '读取提示', async data => {
      output.textContent = await rpc('mcp/content', { id: server.id, name: item.name, args: data });
    });
    for (const arg of item.arguments || []) field(element, arg.name, arg.name, '', { required: arg.required, placeholder: arg.description });
    finish();
    host.append(output);
  }

  const labels = { queued: '排队中', running: '进行中', completed: '完成', failed: '失败', interrupted: '已停止' };
  const time = stamp => stamp ? new Date(stamp).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '';

  async function cloud() {
    const current = view('cloud', '云任务');
    const settings = await rpc('cloud/settings');
    if (current !== generation || !dialog.open) return;
    const configured = settings.url && settings.hasToken;
    host.append(toolbar(
      action('Worker 设置', () => editWorker(settings), !configured),
      ...(configured ? [action('新建云任务', submitCloud, true), action('刷新', cloud)] : []),
    ));
    if (!configured) {
      host.append(node('p', 'empty-note', '连接已部署的 Super Agent Worker 后即可提交任务'));
      return;
    }
    const jobs = await rpc('cloud/list');
    if (current !== generation || !dialog.open) return;
    for (const job of jobs) host.append(row(job.title, [labels[job.status], job.project, time(job.updatedAt)].filter(Boolean).join(' · '),
      action('查看', () => cloudJob(job.id))));
    if (!jobs.length) host.append(node('p', 'empty-note', '还没有云任务'));
  }

  function editWorker(settings) {
    view('worker-edit', 'Worker 设置');
    const { element, finish } = form(cloud, '保存 Worker', async data => {
      await rpc('cloud/configure', data);
      await cloud();
    });
    field(element, 'Worker 地址', 'url', settings.url, { type: 'url', placeholder: 'https://worker.example.com' });
    field(element, 'Worker 令牌', 'token', '', { type: 'password', placeholder: settings.hasToken ? '已保存，留空保留当前地址的令牌' : '' });
    finish();
    if (settings.hasToken) host.append(toolbar(action('测试已保存的连接', async () => {
      await rpc('cloud/test');
      host.append(node('p', 'empty-note', 'Worker 连接正常'));
    })));
  }

  function projectField(element, existing) {
    field(element, '项目', 'projectId', existing || activeProject() || projects().at(-1)?.id, {
      choices: projects().map(project => [project.id, project.name]),
    });
  }

  function requireProject(reopen) {
    if (projects().length) return true;
    host.append(row('请先打开项目文件夹', '', action('打开文件夹', async () => {
      if (await openProject()) await reopen();
    })));
    return false;
  }

  function submitCloud() {
    view('cloud-submit', '新建云任务');
    if (!requireProject(submitCloud)) return;
    const { element, finish } = form(cloud, '上传所列文件并提交', async data => {
      const paths = data.paths.split('\n').map(path => path.trim()).filter(Boolean);
      const job = await rpc('cloud/submit', { ...data, paths, team: data.team === 'on' });
      await cloudJob(job.id);
    });
    projectField(element);
    field(element, '要上传的项目文件（每行一个相对路径）', 'paths', '', { rows: 3, placeholder: 'README.md\nsrc/index.js' });
    field(element, '任务', 'prompt', '', { rows: 4, required: true });
    field(element, '启用多 Agent', 'team', false, { type: 'checkbox' });
    finish();
  }

  async function cloudJob(id) {
    const current = view('cloud-job', '云任务详情');
    host.append(toolbar(action('返回云任务', cloud), action('刷新', () => cloudJob(id))));
    const job = await rpc('cloud/read', { id });
    if (current !== generation || !dialog.open) return;
    host.append(row(job.title, [labels[job.status], job.project, time(job.updatedAt), job.fileCount + ' 个文件'].join(' · ')));
    if (['queued', 'running'].includes(job.status)) {
      host.append(toolbar(action('停止任务', async () => { await rpc('cloud/cancel', { id }); await cloudJob(id); })));
      setTimeout(() => {
        if (current !== generation || !dialog.open) return;
        void task(() => cloudJob(id))();
      }, 3500);
    }
    if (job.error) error.textContent = job.error;
    if (job.reply) host.append(node('h3', '', '结果'), node('pre', 'feature-output', job.reply));
    for (const agent of job.agents || []) host.append(row(agent.role, labels[agent.status]), node('pre', 'feature-output', agent.text));
    if (job.patch) {
      host.append(node('h3', '', '统一补丁'), toolbar(action('复制补丁', () => rpc('cloud/copyPatch', { id }))), node('pre', 'feature-output', job.patch));
    }
  }

  async function filterModel(forInbox) {
    const back = forInbox ? () => messaging() : () => events();
    const version = view('router-model', forInbox ? '来信审核模型' : '事件过滤模型');
    const settings = await rpc('workspace/read');
    if (version !== generation || !dialog.open) return;
    if (forInbox) host.append(node('p','feature-note','新来信正文将发送给选定的供应商。此模型也用于本机事件过滤。'));
    const {element,finish} = form(back, '保存', async data => {
      await rpc('events/model', { selection: JSON.parse(data.selection) });
      await back();
    });
    const choices = [['null', forInbox ? '暂停来信审核' : '跟随默认模型（来信审核暂停）'],
      ...settings.modelSettings.profiles.flatMap(p => p.models.map(model => [JSON.stringify({profileId:p.id,model}), p.name + ' · ' + model]))];
    field(element, '过滤模型', 'selection', JSON.stringify(settings.routerSelection || null), { choices });
    finish();
  }

  async function messaging(connect, start = true) {
    const names = { wechat: '微信', qq: 'QQ' };
    const version = view('messaging', connect ? '连接'+names[connect] : '微信与 QQ');
    if (connect && start) await rpc('messaging/connect', { channel: connect });
    if (!connect) {
      host.append(toolbar(action('本机聊天窗口', windows),action('自动修复反馈',repairSettings)));
      const settings = await rpc('workspace/read');
      if (version !== generation || !dialog.open) return;
      const selection = settings.routerSelection;
      const profile = settings.modelSettings.profiles.find(p => p.id === selection?.profileId);
      host.append(row('来信审核模型', selection && profile ? profile.name + ' · ' + selection.model : '请选择小模型，待审消息会保存在本机',
        action('选择模型', () => filterModel(true))));
    }
    if (version !== generation || !dialog.open) return;
    const body = node('div');
    host.append(body);
    let previous;
    const phases = { offline:'未连接', connecting:'正在连接', qr:'请用手机扫码', confirming:'请在手机上确认', code:'需要配对码',
      syncing:'已授权，正在同步', online:'接收中', retrying:'正在重连', error:'连接失败' };
    async function load() {
      const state = await rpc('messaging/read');
      if (version !== generation || !dialog.open) return;
      const serialized = JSON.stringify(connect ? [state.channels[connect],connect==='qq' && state.qqDialog] : state);
      if (previous !== serialized) {
        previous = serialized;
        body.replaceChildren();
        for (const [channel, info] of Object.entries(state.channels)) {
          if (connect && connect !== channel) continue;
          const name = names[channel];
          const idle = ['offline','error'].includes(info.phase);
          const caption = channel === 'qq' ? '自己的私聊可以对话和运行任务，群内 @ 消息进入来信审核' : '发给或转发给已绑定机器人的文字';
          const control = idle ? action('连接' + name, () => messaging(channel)) :
            action('断开' + name, async () => { await rpc('messaging/disconnect', { channel }); await messaging(); });
          body.append(row(name + ' · ' + phases[info.phase], info.error || caption, control));
          if (channel==='qq' && info.ownerBound!==undefined && !info.ownerCode) body.append(action(info.ownerBound?'重新绑定我的 QQ 私聊':'获取私聊绑定码',()=>rpc('messaging/qqPair')));
          if (channel==='qq' && info.ownerCode) body.append(row('绑定我的 QQ 私聊','请在十分钟内私聊机器人，发送：绑定 '+info.ownerCode,action('复制绑定消息',()=>navigator.clipboard.writeText('绑定 '+info.ownerCode))));
          if (channel==='qq' && info.ownerBound) body.append(node('p','feature-note','你的 QQ 私聊已接入 Super Agent，直接发送任务即可。'));
          if (channel==='qq' && state.qqDialog?.length) {
            const latest=state.qqDialog[0];
            body.append(node('p','feature-note','最近一次 QQ 对话 · '+({queued:'等待 Super Agent',running:'运行中',watching:'正在跟踪派工回执',sending:'回复中',sent:'QQ 已接受回复',unknown:'发送状态待核对',failed:'QQ 回信未送达',cancelled:'已取消'}[latest.phase])+(latest.error?' · '+latest.error:'')));
          }
          if (info.qr && ['qr','confirming'].includes(info.phase)) {
            const image = node('img', 'inbox-qr'); image.src = info.qr; image.alt = name + '授权二维码';
            body.append(image);
          }
          if (info.phase === 'code') {
            const enterCode = () => {
              view('messaging-code', '验证微信配对码');
              const {element,finish} = form(() => messaging(), '提交', async data => {
                await rpc('messaging/verify', {channel, code:data.code}); await messaging(connect);
              });
              const input = field(element, '手机微信显示的数字', 'code', '', {type:'password',required:true});
              input.inputMode = 'numeric'; finish(); input.focus();
            };
            if (connect) { enterCode(); return; }
            body.append(action('输入微信配对码', enterCode, true));
          }
        }
        if (connect && state.channels[connect].phase === 'online') body.append(action('完成', () => dialog.close(), true));
        if (!connect) {
          if (state.repairs?.length) {
            body.append(node('h3','','故障反馈'));
            for (const r of state.repairs) {
              const phase=({queued:'等待调查',working:'正在调查修复',ready:'等待回复',sending:'回复中',sent:'平台已接受回复',manual:'待人工处理'})[r.phase];
              body.append(row('反馈单 '+r.id+' · '+phase,r.summary));
              if (r.outcome || r.error) body.append(node('p','feature-note',[r.outcome,r.error].filter(Boolean).join(' · ')));
              if (r.phase==='manual' && r.draft) body.append(row('给反馈人的回复',r.draft,action('复制回复',()=>navigator.clipboard.writeText(r.draft))));
            }
          }
          body.append(node('h3', '', '重要来信'));
          if (state.count) body.append(node('p', 'feature-note', '待审核 ' + state.count + ' 条' + (state.retrying ? ' · ' + state.retrying + ' 条审核失败，等待重试' : '')));
          if (!state.important.length) body.append(node('p', 'empty-note', '还没有审核通过的重要来信'));
          for (const m of state.important) body.append(row(channelName(m.channel) + ' · ' + time(m.at), m.summary));
          if (state.important.length === 20) body.append(action('更早的来信', () => olderMessages(state.important.at(-1).id)));
        }
      }
      setTimeout(() => { if (version === generation && dialog.open) void task(load)(); }, 1200);
    }
    await load();
  }

  async function repairSettings() {
    const version=view('feedback-settings','来信自动修复');
    const [state,targets]=await Promise.all([rpc('messaging/read'),rpc('events/projects',{remote:false})]);
    if (version!==generation || !dialog.open) return;
    host.append(node('p','feature-note','为反馈来源选择要维护的项目。Agent 核实故障后可写回选定文件，并通过原机器人会话回复反馈人。窗口识别的反馈会生成回复草稿。'));
    host.append(toolbar(action('选择可修复文件',()=>eventProject(false,repairSettings)),action('审核模型',()=>filterModel(true))));
    const sources=['wechat','qq','wechat-window','qq-window'];
    const {element,finish}=form(()=>messaging(),'保存',async values=>{
      for (const channel of sources) await rpc('messaging/bindRepair',{channel,projectId:values[channel]});
      await messaging();
    });
    for (const channel of sources) field(element,channelName(channel),channel,state.bindings[channel]||'',{
      choices:[['','关闭'],...targets.filter(p=>p.fileCount).map(p=>[p.id,p.name])]});
    finish();
  }

  async function olderMessages(before) {
    const version = view('messaging-history', '重要来信');
    const messages = await rpc('messaging/important', {before});
    if (version !== generation || !dialog.open) return;
    host.append(toolbar(action('返回收件箱', () => messaging())));
    for (const m of messages) host.append(row(channelName(m.channel) + ' · ' + time(m.at), m.summary));
    if (!messages.length) host.append(node('p','empty-note','已到最早的来信'));
    if (messages.length === 20) host.append(action('更早的来信', () => olderMessages(messages.at(-1).id)));
  }

  async function events(remote=false,offset=0,includeQuiet=false) {
    const version=view('events',remote?'云端事件中心':'本机事件中心');
    const back=()=>events(remote,offset,includeQuiet);
    host.append(toolbar(action(remote?'查看本机':'查看云端',()=>events(!remote)),action('选择项目快照',()=>eventProject(remote)),
      action(includeQuiet?'隐藏误报':'查看误报',()=>events(remote,0,!includeQuiet))));
    if (!remote) host.append(toolbar(action('过滤模型', () => filterModel(false)), action('重要来信', () => messaging())));
    if (remote) host.append(toolbar(action('Worker 设置',async()=>editWorker(await rpc('cloud/settings')))));
    const [sources,report]=await Promise.all([rpc('events/projects',{remote}),rpc('events/report',{remote,offset,includeQuiet})]);
    if(version!==generation||!dialog.open)return;
    if (sources.length) {
      host.append(toolbar(action('发送事件',()=>newEvent(remote,sources),true)));
      const registered = node('details', 'registered-projects');
      registered.append(node('summary', '', '已注册项目（' + sources.length + '）'));
      for (const source of sources) registered.append(row(source.name, source.fileCount + ' 个文件 · ID ' + source.id));
      host.append(registered);
    }
    const c=report.counts;
    host.append(node('p','empty-note', '规则过滤 '+(c.filtered||0)+' · 语义忽略 '+(c.ignored||0)+' · 待处理 '+(c.pending||0)+' · 已路由 '+(c.routed||0)+' · 失败 '+(c.failed||0)));
    for(const g of report.groups){
      host.append(row(g.task,[sources.find(p=>p.id===g.projectId)?.name,g.events+' 条事件',
        labels[g.state]||({dismissed:'已排除',inconclusive:'待核实'})[g.state],time(g.at)].filter(Boolean).join(' · '),
        action('查看记录',async()=>{
          const entry=await rpc('events/detail',{remote,id:g.id});view('event-detail',entry.task);
          host.append(toolbar(action('返回事件中心',back)));
          if(entry.evidence)host.append(node('h3','','核实依据'),node('pre','feature-output',entry.evidence.path+'\n'+entry.evidence.quote));
          host.append(node('p','',entry.result||entry.error||'处理中'));
          if(entry.commit)host.append(node('p','','审阅提交 · '+entry.commit));
          if(entry.patch)host.append(node('h3','','变更补丁'),node('pre','feature-output',entry.patch));
          for(const e of entry.events)host.append(row(e.source,e.text));
        })));
    }
    host.append(toolbar(action('刷新',back),...(offset?[action('上一页',()=>events(remote,Math.max(0,offset-12),includeQuiet))]:[]),
      ...(report.nextOffset!=null?[action('下一页',()=>events(remote,report.nextOffset,includeQuiet))]:[])));
    if(Object.keys(c).length===0)host.append(node('p','empty-note',sources.length?'还没有收到事件':'选择项目和允许 Worker 读取的文件即可接收事件'));
    if(c.pending||report.groups.some(g=>['running','queued'].includes(g.state))) setTimeout(()=>{
      if(version===generation&&dialog.open)void task(back)();
    },3000);
  }

  function eventProject(remote,back=()=>events(remote)) {
    view('event-project',remote?'云端项目快照':'本机项目快照');
    const {element,finish}=form(back,remote?'上传所列文件':'保存快照',async d=>{
      await rpc('events/register',{remote,projectId:d.projectId,paths:d.paths.split('\n').map(p=>p.trim()).filter(Boolean)});
      await back();
    });
    projectField(element);
    field(element,'可用文件（每行一个项目相对路径）','paths','',{rows:4,placeholder:'README.md'});
    finish();
  }

  function newEvent(remote,sources) {
    view('event-send','发送事件');
    const id=crypto.randomUUID();
    const {element,finish}=form(()=>events(remote),'发送',async d=>{
      await rpc('events/send',{...d,id,remote,source:'desktop'});await events(remote);
    });
    field(element,'项目','projectId',sources[0].id,{choices:sources.map(p=>[p.id,p.name])});
    field(element,'类型','type','message',{choices:[['message','消息'],['error','错误报告'],['task','任务']]});
    field(element,'话题','topic','');field(element,'内容','text','',{rows:4,required:true});finish();
  }

  async function automations() {
    const current = view('automations', '自动化');
    const state = await rpc('automation/list');
    if (current !== generation || !dialog.open) return;
    host.append(toolbar(action('新建自动化', () => editAutomation(), true)));
    host.append(node('p', 'feature-note', 'Super Agent 运行时按计划执行。应用退出期间错过的时间点会跳过。'));
    for (const job of state.automations) {
      host.append(row(job.name, [job.cron, job.timezone, job.enabled ? '下次 ' + time(job.nextAt) : '已暂停'].join(' · '),
        action('立即运行', async () => { await rpc('automation/run', { id: job.id }); await automations(); }),
        action(job.enabled ? '暂停' : '恢复', async () => {
          await rpc('automation/toggle', { id: job.id, enabled: !job.enabled });
          await automations();
        }),
        action('编辑', () => editAutomation(job))));
    }
    if (!state.automations.length) host.append(node('p', 'empty-note', '还没有自动化'));
    host.append(node('h3', '', '运行记录'));
    for (const run of state.runs) {
      const controls = [];
      if (run.threadId) controls.push(action('查看会话', async () => { dialog.close(); await openThread(run.threadId); }));
      if (run.status === 'running') controls.push(action('停止', async () => { await rpc('automation/cancel', { id: run.id }); await automations(); }));
      host.append(row(run.name, [labels[run.status], time(run.startedAt), run.error].filter(Boolean).join(' · '), ...controls));
    }
    if (!state.runs.length) host.append(node('p', 'empty-note', '还没有运行记录'));
  }

  function editAutomation(job = {}) {
    view('automation-edit', job.id ? '编辑自动化' : '新建自动化');
    if (!requireProject(() => editAutomation(job))) return;
    const { element, finish } = form(automations, '保存自动化', async data => {
      await rpc('automation/save', { ...data, id: job.id, team: data.team === 'on' });
      await automations();
    });
    field(element, '名称', 'name', job.name, { required: true });
    projectField(element, job.projectId);
    field(element, '任务', 'prompt', job.prompt, { rows: 4, required: true });
    field(element, 'Cron（分 时 日 月 周）', 'cron', job.cron || '0 9 * * 1-5', { required: true });
    field(element, 'IANA 时区', 'timezone', job.timezone || 'Asia/Shanghai', { required: true });
    field(element, '权限', 'mode', job.mode || 'readOnly', { choices: [['readOnly', '只读'], ['workspace', '允许编辑工作区文件']] });
    field(element, '启用多 Agent', 'team', job.team ?? false, { type: 'checkbox' });
    finish();
    if (job.id) host.append(toolbar(action('删除自动化', async () => {
      await rpc('automation/remove', { id: job.id });
      await automations();
    })));
  }

  return {
    repairSettings:task(repairSettings), windows:channels=>task(()=>windows(channels))(), messaging: (channel,start) => task(() => messaging(channel,start))(), events: task(events), inspect: server => task(() => inspect(server))(), extensions: task(extensions), cloud: task(cloud), automations: task(automations),
    async refresh() { if (dialog.open && page === 'automations') await task(automations)(); },
  };
}
