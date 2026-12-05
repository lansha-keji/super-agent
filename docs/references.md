# 第三方组件与参考资料

## 运行时与许可

| 组件 | 在项目中的用途 | 上游与许可 |
| --- | --- | --- |
| OpenAI Codex CLI 0.151.0 | 桌面普通聊天的 app-server 和 Codex Core，构建时复制平台二进制 | [源码](https://github.com/openai/codex/tree/rust-v0.151.0) · [随附 Apache-2.0 许可](../native/licenses/codex/LICENSE) · [NOTICE](../native/licenses/codex/NOTICE) |
| Electron | 主进程、桌面窗口、Chromium 预览和 IPC | [上游](https://github.com/electron/electron) · [MIT 许可](https://github.com/electron/electron/blob/main/LICENSE) |
| CPython / python-build-standalone | 打包供本地工具使用的 Apple Silicon Python 3.13.14 | [CPython 许可](https://docs.python.org/3/license.html) · [构建发行项目](https://github.com/astral-sh/python-build-standalone) · [固定版本与摘要](../native/install-python.mjs) |
| Model Context Protocol SDK | 接入 stdio 和 Streamable HTTP 的 MCP 服务 | [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) |
| CodeMirror、xterm.js、node-pty | 文件代码视图、终端显示和伪终端 | [CodeMirror](https://codemirror.net/) · [xterm.js](https://github.com/xtermjs/xterm.js) · [node-pty](https://github.com/microsoft/node-pty) |
| Tencent QQ、微信接入 | 机器人收发消息、连接和配对流程 | [QQ 官方接入](https://github.com/tencent-connect/openclaw-qqbot) · [微信协议参考](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin) |

直接依赖列在 package.json，锁文件记录具体依赖版本、下载地址、完整性摘要和可用的许可元数据。预构建目录包含 Electron LICENSE 和 Chromium 的第三方许可。上游组件适用各自许可。本次发布未为 Super Agent 自有源码指定开源许可证。[依赖清单](../package.json) · [锁定版本](../package-lock.json) · [GitHub 的仓库许可说明](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository)

## 设计与研究参考

- 对于验收返工，执行者收到目标、观察到的差异和已经通过的证据，可以在原工单中继续修改。相关工作讨论了迭代反馈与任务内记忆。[Self-Refine](https://arxiv.org/abs/2303.17651) · [Reflexion](https://arxiv.org/abs/2303.11366)
- 独立验收可以读文件、运行断言或试玩，以外部观测检查模型的完成声明。研究讨论了仅依靠模型自我纠正推理的局限。[Large Language Models Cannot Self-Correct Reasoning Yet](https://arxiv.org/abs/2310.01798)
- 心跳按计划唤醒并读取状态，依赖完成事件也可以推进工单。调度参考了等待下一次触发并在事件发生后重算的处理方式。[APScheduler](https://github.com/agronholm/apscheduler)
- 原生会话协议、模型请求、沙箱和事件字段随 Codex 版本锁定。桌面层把用户输入、审批与文件变更映射到本应用的界面。[Codex App Server 协议](https://github.com/openai/codex/tree/rust-v0.151.0/codex-rs/app-server)
