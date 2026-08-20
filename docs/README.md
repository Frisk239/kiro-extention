# 文档导航

本目录面向两类读者：

- 想安装、使用某个 Kiro 扩展的人；
- 需要维护扩展、验证 Kiro 兼容性或继续实现功能的人。

## 先读什么

| 目的 | 文档 |
| --- | --- |
| 了解项目正在解决的问题与包的状态 | [仓库首页](../README.md) |
| 快速理解整体组成和数据流 | [架构概览](architecture.md) |
| 判断某个接入方式是否稳定、升级后该验证什么 | [Kiro 集成边界](kiro-integration.md) |
| 本地运行测试、安装包、做人工验证 | [开发与验证](development.md) |
| 查看当前要做什么、不做什么 | [产品路线图](roadmap.md) |
| 将消息队列交接给执行者 | [Task Queue 演进计划](task-queue-evolution-plan.md) |

## 包级文档

| 包 | 使用与状态文档 | 适合阅读的场景 |
| --- | --- | --- |
| goal-mode | [README](../packages/goal-mode/README.md) | 安装或维护持久目标模式 |
| task-queue | [README](../packages/task-queue/README.md) | 安装或维护消息队列 |
| side-conversation | [README](../packages/side-conversation/README.md) | Focus Mode 浮窗辅助会话 |
| usage-dashboard | [README](../packages/usage-dashboard/README.md) | 理解暂停中的本地分析工具 |

## 文档维护规则

功能行为、安装方式、Kiro 兼容性或产品范围发生变化时，应在同一改动中同步更新：

1. 对应包的 README；
2. 本目录中受影响的架构、集成或路线图文档；
3. 如涉及 Kiro 的私有行为，补充可复现的验证依据。

不要把猜测写成兼容性承诺。对尚未在真实 Kiro 窗口中验证的行为，应明确标为“待人工验证”。
