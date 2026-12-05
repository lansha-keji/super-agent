# 测试与复现

## 本地回归

在 Apple Silicon Mac 上安装依赖，然后运行：

```sh
npm ci
npm run check
npm test
node --test test/codex-runtime.test.js test/context.test.js
node benchmarks/scheduler.mjs
```

`npm test` 使用 Node 内置测试框架。原生运行时用例启动真正的 Codex app-server，以本地模拟的模型流验证多个对话并行、单独中断、工具调用、进程重启后的会话恢复与压缩。其他测试覆盖工单依赖、模型继承、权限、验收返工、队列恢复、来信和文件变更。0.3.109 的发布验证通过 288 项测试。调度器脚本是独立的合成实验。[测试源代码](../test) · [调度器实验](../benchmarks/scheduler.mjs)

## 三个普通聊天并发

三个聊天各在独立目录读取 `data.json` 中的数字，计算总和并写入 `result.txt`。外部程序逐个读回产物，预期结果为 33、29、41。计时包含建会话、工具执行、模型等待及验收三个结果的时间，单位为秒。模型为 gpt-6-astra。

| 同一批三个任务 | 第一次 | 第二次 | 平均 |
| --- | ---: | ---: | ---: |
| 原桌面执行器，并发 | 28.022 | 24.663 | 26.343 |
| Codex Core 执行器，优化后并发 | 17.473 | 11.742 | 14.608 |

最终 Apple Silicon 应用包另测一批为 13.560 秒，三个聊天共享一个 CLI 进程。优化前的初次并发试验耗时 43.127 秒，同次串行试验耗时 27.671 秒。请求延迟波动、样本小、场景简单，难以据此推算其他项目的收益。[汇总 JSON](../benchmarks/results/0.3.109/benchmark.json) · [逐轮原始记录](../benchmarks/results/0.3.109)

已在应用中配置模型后，运行下列命令可以重做一批。每个命令各自建立临时工作区，使用桌面当前默认供应商，会产生实际模型调用费用。输出仅含计时、模型、校验值和进程数。

```sh
node benchmarks/ordinary-chats.mjs legacy
node benchmarks/ordinary-chats.mjs codex
```

## 复杂任务与故障恢复

历史基准覆盖事务日志恢复、乱序事件、项目名称歧义、三个互不相关的任务连续提交、跨项目工单依赖，以及执行中断后的重新验收。每个场景单独记录验收口径。部分案例出现外部文件断言通过而应用自身验收超时，两种结果都保留在报告。[历史案例与命令](../benchmarks/RESULTS.md) · [三个任务连续提交的记录](../benchmarks/burst-results-0.3.60.json)

在 Mac 应用里先配置一个有权限使用的 Responses 模型。若需运行独立 Codex 对照，把对应版本的 `codex` 加入 PATH。下列两条命令分别在新生成的合成工作区执行，最终由同一套外部断言检查。

```sh
PATH="$PWD/node_modules/.bin:$PATH" node benchmarks/compare.mjs codex capacity
node benchmarks/compare.mjs super capacity
```
