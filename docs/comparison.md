# Super Agent 与其他编程 Agent

对比对象是 Super Agent 0.3.109、独立运行的 Codex CLI 0.151.0、Anthropic 的 Claude Code 和 Aider。这里比较各自公开描述的主要工作流程。Claude Code 和 Aider 两列采用上游文档，仓库中有实测数据的外部对照对象是 Codex CLI。

| 工具 | 从哪里开始 | 一项任务怎样推进 | 适合的例子 |
| --- | --- | --- | --- |
| **Super Agent** | macOS 项目侧栏或全局总控聊天 | 普通聊天由 Codex Core 执行。总控可选取多个项目、按依赖派工，在主对话交接后通过心跳检查，再对工单及最终目标验收 | 在同一个工作区做三个独立功能，逐个测试，再检查整体交付 |
| **Codex CLI** | 仓库内的终端，可交互使用或通过 app-server 接入其他客户端 | Codex Core 驱动模型和沙箱工具，维护原生线程、审批、上下文及子 Agent。Super Agent 的普通聊天直接复用这套实现 | 在已有终端工作流中修改项目，或自行编写客户端 |
| **Claude Code** | 项目中的终端，使用自然语言描述任务 | 在代码库中解释代码、执行例行开发任务、处理 Git 工作流。插件可以组合命令、Agent、技能、Hook 和 MCP 服务 | 团队已有 Claude Code 配置，想把团队命令和专用 Agent 一起分发 |
| **Aider** | 在 Git 仓库打开终端，选择模型并加入待编辑文件 | 通过仓库地图理解关联代码，在聊天中配对编辑，将改动记录为 Git 提交 | 想明确选择修改文件，并逐次查看或撤销模型生成的提交 |

上游文档可用于核查产品范围和当前功能。[Codex CLI](https://github.com/openai/codex/tree/rust-v0.151.0) · [Codex App Server](https://github.com/openai/codex/blob/rust-v0.151.0/codex-rs/app-server/README.md) · [Claude Code](https://github.com/anthropics/claude-code) · [Claude Code 插件](https://github.com/anthropics/claude-code/tree/main/plugins) · [Aider](https://github.com/Aider-AI/aider) · [Aider 仓库地图](https://aider.chat/docs/repomap.html)

## 实测中各有什么代价

- **独立工单有交接成本。** 0.3.29 的六类合成任务使用相同提示词和模型，首次正式测量的总用时为 Super Agent 977.3 秒、单代理 Codex CLI 870.6 秒。订单拆分一项是 59.5 对 111.5 秒，已有单文件流水账修复则是 107.5 对 48.3 秒。原测量在执行及交接结束时停止计时，后续独立验收和心跳另计。[完整历史对照](../benchmarks/RESULTS.md)
- **优化过的任务要单独看。** 随后的三项定向复测合计为 280.1 对 593.1 秒。这组专门挑选了先前过度拆分和跨项目交接的情形，每个场景只测一次。[配对运行记录](../benchmarks/paired-runs-0.3.30.json)
- **普通对话的 44.55% 来自应用内部对照。** 0.3.109 对比同一桌面服务里切换前后的执行器，测量三份独立文件任务全部完成所需的时间。此次没有给 Claude Code 或 Aider 计时。[方法与原始数据](testing.md)
