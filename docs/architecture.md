# 架构概览

## 设计目标

本仓库不是一个单体 Kiro 插件，而是一组独立安装、独立演进的工作流扩展。它们共同遵循三个原则：

1. 尽量通过 Kiro 已暴露的 MCP、skill、hook 和 VS Code 扩展面接入；
2. 必须使用私有命令或本地内部数据时，隔离风险并保留降级路径；
3. 不修改 Kiro 的安装文件，不通过补丁 WebView bundle 实现功能。

## 总体结构

~~~mermaid
flowchart LR
    U["用户"] --> K["Kiro 聊天窗口"]

    K --> GS["Goal skill / 自定义 agent"]
    GS --> GM["goal-mode MCP 服务"]
    GM --> GState["按 workspace / session 保存的目标状态"]
    K --> GH["Goal hooks"]
    GH --> GState

    K --> QH["Queue hooks / CLI"]
    QH --> QState["队列状态文件"]
    QState --> QE["Task Queue VS Code 扩展"]
    QE --> KC["Kiro 私有聊天命令"]

    K --> SE["Side Conversation 浮窗"]
    SE --> KC2["sessions.create / sendPrompt"]
    SE -. "读取快照" .-> KS["Kiro 会话存储"]
    SE -. "仅管理自身副本" .-> SS["side-conversations 存储"]
~~~

## goal-mode

goal-mode 将一个长期任务表示为“完成契约”：

- 目标结果；
- 可验证的验收标准；
- 约束和边界；
- 迭代与时间预算；
- 证明每项验收标准的证据台账。

核心状态机位于 packages/goal-mode/mcp。MCP 服务只负责状态与决策，不执行用户项目中的 shell 命令；验证由 Kiro agent 自己执行并记录证据。这样可以让权限、工作目录和命令输出仍处于 Kiro 的正常控制范围。

目标状态按 workspace 隔离，并可按 Kiro chat session 分槽。因为 Kiro 启动 MCP 服务时不一定会传递 workspace，调用方需要提供 workspaceRoot；项目级 pin 是更可靠的补充方式。

详见 [goal-mode README](../packages/goal-mode/README.md)。

## task-queue

task-queue 将“知道接下来要做什么”和“现在可以提交给 Kiro”拆开：

1. 用户或扩展把 prompt 写入持久队列；
2. hooks 在 UserPromptSubmit 和 Stop 时观察轮次边界；
3. CLI 在合适时机把下一个任务放入 dispatch 槽；
4. VS Code 扩展观察到 dispatch 槽后，调用 Kiro 的聊天命令完成实际投递；
5. 队列状态机确认、完成、重试或回收这次投递。

这个拆分避免 hook 直接驱动聊天 UI，也让多窗口竞争、未确认投递和异常恢复都有明确的状态表示。

详见 [task-queue README](../packages/task-queue/README.md)。

## side-conversation

side-conversation 在 Agent Focus Mode 里打开一个浮窗辅助会话：创建瞬间冻结主会话 Origin snapshot，之后独立、可多轮、走 Kiro 自己的模型和工具。不调用 `viewSession`，避免抢走看板中间栏。Hide 不等于 End。

详见 [side-conversation README](../packages/side-conversation/README.md)。

## usage-dashboard

usage-dashboard 是独立的本地分析工具：从 Kiro 的会话文件和日志采集模型速度、credits 和使用效率数据，并以 CLI 或本地网页展示。它不嵌入 Kiro UI，已从当前主线暂停。

详见 [usage-dashboard README](../packages/usage-dashboard/README.md)。
