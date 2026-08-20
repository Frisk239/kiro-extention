# Kiro 集成边界

## 为什么需要这份文档

本项目的难点不在 Node.js 本身，而在 Kiro 提供的接入面并不完全等同于稳定的公开 API。有些能力来自 MCP、skill 和 hooks；另一些只能通过 Kiro 内部命令或本地状态文件观察到。两者必须明确区分。

本文记录的是当前实现的工程边界，不是对未来 Kiro 版本的兼容性承诺。

## 接入面分级

| 接入面 | 当前使用方 | 风险等级 | 维护要求 |
| --- | --- | --- | --- |
| MCP stdio 协议 | goal-mode | 低 | 保持协议兼容与离线测试 |
| Kiro skill、agent、command hooks | goal-mode、task-queue | 中 | 每次升级 Kiro 后做真实窗口 smoke test |
| VS Code 扩展 API | task-queue | 中 | 使用已声明 API，处理 workspace 与配置变化 |
| Kiro 未声明命令 | task-queue、side-conversation | 高 | 不承诺兼容；必须有探测、报错与人工验证 |
| Kiro 本地 sessions 与日志格式 | side-conversation、usage-dashboard | 高 | 只读优先，版本化记录，格式未知时拒绝猜测 |

## 已知约束

### MCP 没有天然的 workspace 身份

Kiro 启动 MCP server 时未必传入 workspace cwd，因此服务端不能把 process cwd 视为项目根目录。goal-mode 为此要求调用方在每次工具调用中传 workspaceRoot，并支持通过项目级配置 pin 到特定 workspace。

任何新的 MCP 功能都应遵循同一原则：缺少可信 workspace 身份时，返回明确错误，而不是把状态写入可能属于另一项目的目录。

### Hook 适合观察，不适合直接操作聊天 UI

task-queue 将职责拆开：

- hook/CLI 只观察 UserPromptSubmit、Stop 等轮次边界，并更新持久状态；
- VS Code 扩展负责观察状态并实际提交 prompt。

这样可以避免在 hook 子进程中假设存在编辑器 API，也便于处理投递确认、失败重试和多窗口竞争。

Hook 的 stdout、exit code 与继续执行语义都可能随 Kiro 版本变化。涉及这些行为的改动必须运行包内 hook 测试，并在真实 Kiro 中验证一次。

### 私有聊天命令不是稳定 API

task-queue 当前会使用 Kiro 的未声明命令来把文本填入并提交聊天输入框，包括 kiroAgent.focusChatInput，以及可选的 kiroAgent.sessions.sendPrompt。这些命令可用不代表它们受兼容性支持。

使用此类命令时：

1. 把调用集中在一个适配层；
2. 调用失败时保留任务，不把“已提交”误记为成功；
3. 启动时或安装后给出明确的兼容性告警；
4. 不通过修改 Kiro bundle 去维持兼容。

### 本地会话文件属于 Kiro

side-conversation 需要读取 Kiro 会话目录中的 session.json 和 messages.jsonl。它对 Kiro 的 sessions 目录保持只读（End 时仅删除本扩展登记创建的辅助会话）；快照写入自己的 side-conversations 目录。

未来如果需要删除辅助会话，只能删除满足全部条件的对象：

- 该会话由本扩展登记为创建；
- 会话 ID、workspace 与路径均匹配；
- 解析后的路径仍位于预期 workspace 会话目录内；
- 删除目标不是主会话，也不是 sessions 根目录。

任何校验不通过都应拒绝删除并留下诊断信息。

## 版本验证清单

每次升级 Kiro 或调整集成层后，记录以下信息：

| 项目 | 要记录的内容 |
| --- | --- |
| 环境 | Kiro 版本、操作系统、Node.js 版本 |
| goal-mode | MCP 是否连接、workspace 隔离是否正确、hook 中断后状态是否正确 |
| task-queue | 入队不会中断当前轮、Stop 后只投递一次、失败后任务仍可恢复 |
| side-conversation | 主会话选择是否明确、快照是否冻结、Hide/End 是否不会误删主会话 |
| 私有 API | 实际调用的命令、参数形状、失败表现与替代方案 |

建议把复现步骤、验证日期和不兼容表现写到受影响包的 docs 目录；不要只把结论留在 commit message 或聊天记录中。

## 安全与隐私

- 默认只读取当前机器的 Kiro 配置、会话或日志。
- 本地服务必须仅监听 loopback，除非另行加入认证和明确的用户授权。
- 日志、会话摘要和测试夹具不得提交真实用户 prompt、API key、会话 ID 或机器专属路径。
- 对无法归属到当前 workspace 或当前会话的数据，一律不读写、不投递、不删除。
