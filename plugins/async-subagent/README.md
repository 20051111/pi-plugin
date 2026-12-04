# async-subagent

一个 [pi coding agent](https://github.com/earendil-works/pi-coding-agent) 扩展：为模型提供 **`spawn_subagent` 工具**，把独立的、 preferably 只读的任务交给后台 Pi 子进程执行，**立即返回、不阻塞当前对话**；完成后自动把结果作为后续消息送回主会话。

[![pi](https://img.shields.io/badge/pi-coding%20agent-extension-blue)](https://github.com/earendil-works/pi-coding-agent) ![license](https://img.shields.io/badge/license-MIT-green)

> 为什么需要它：pi 自带的 `subagent` 工具是**同步**的——主会话会一直等子任务跑完才能继续。跑一个几分钟的日志分析 / 测试 / 大范围检索时，整个会话被卡住，用户无法插话。`async-subagent` 把它变成**异步后台**：派发后主会话立刻恢复，用户随时可以继续对话。

## 功能特性

| 特性 | 说明 |
|---|---|
| **非阻塞后台派发** | `spawn_subagent` 调用后立即返回 `Subagent #N started in background`，子进程在后台运行 |
| **自动唤醒回报** | 子任务完成时，扩展以 `followUp` 消息向主会话发送 `[后台子代理完成]` 报告（含任务原文、退出码、stdout 尾部、失败时附 stderr） |
| **`batch_key` 聚合唤醒** | 同一 `batch_key` 的多个任务**全部结束后只唤醒一次**，合并为一份报告，避免 N 个任务响 N 次 |
| **防套娃隔离** | 子进程启动时注入 `PI_ASYNC_SUBAGENT=1`，扩展在该环境下**不注册工具**，子代理看不到 `spawn_subagent`，杜绝递归多开 |
| **状态栏提示** | 运行期间显示 `Subagents: N running`，全部结束后自动清零 |
| **5 分钟超时** | 超时自动终止子进程（Windows 用 `taskkill /t /f` 连带子树，其他平台 `SIGTERM`） |
| **手动管理** | `/subagents` 列出运行中的子代理；`/subagents kill [id]` 终止指定或全部 |
| **会话退出清理** | 会话关闭时自动停掉所有仍在运行的后台子进程 |
| **输出安全截断** | 流式缓冲保留末尾 8k 字符（按码点截断，不撕裂代理对）；报告正文 4000 字符、stderr 2000 字符 |

## 安装

把 `async-subagent.ts` 放到 pi 扩展目录即可（单文件、零依赖，`typebox` 与 pi API 由 pi 运行时提供）：

```bash
git clone https://github.com/20051111/pi-plugin.git

# 用户级扩展目录（对所有项目生效）
cp pi-plugin/plugins/async-subagent/async-subagent.ts ~/.pi/agent/extensions/

# 或者项目级
cp pi-plugin/plugins/async-subagent/async-subagent.ts .pi/extensions/
```

重启 pi 或执行 `/reload` 后生效。用 `/help` 应能看到 `spawn_subagent` 工具与 `/subagents` 命令。

### 依赖

- pi coding agent ≥ 1.8（`ExtensionAPI`、`registerTool`、`registerCommand`、`ui.setStatus`、`sendUserMessage`）
- Node.js（扩展通过 `process.execPath` + pi 的 `cli.js` 启动子进程；若非 bundle 安装则回退到 PATH 上的 `pi`）

## 使用方法

### 1. 派发单个后台任务

模型调用：

```json
{
  "task": "在日志文件 logs/latest.log 中搜索所有 'ERROR' 行并归纳前 3 类错误",
  "model": "coreloop/glm-5.3-flash"
}
```

立即返回：`Subagent #1 started in background`。完成后主会话收到：

```
[后台子代理完成]
#1 (exit=0)
Task: 在日志文件 logs/latest.log 中搜索所有 'ERROR' 行并归纳前 3 类错误
Output:
<子代理输出>
```

### 2. 并行派发 + 聚合唤醒

两次调用传**相同的** `batch_key`：

```json
{ "task": "…任务 A…", "batch_key": "smoke-test-batch" }
{ "task": "…任务 B…", "batch_key": "smoke-test-batch" }
```

两路**都**结束后只唤醒**一次**：

```
[后台子代理完成]
Batch smoke-test-batch complete (2 tasks):

#1 (exit=0)
Task: …
Output: …

---

#2 (exit=0)
Task: …
Output: …
```

### 3. 管理子代理

```
/subagents              # 列出运行中的子代理（编号、已运行秒数、任务摘要、batch_key）
/subagents kill 3       # 终止 #3
/subagents kill         # 终止全部
```

## 工具参数

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `task` | string | ✅ | 自包含的任务指令（子代理不共享主会话上下文，需写清路径、目标、输出格式） |
| `model` | string | ❌ | pi `--model` 值，如 `coreloop/glm-5.4`；默认继承当前会话模型 |
| `cwd` | string | ❌ | 工作目录；默认会话 cwd |
| `batch_key` | string | ❌ | 相同值的任务合并为一次完成报告 |

## 设计说明

### 隔离机制

```
主会话（扩展已注册 spawn_subagent）
   │ spawn  env: PI_ASYNC_SUBAGENT=1
   ▼
子进程（检测到 PI_ASYNC_SUBAGENT=1 → 扩展工厂函数直接 return，不注册任何工具/命令）
```

子代理只能使用 pi 内置的基础工具，无法再派发子任务。

### 完成报告格式

```
#<id> (<outcome>)
Task: <task>
Output:
<stdout 尾部，最多 4000 字符>
[stderr (tail): <stderr 尾部，最多 2000 字符>]   ← 仅在 exit≠0 / spawn 失败 / 被终止时附带
```

`outcome` 取值：`exit=0`、`exit=2`、`exit=none, signal=SIGTERM`、`Spawn error: …`、`Timed out after 5 minutes`、`killed by /subagents`、`stopped by session <reason>`。

### 已知限制

- **退出码语义**：`exit=N` 是子代理 Pi 进程的退出码。子代理内部的 bash 命令失败（如 `ls` 不存在的路径）会被 harness 以 `Command exited with code N` 回显给子代理，但子代理自身通常仍以 0 退出；需要判断失败请看报告正文，而非仅看 `exit=`。
- 子代理不继承主会话对话历史，`task` 必须自包含。
- 不支持 Windows 以外的 `taskkill`，类 Unix 平台用 `SIGTERM`。

## 实测验证

已在 pi 1.8.0 / Windows 11 / Git Bash 环境完成端到端测试：

| 测试 | 结果 |
|---|---|
| 并行派发 2 任务 + `batch_key` → 仅 1 次唤醒、2 份完整结果、状态栏清零 | ✅ |
| 子代理工具清单仅 `read/bash/edit/write`，无 `spawn_subagent` | ✅ |
| 必然失败的命令 → 主会话正常唤醒，报告含 `Command exited with code 2` 与 stderr 原文 | ✅ |

## License

MIT
