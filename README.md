# Super Agent

Super Agent 是一个面向 Apple Silicon Mac 的编程工作台。你可以在普通 Agent 对话中修改代码，也可以把交付目标交给 Super Agent。总控选择项目、派发工单、检查进度，最后根据磁盘产物、测试或试玩结果决定交付或返工。桌面普通对话使用随应用打包的开源 Codex CLI 0.151.0。

## 先跑起来

在 Apple Silicon Mac 上准备 macOS 14 或以上、Xcode Command Line Tools、Git、npm 和 Node.js 22.13 或以上。本版本在 Node.js 26.7 环境验证。下载并解压本仓库源码，或从 GitHub 的 **Code** 菜单复制地址克隆，然后在项目根目录运行：

```sh
npm ci
npm start
```

1. 在 **设置 → 添加供应商** 里选协议，填写接口地址、模型 ID 和该接口需要的 API Key，点击 **测试连接**，设为默认模型。支持 OpenAI Responses、兼容的 Chat Completions 和 Anthropic Messages。
2. 在左侧选择项目，或通过 **打开已有项目** 选择源码目录。先用普通 **Agent** 发送「读取 README，总结启动步骤」验证模型和工作区。
3. 从左上角切换到 **Super Agent**，例如发送「在同一个项目里做三个小游戏，每个有独立入口，最后逐个试玩并报告结果」。在 **任务与心跳** 中查看派工、依赖、验收和返工。点击子 Agent 或生成的文件可以在右侧查看。

预构建包名为 `Super-Agent-0.3.109-macOS-arm64.zip`。下载 ZIP 和同版 `SHA256SUMS` 后，在下载目录运行 `shasum -a 256 -c SHA256SUMS`，解压后打开其中的应用。当前构建采用 macOS 本地 ad-hoc 签名，未经 Apple 公证。首次下载被 Gatekeeper 拦截时，可核对文件来源和校验值，或按上面的步骤从源码运行。

## 两种工作方式

| 使用场景 | 谁执行 | 你在哪里看结果 |
| --- | --- | --- |
| 在一个项目中写代码、解释文件或做只读审核 | 普通 Agent。每个聊天使用独立的 Codex 原生线程，相同模型配置共享进程 | 聊天正文、工具记录、右侧文件预览与改动 |
| 把一个交付目标拆给多个项目或执行者 | Super Agent。总控按依赖派工，独立任务可以并行，执行聊天继承派工时选用的模型 | 执行聊天、心跳状态、验收证据和返工记录 |
| 按时运行，或让另一台机器处理文件快照 | 桌面 Cron 或独立云 Worker。Worker 有自己的模型配置和工作目录 | 自动化历史、云任务结果和补丁 |

桌面支持 MCP 服务、插件和技能，可在对话中切换供应商与模型。微信与 QQ 接入可将筛选后的重要来信交给总控。文件、Git 变更、网页、终端和子 Agent 对话可以在右侧分标签查看。运行时和数据边界见架构图。[架构与数据流](docs/architecture.md)

## 和其他 Agent 有什么区别

如果你要在终端直接使用 Codex Core，可以使用上游 Codex CLI。Super Agent 把同一内核接入 Mac 桌面，并为跨项目任务增加派工、心跳、独立验收与返工。Claude Code 提供终端中的代码库任务和插件，Aider 面向 Git 仓库内的人机配对编辑。完整比较给出了项目链接、适用场景与实测口径。[与 Codex CLI、Claude Code、Aider 的比较](docs/comparison.md)

在 0.3.109 的三聊天并行测试中，三个任务分别读文件、计算并写回。相同模型下，旧运行器和新运行器各测两批，平均耗时为 26.34 秒和 14.61 秒。早期六类任务的 Super Agent 对 Codex 单代理对照中，总控也有较慢的结果。具体任务、样本规模和计时边界见实验文档。[测试、复现与原始数据](docs/testing.md)

## 资料导航

| 资料 | 内容 |
| --- | --- |
| [使用手册](docs/guide.md) | 权限、模型设置、MCP 与插件、多 Agent、微信与 QQ、云端部署、自动化、事件中心 |
| [架构图](docs/architecture.md) | 桌面与主进程、两条执行路径、云 Worker、心跳和本地存储 |
| [Agent 对比](docs/comparison.md) | 四个工具的工作方式、场景与上游资料 |
| [测试与基准](docs/testing.md) | 自动化回归、真实模型试验、复现命令、成功与失败案例 |
| [开发与发布](docs/development.md) | 目录、环境、检查、Mac 打包、签名和常见问题 |
| [第三方资料](docs/references.md) | 运行时、依赖、许可文件及设计参考 |
