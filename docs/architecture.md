# Super Agent 0.3.109 系统架构

```mermaid
flowchart TB
    UI["macOS 桌面界面<br/>项目、聊天、文件与变更预览"]
    App["桌面应用服务<br/>会话路由、模型选择、权限与事件"]
    UI <-->|"IPC 请求与状态更新"| App

    App -->|"普通对话、侧聊、只读审核"| Core["Codex CLI 0.151.0<br/>app-server · 每个聊天独立线程"]
    App -->|"Super Agent 对话"| Coord["Super Agent 总控<br/>查历史与记忆、选项目、拆工单"]
    App -->|"项目快照"| Cloud["远程 Worker<br/>独立队列、工作目录和模型配置"]

    Inbox["微信 / QQ 普通来信"] --> Filter["小模型筛选"]
    Filter -->|"重要摘要"| Coord
    Coord -->|"按依赖派工"| Work["本机任务执行器 · Session<br/>运行工单或定时任务"]
    Cron["本机 Cron"] --> Work
    Coord <-->|"定时查状态、回报异常"| Beat["心跳监控"]
    Work -->|"工单结果与证据"| Review["独立验收<br/>检查文件、运行测试或试玩"]
    Review -->|"需返工"| Work
    Review -->|"验收回执"| Coord

    Core --> Bridge["本机模型协议适配"]
    Bridge --> Model["桌面所选模型供应商"]
    Work --> Model
    Cloud -->|"补丁与执行结果"| App

    classDef native fill:#e7f3fe,stroke:#5184aa,color:#173652
    classDef supervised fill:#e9f5ec,stroke:#638d6f,color:#173d28
    classDef remote fill:#f2edfa,stroke:#9383ae,color:#3e3058
    class Core,Bridge native
    class Coord,Beat,Work,Review supervised
    class Cloud remote
```

普通 Agent 的不同聊天可以并行运行。相同供应商、模型和推理配置复用 CLI 进程，每个聊天分别管理上下文、恢复和取消。开启「多 Agent」后，Codex Core 可以在当前任务内委派子 Agent。应用通过动态工具接入 MCP、插件和内置浏览器。

Super Agent 维护一个全局会话。它可在同一项目或多个项目中创建或复用执行聊天，让独立工单并行，让有依赖的工单等待上游通过验收。派工时，执行聊天继承本次总控选用的供应商和模型。心跳可在主对话空闲时继续检查进度。

模型接口支持 OpenAI Responses、兼容的 Chat Completions 和 Anthropic Messages。本机自动化使用全局默认模型，云 Worker 使用服务器上的配置。已绑定 QQ 账号发来的指令可直接进入总控，其他普通来信经过筛选。

项目文件保存在工作区。应用把会话、工单、记忆和心跳保存在本机 state.json，把事件和来信保存在 SQLite，把模型凭据保存在加密的本机凭据目录。Codex 原生线程历史位于应用专用的 codex-runtime 目录。云任务的工作目录和运行状态位于 Worker 主机。
