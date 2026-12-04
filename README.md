# pi-plugin

Plugins for [pi coding agent](https://github.com/earendil-works/pi-coding-agent).

## 插件列表

| 插件 | 目录 | 简介 |
| :--- | :--- | :--- |
| **async-subagent** | [`plugins/async-subagent/`](./plugins/async-subagent) | 为模型提供 `spawn_subagent` 工具，把独立的只读任务交给后台 Pi 子进程执行，立即返回不阻塞对话；完成后自动回报结果，相同 `batch_key` 的任务合并为一次唤醒，并通过环境变量隔离杜绝子代理递归多开。 |

## 快速开始

```bash
git clone https://github.com/20051111/pi-plugin.git
cp pi-plugin/plugins/async-subagent/async-subagent.ts ~/.pi/agent/extensions/
```

重启 pi 或执行 `/reload` 后生效。每个插件目录内都有独立的 `README.md`，包含详细用法、参数说明与设计文档。

## 目录结构

```
pi-plugin/
├── README.md
├── .gitignore
└── plugins/
    └── async-subagent/     # 每个插件一个子目录，自带 README / LICENSE
```

## 约定

- 每个插件放在 `plugins/<插件名>/` 下，目录名即插件名。
- 插件自包含：单文件扩展直接放 `.ts`，复杂插件可加 `package.json` / `assets/`。
- 每个插件目录必须包含 `README.md`（功能、安装、用法、参数、已知限制）与 `LICENSE`。
- 新增插件后在上方表格追加一行。

## License

各插件目录内的 `LICENSE` 为准（默认 MIT）。
