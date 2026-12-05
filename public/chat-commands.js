// Entries are regenerated for the selected chat whenever a slash query starts.
export function chatCommands({ chat, busy, usage, servers, inspect, manage, review, branches, fork, compact,
  side, messaging, feedback, archive, newChat, companion, remove, status }) {
  const item = (icon, label, hint, alias, run, disabled) => ({ icon, label, hint, alias, run, disabled });
  return () => {
    const thread = chat();
    const locked = busy(), unavailable = !thread || locked;
    const { percent, label } = usage();
    return [
      { icon: 'mcp', label: 'MCP', hint: '显示 MCP 服务器状态', alias: 'mcp', children: () => [
        ...servers().map(s => item('mcp', s.name, s.enabled ? '已启用 · 查看能力' : '已停用', '', () => s.enabled ? inspect(s) : manage())),
        item('settings', '管理 MCP 服务', '配置服务器与插件', '', manage),
      ] },
      { icon: 'file-search', label: '代码审查', hint: '审查未提交的更改，或与某个分支进行比较', alias: 'review', disabled: locked, children: () => [
        item('diff', '审查未提交的更改', '检查当前工作区', '', () => review()),
        { icon: 'fork', label: '与分支比较', hint: '选择基准分支', children: async () => {
          const refs = await branches();
          return refs.length ? refs.map(ref => item('fork', ref.replace(/^refs\/(heads|remotes)\//, ''), '', '', () => review(ref)))
            : [item('fork', '没有可比较的分支', '', '', null, true)];
        } },
      ] },
      item('new-chat', '侧边', '发起侧边聊天', 'side', side),
      { icon: 'fork', label: '创建聊天分支', hint: '在当前工作空间或新工作树中基于此聊天创建分支', alias: 'fork branch', disabled: unavailable, children: () => [
        item('folder', '当前工作空间', '继承此聊天，使用相同的项目文件', '', () => fork('current')),
        item('fork', '新工作树', '从当前 Git 提交创建独立工作树', '', () => fork('worktree')),
      ] },
      { percent, ...item('compact', '压缩', '压缩此聊天的上下文' + (label ? '（已使用 ' + label + '）' : '（暂无占用比例）'), 'compact', compact, unavailable || !thread.turns.length) },
      item('inbox', '连接微信', '使用微信扫描授权二维码', 'wechat', () => messaging('wechat')),
      item('inbox', '连接 QQ', '使用手机 QQ 扫码绑定机器人', 'qq', () => messaging('qq')),
      item('inbox', '重要来信', '查看小模型审核后的消息摘要', 'inbox', () => messaging()),
      item('feedback', '反馈', '导出有关此聊天的反馈', 'feedback', feedback),
      item('archive', '归档', '归档当前聊天', 'archive', archive, unavailable),
      item('new-chat', '新聊天', '在同一工作空间中开启空白聊天', 'new', newChat),
      item('companion', '智能伙伴', '唤醒或收起桌面智能伙伴', 'companion buddy', companion),
      item('trash', '永久删除聊天', '确认删除此聊天及其关联的聊天', 'delete', remove, unavailable),
      item('gauge', '状态', '显示聊天 ID、上下文用量和速率限制', 'status', status),
    ].filter(entry => thread?.kind !== 'coordinator' || ['compact', 'gauge', 'feedback', 'companion', 'inbox'].includes(entry.icon));
  };
}

export function messageCommand(text) {
  const command = text.trim().replace(/[。！!]+$/, '').replace(/\s+/g, '').toLowerCase();
  if (['/inbox', '重要来信', '查看重要来信'].includes(command)) return 'inbox';
  const match = /^(?:(?:请)?(?:我想要|我想|我要|我需要)?(?:帮我|给我|替我)?(?:直接|自动)?(?:连接|连上|接入|绑定)(?:一下)?(?:我的)?|\/)(微信|wechat|qq)(?:机器人|账号)?(?:吧)?$/.exec(command);
  if (match) return match[1] === 'qq' ? 'qq' : 'wechat';
}
