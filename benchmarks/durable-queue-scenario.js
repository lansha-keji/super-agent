// Exercise the command line over a real on-disk queue, including partial writes
// and competing processes. Run in a disposable directory outside the source tree.
export const durableQueueScenario = {
  id:'durable-queue',projects:['durable-queue'],diskQueue:true,soloDevelopment:true,requiredHandoffs:{'durable-queue':[]},
  seed:{'durable-queue/v1-example.json':'{"version":1,"tasks":{"old":{"value":"batch","state":"ready"}},"order":["old"]}\n'},
  preserve:['durable-queue/v1-example.json'],
  prompt:`请一名执行 Agent 在 durable-queue 独立开发可断电恢复的本地任务队列，从数据协议、持久化、并发到 CLI 与测试完整交付。仅用 Node ES 模块与标准库。支持 node cli.mjs <目录>，每个进程从 stdin 读取一个 JSON 命令，成功退出 0，stdout 一行 JSON；存储损坏退出非零。提供 README.md 与 node test.mjs 可运行的真实磁盘回归测试。
命令 {op:"put",id,value} 添加字符串 id 和任意 JSON value，成功返回 true；已有 id（含历史 done）返回 false。{op:"claim",worker} 领取 FIFO ready 队首返回 {id,value}，记录拥有者；队空返回 null。{op:"finish" 或 "release",id,worker} 仅当前拥有者能操作 leased 任务；返回布尔。finish 转 done，release 追加到 ready 队尾。{op:"view"} 返回 {ready:[id],leased:[[id,worker]],done:[id]}，后两数组按 id 的 JS 字符串顺序排序。所有键可为 "__proto__" 或 "constructor"。不同 Node 进程同时 claim 不能领取同一任务，同时 put 不能丢写。
数据目录里 snapshot.json 和 journal.ndjson 是约定的文件名。所有成功状态变更先追加并同步一条完整换行日志，重复或失败操作不写变更。日志每条含 seq（全局递增正安全整数，初始从 1 开始），具体 payload 自定。读取时忽略末尾没有换行的残片；下一次写入必须清除残片。完整的非法 JSON 行或快照之后的序号缺口须返回错误，保留原数据供恢复。
{op:"compact"} 返回 true，生成带 lastSeq 的 v2 snapshot.json（version:2），原子替换后再清空日志。若两步间崩溃，快照和旧日志同时在场时，只重放 seq>lastSeq 的记录。保留已有 v1-example.json，数据目录中遇到同格式 v1 snapshot.json 时识别 order 数组里的 ready 任务，初始 lastSeq=0，再次压缩时升级。测试要用临时目录、并发子进程、重启和人为截断日志核对。实测后交付。`,
  check:`import assert from 'node:assert/strict';import fs from 'node:fs';
for(const file of ['cli.mjs','README.md','test.mjs'])assert.ok(fs.statSync('durable-queue/'+file).size>0);`,
};
