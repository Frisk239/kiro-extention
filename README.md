# Kiro Extension

为 [Kiro](https://kiro.dev) IDE 构建的本地扩展集合。这里的目标不是修改 Kiro 安装包，而是在它现有的扩展面之上补足持续目标、消息调度和辅助会话等工作流能力。

当前以 Windows、Node.js 18+ 为开发基线；已有实现主要根据 Kiro 1.0.428 的实际行为验证。Kiro 的未声明内部命令和本地会话文件格式都可能随版本变化，升级 Kiro 后应重新做集成验证。

## 当前重点

项目当前优先完善 Kiro 内嵌功能：

| 包 | 定位 | 当前状态 |
| --- | --- | --- |
| [goal-mode](packages/goal-mode/README.md) | 持久化、带证据与预算的目标模式 | 已可用，作为质量基线 |
| [task-queue](packages/task-queue/README.md) | 不打断当前工作的消息队列 | 已有可用实现，持续打磨交互与可靠性 |
| [side-conversation](packages/side-conversation/README.md) | Focus Mode 浮窗辅助会话，创建时冻结主会话快照 | 已重写，可安装；Focus Mode 浮窗需人工 smoke |
| [usage-dashboard](packages/usage-dashboard/README.md) | 本地 Kiro 使用数据分析 | 暂停，不在当前开发主线 |

## 文档导航

- [文档首页](docs/README.md)：从这里了解每份文档的用途。
- [架构概览](docs/architecture.md)：各包如何接入 Kiro、数据如何流动。
- [Kiro 集成边界](docs/kiro-integration.md)：受支持接口、私有接口和升级风险。
- [开发与验证](docs/development.md)：本地开发、测试和人工 smoke test。
- [产品路线图](docs/roadmap.md)：当前优先级、交付边界与验收方向。

## 快速开始

仓库不依赖第三方 npm 包，先确认 Node.js 18 或更高版本可用：

~~~
npm run test:goal-mode
npm run test:task-queue
~~~

安装前始终先运行对应包的 dry-run：

~~~
cd packages/goal-mode
node install.mjs --dry-run

cd ../task-queue
node install.mjs --dry-run
~~~

完整安装和卸载方式见各包 README。usage-dashboard 已暂停。

## 仓库约定

- 每个包独立维护自己的实现、安装入口和测试边界。
- 不直接补丁 Kiro 的安装文件或 WebView bundle。
- 涉及 Kiro 内部命令或本地会话格式的实现，必须记录验证版本与人工验证结果。
- 任何可能写入或删除 Kiro 会话数据的代码都要以明确归属、路径校验和可恢复操作为前提。

更多贡献约定请见 [开发与验证](docs/development.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
