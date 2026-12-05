# Super Agent

Super Agent 是一个面向 Apple Silicon Mac 的 AI 编程工作台。在 **Agent** 模式，你和模型一起读代码、改文件、看差异。在 **Super Agent** 模式，你给出交付目标，总控查找合适的项目和历史对话，安排执行者，用测试或试玩结果验收。派工完成后，你可以在同一个总控对话里发下一项任务。

[下载 macOS 安装包 · v0.3.109](https://github.com/lansha-keji/super-agent/releases/download/v0.3.109/Super-Agent-0.3.109-macOS-arm64.zip) · [版本说明与校验文件](https://github.com/lansha-keji/super-agent/releases/tag/v0.3.109)

[快速上手](#快速上手) · [系统架构](#系统架构) · [性能实测](#性能实测) · [同类工具对比](#同类工具对比) · [功能与配置](#功能与配置) · [开发与测试](#开发与测试) · [技术与参考资料](#技术与参考资料)

## 快速上手

1. **打开应用。** 在 macOS 14 或以上的 Apple Silicon Mac 上下载并解压安装包，打开 `Super Agent.app`。如需校验，把同版 `SHA256SUMS` 和 ZIP 放在同一目录，运行 `shasum -a 256 -c SHA256SUMS`。此版本采用本地 ad-hoc 签名，未经 Apple 公证。
2. **连接模型。** 在「设置 → 添加供应商」选择 OpenAI Responses、兼容的 Chat Completions 或 Anthropic Messages。填写接口地址、模型 ID 和供应商所需的 API Key，点「测试连接」，再设为默认模型。点对话输入栏里的模型名，可以单独切换该聊天的供应商、模型或推理强度。
3. **打开项目。** 从侧栏选择「打开已有项目」，选中代码目录。在普通 Agent 中输入「读取 README，告诉我怎样启动这个项目」。发送后可以展开工具记录，点文件名在右侧查看内容。多个聊天要共同修改已有项目时，选择同一个导入目录。
4. **交给总控。** 左上角切到「Super Agent」，说明要交付什么、验收什么。有截止时间可以一并写明。在「任务与心跳」里看负责的聊天、当前阶段和验收结果。

### 试一次并行交付

> 在刚导入的项目里做贪吃蛇、打砖块和记忆翻牌。每个游戏放一个子目录，共用首页。完成后从首页逐个打开游戏，实际操作一次，再检查返回首页能否切换到另一个游戏。

三款游戏可以在同一个项目中并行开发，共享入口有明确的文件负责人。总控根据现有项目和文件归属决定分工。点右侧的执行聊天可以看每个 Agent 的对话与工具记录，点 HTML 文件可以直接试玩。如果验收发现翻牌游戏返回首页后无法重开，返工指令会带上复现步骤，交回负责这款游戏的聊天。也可以在游戏开发期间给总控另一项独立任务。

## 系统架构

```mermaid
flowchart TB
    UI["Mac 桌面 · 项目、聊天、右侧预览"]
    App["Electron 主进程与应用服务"]
    UI <-->|IPC 请求和运行状态| App
    App <--> Store["本机存储 · 会话、工单、记忆与事件"]
    App -->|普通聊天、侧聊、只读审核| Core["Codex CLI 0.151.0 · app-server"]
    App -->|全局对话| Lead["Super Agent 总控<br/>项目、历史与记忆"]
    App <-->|提交文件快照、返回补丁| Cloud["远程 Worker<br/>独立模型、工作目录与补丁"]

    Core --> Bridge["本机模型协议适配"]
    Bridge --> Models["桌面所选模型供应商"]
    Core <--> Tools["扩展工具 · MCP、插件与浏览器"]
    Lead -->|按依赖派工| Session["本机任务执行器 · Session"]
    Cron["本机 Cron"] --> Session
    Session --> Models
    Inbox["微信与 QQ 来信"] -->|小模型筛选重要摘要| Lead
    Lead <-->|定时查状态、报告异常| Beat["心跳监控"]
    Session -->|工单产物与证据| Review["独立验收 · 读文件、测试、试玩"]
    Review -->|修复后重验| Session
    Review -->|验收回执| Lead
```

| 执行路径 | 谁负责 | 并发、恢复与数据 |
| --- | --- | --- |
| **桌面普通 Agent** | 官方 Codex Core 负责模型调用、原生工具、沙箱、审批请求、会话恢复及上下文压缩。桌面负责展示事件和接入扩展 | 同一模型配置复用一个 CLI 进程，每个聊天有独立线程，可以分别停止和恢复。开启「多 Agent」后，一个任务内最多同时打开 4 个子任务 |
| **Super Agent 派工** | 总控决定复用旧聊天、另开聊天或创建项目，执行聊天继承本次派工的供应商与模型，由应用的 Session 执行 | 独立工单可并行，有依赖的工单等待上游验收。心跳绑定具体执行轮次，检查进度与待处理请求。本机退出期间到期的心跳在下次启动时补查 |
| **自动化与云任务** | 本机 Cron 使用全局默认模型。远程 Worker 接收所选文件的快照，使用服务器上的模型配置 | 本机 Cron 需要桌面运行。已提交到常在线 Worker 的工作可以在 Mac 关闭后继续，结果和补丁可在桌面取回 |

项目文件保存在工作区，应用自建工作区的默认路径是 `~/Super Agent 工作区`。应用将会话索引、工单、记忆和心跳保存在 `state.json`，Codex 原生历史在应用专用的 `codex-runtime/`，事件和来信使用 SQLite。凭据在本机加密保存，模型请求会将当前任务及所需上下文发给选定的供应商。[架构说明](docs/architecture.md)

## 性能实测

**三个普通聊天并发时，整批平均用时从 26.34 秒降到 14.61 秒，缩短 44.55%。** 这是 v0.3.109 在同一桌面服务内更换执行器前后的测量。三个聊天各自读一份文件、计算并写回，外部程序读回三个结果后停止计时。两端使用同一模型 `gpt-6-astra`，各测两批。

| 三个任务全部完成 | 第一批 | 第二批 | 平均 |
| --- | ---: | ---: | ---: |
| 原桌面执行器 | 28.022 秒 | 24.663 秒 | 26.343 秒 |
| 优化后的 Codex Core 执行器 | 17.473 秒 | 11.742 秒 | 14.608 秒 |

该版本让三个聊天共用一个 CLI 进程。对于输入和输出都已确定的数据转换，运行时提示模型将读取、计算、写回和校验合并为一次本地工具调用，减少等待模型往返的次数。最终 Mac 安装包单独复测用时 **13.560 秒**，三个文件结果为 33、29、41。调优前的第一批并发曾用时 43.127 秒，供应商延迟和样本数量都会影响计时。[逐批测量与原始数据](benchmarks/results/0.3.109/benchmark.json)

**复杂任务的收益取决于能否拆出独立工作。** 早期 0.3.29 版本在六类任务上与单代理 Codex CLI 配对，首次正式测量总耗时分别为 **977.3 秒和 870.6 秒**。其中，已有单文件流水账的修改由单代理更快完成。调整工单拆分和上下游交接后，三项定向复测总耗时分别为 **280.1 秒和 593.1 秒**。每项各测一次，计时到执行和交接结束，后续验收与心跳另计。在一次月结项目测试中，文件通过了外部断言，但应用整体验收连续超时，最终报告受阻。[历史案例与计时边界](benchmarks/RESULTS.md) · [定向复测记录](benchmarks/paired-runs-0.3.30.json)

## 同类工具对比

| 工具 | 日常工作方式 | 一次典型任务 |
| --- | --- | --- |
| **Super Agent** | Mac 桌面内使用 Codex Core 开发，也可交给全局总控跨项目派工、检查和返工 | 三个项目分别改动，等上游结果到齐后验证集成并提交一份交付报告 |
| **Codex CLI** | 在仓库的终端里使用 Codex Core 和沙箱工具，也可通过 app-server 接入自己的界面 | 在当前仓库实现功能、运行测试，或把原生线程接入自建客户端 |
| **Claude Code** | 在项目终端中处理代码和 Git 工作流，插件可组合命令、Agent、技能、Hook 与 MCP 服务 | 把团队的审查命令和专用 Agent 打成插件，在不同项目中复用 |
| **Aider** | 在 Git 仓库中选择模型与文件，结合仓库地图配对编辑，按提交查看改动 | 选中一个模块，和模型逐轮修改，再检查或撤销相应提交 |

Codex CLI 的时间对照见上方历史实测。Claude Code 和 Aider 的比较依据是各自上游文档。[完整比较与来源](docs/comparison.md) · [Codex CLI](https://github.com/openai/codex/tree/rust-v0.151.0) · [Claude Code](https://github.com/anthropics/claude-code) · [Aider](https://github.com/Aider-AI/aider)

## 功能与配置

| 我想做什么 | 从哪里操作 | 能看到什么 |
| --- | --- | --- |
| 切换模型、管理上下文 | 在设置里保存多套供应商配置，在聊天输入栏选择模型，输入 `/` 打开命令菜单 | 当前聊天的模型、上下文使用量、供应商报告的缓存命中率及输出速度 |
| 审核代码、控制权限 | 从输入栏选择权限模式，审查修改时选「只读审核」 | Git 差异、工具请求、审批和执行记录。「完全访问权限」按当前用户权限执行。Super Agent 派发的本机工单使用完全访问权限 |
| 同时看几个文件或执行者 | 在右侧面板用「+」打开文件、文件夹、网页、终端或侧聊，拖动边缘调宽度 | HTML 直接预览，代码按语法展示，变更按文件查看，子 Agent 对话和运行状态可独立打开 |
| 连接 MCP 和插件 | 在「扩展」添加 stdio 或 Streamable HTTP 服务，或导入带插件清单的目录 | 查看服务能力、资源和提示。插件可提供 `skills/<名称>/SKILL.md` 和 `.mcp.json`。导入后在扩展页启用所需服务 |
| 让总控跟进长任务 | 在总控消息里写截止时间、交付物或回访条件，在「任务与心跳」查看 | 阶段估时、实际进度、验收证据和返工次数。执行者遇到需要用户决定的问题时可在原工单继续答复 |
| 连接微信或 QQ | 在聊天中要求连接，或输入 `/wechat`、`/qq`，扫码授权，再在「微信与 QQ」选择审核小模型 | 普通来信经筛选生成重要摘要，已绑定的 QQ 账号可私聊总控并收到结果。接收范围取决于平台授权 |
| 定时执行或处理外部事件 | 「自动化」里选择项目、权限、Cron 和时区。「事件中心」里登记项目快照和事件来源 | 例如 `0 9 * * 1-5` 配合 `Asia/Shanghai` 在工作日上午 9 点触发。事件按 ID 去重，相关报告合并后可生成补丁与证据 |

需要回顾历史时，可以问总控「上周哪些项目还卡着？列出原因并附原始记录」。它可以查询项目、有效记忆与历史轮次。需要观察本机聊天窗口时，在「扩展 → 本机聊天窗口」选择窗口及消息区，并按 macOS 提示授权屏幕录制。[使用手册](docs/guide.md)

### 部署云 Worker

在有 Git 和 Node.js 22.13 或以上的服务器上，从仓库根目录运行下列命令，将尖括号内的占位符换成自己的配置。

```sh
npm ci --omit=dev
export SUPER_AGENT_WORKER_TOKEN='<至少 24 字符的随机令牌>'
export SUPER_AGENT_WORKER_PROVIDER='openai'
export SUPER_AGENT_WORKER_API_URL='https://api.openai.com/v1'
export SUPER_AGENT_WORKER_MODEL='<可用的模型 ID>'
export SUPER_AGENT_WORKER_API_KEY='<服务器上的模型密钥>'
export SUPER_AGENT_WORKER_DATA='/path/to/private/worker-data'
npm run worker
```

Worker 默认监听 `127.0.0.1:8787`。跨机器连接时通过 HTTPS 反向代理访问。在桌面「云任务 → Worker 设置」中填写地址和令牌，新建任务时逐行选择项目相对路径。一次快照最多包含 200 个 UTF-8 文件，总计 3 MB。完成后可查看结果，并用 `git apply --check` 检查返回的补丁。

## 开发与测试

从源码运行桌面版需要 Apple Silicon Mac、macOS 14 或以上、Xcode Command Line Tools、Git、npm 和 Node.js 22.13 或以上。在终端依次运行以下命令。

```sh
git clone https://github.com/lansha-keji/super-agent.git
cd super-agent
npm ci
npm start
```

`public/` 包含桌面界面，`src/main.js` 和 `src/service.js` 处理窗口和请求。`src/codex-runtime.js` 连接官方 CLI，`src/coordinator.js` 和 `src/delivery-review.js` 实现派工与验收。锁定的依赖版本见 `package-lock.json`。[开发与发布指南](docs/development.md)

```sh
npm run check
npm test
npm run package
```

v0.3.109 发布时从干净源码构建，**288 项回归测试通过**，覆盖独立中断、会话恢复和压缩、模型继承、工单依赖、验收返工、消息接入及文件变更。打包产物位于 `output/Super Agent-darwin-arm64/Super Agent.app`。要复现上面的三聊天实测，先在桌面版配置模型，再分别运行下列命令。它们使用临时工作区并实际调用所选供应商。[测试与复现](docs/testing.md)

```sh
node benchmarks/ordinary-chats.mjs legacy
node benchmarks/ordinary-chats.mjs codex
```

## 技术与参考资料

- **执行与界面。** Codex CLI 0.151.0 提供普通聊天的执行核心，Electron 承载桌面窗口和预览。CodeMirror 渲染代码，xterm.js 与 node-pty 提供终端。Mac 包附带 Python 3.13.14。[Codex App Server](https://github.com/openai/codex/tree/rust-v0.151.0/codex-rs/app-server) · [依赖清单](package.json)
- **验收与返工。** 执行者收到具体差异、已通过的证据和重验条件。迭代反馈与任务内记忆的设计参考了 Self-Refine 和 Reflexion，独立验收使用可观察的文件、测试和交互结果。[Self-Refine](https://arxiv.org/abs/2303.17651) · [Reflexion](https://arxiv.org/abs/2303.11366)
- **心跳与调度。** 本地调度等待下一次应触发的检查，收到任务事件时重新计算时间。云端通过回执查询任务状态。[APScheduler](https://github.com/agronholm/apscheduler) · [设计参考与第三方资料](docs/references.md)
- **许可。** Codex CLI 采用 Apache-2.0，仓库随附 LICENSE 和 NOTICE。其他依赖按各自许可分发。Super Agent 自有源码的开源许可证尚未指定。[Codex LICENSE](native/licenses/codex/LICENSE) · [NOTICE](native/licenses/codex/NOTICE)
