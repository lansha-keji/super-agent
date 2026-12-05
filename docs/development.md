# 开发与发布

桌面构建面向 macOS 14 及以上的 Apple Silicon Mac。依赖包含 Swift 原生帮助程序和 Electron。使用 Xcode Command Line Tools、Git、npm 和 Node.js 22.13 及以上版本。使用 `xcrun --find swiftc` 检查 Swift 编译器，使用 `node -v` 检查 Node。

## 源码导航

| 路径 | 职责 |
| --- | --- |
| `public/` | 桌面聊天、模型选择、项目、子 Agent 和右侧预览面板 |
| `src/main.js`、`src/preload.cjs`、`src/service.js` | Electron 窗口、IPC、服务初始化与请求路由 |
| `src/codex-runtime.js`、`src/codex-provider.js`、`src/codex-session.js` | 普通聊天的原生 Codex 线程、模型协议转换和界面事件 |
| `src/coordinator.js`、`src/session.js`、`src/delivery-review.js` | 总控、工单执行、心跳、取证与验收 |
| `src/extensions.js`、`src/messaging-platforms.js`、`src/message-inbox.js` | MCP、插件、消息平台和来信审核 |
| `src/automations.js`、`src/cloud.js`、`src/worker.js` | 本机计划任务、云端快照客户端与独立 Worker |
| `native/` | macOS 帮助程序、构建脚本与 Codex 第三方声明 |
| `test/`、`benchmarks/` | 回归测试、合成工作负载及历史结果 |

## 本地开发

```sh
npm ci
npm start
```

首次安装会下载 Electron 及当前平台的 Codex 二进制。启动脚本用 esbuild 生成编辑器和终端资源，复制锁定版本的 Codex，并编译 Swift 帮助程序。检查和测试可单独运行。

```sh
npm run check
npm test
npm run package
```

打包命令生成 `output/Super Agent-darwin-arm64/Super Agent.app`，校验并放入独立 Python 运行时，然后完成本地签名和严格签名检查。首次打包需要联网下载指定的 Python 归档，后续构建可复用校验通过的缓存。上传二进制时应保留同目录的 Electron 许可和 Chromium 声明。

## 模型、权限和存储

桌面模型设置保存供应商、协议、地址和模型列表。应用将 API Key 加密保存在当前用户的应用数据目录。会话及项目索引在 `state.json`，Codex 原生历史在 `codex-runtime/`，事件及来信使用 SQLite。本机默认工作区是 `~/Super Agent 工作区`。导入已有项目后，会话可以直接修改所选目录。模型调用会将当前任务和所需上下文发送给所选供应商。

- **模型无法连接**。核对「设置 → 供应商」里的协议、地址和模型 ID，先用「测试连接」发一条短请求。
- **找不到编译器**。运行 `xcode-select --install` 安装 Xcode Command Line Tools，再执行 `npm start`。
- **桌面关闭后定时任务没有运行**。本机 Cron 由桌面进程触发。需要常在线执行时，可将任务提交到独立部署的 Worker，其模型、令牌和目录在服务器配置。
- **只想检查改动**。在对话中启用只读审核，右侧「变更」面板可查看文件和差异。

云 Worker 配置、快照大小、消息平台授权和事件入口详见使用手册。[使用手册](guide.md)
