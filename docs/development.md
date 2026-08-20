# 开发与验证

## 环境

- Windows 是当前主要验证环境。
- Node.js 18 或更高版本；开发时推荐使用仓库已验证过的 Node.js 24。
- 当前包不需要安装第三方 npm 依赖。
- Kiro 行为的已知验证基线是 1.0.428；升级 Kiro 后应重新运行人工 smoke test。

## 仓库位置

不要把这个仓库作为唯一副本放在 Kiro 自身的安装目录中。Kiro 更新可能替换或移除安装目录内的文件；已提交并推送的历史可以恢复，未提交的修改则不能依赖更新流程保护。

## 常用命令

从仓库根目录运行：

~~~powershell
npm run test:goal-mode
npm run test:task-queue
~~~

goal-mode 还提供离线自检：

~~~powershell
cd packages/goal-mode
node mcp/goal-server.mjs --selftest
node mcp/goal-server.mjs --where
~~~

task-queue 可额外进行语法检查和队列状态定位：

~~~powershell
cd packages/task-queue
npm run check
node cli/queue-cli.mjs --selftest
node cli/queue-cli.mjs where
~~~

## 当前测试状态

goal-mode 和 task-queue 都有可运行的自动化测试。仓库级 npm test 会遍历全部包；目前它会因 usage-dashboard 的 package.json 声明了不存在的 test/run-tests.mjs 而失败。usage-dashboard 已暂停，因此在该问题被单独处理前，活跃内嵌功能以两个包级测试命令作为自动化回归基线。

side-conversation 有 sandbox 测试（`npm run test:side-conversation`）。浮窗和 `sessions.create` 仍需在 Agent Focus Mode 里人工 smoke。

## 安装前检查

任何安装器都应先 dry-run：

~~~powershell
cd packages/goal-mode
node install.mjs --dry-run

cd ../task-queue
node install.mjs --dry-run
~~~

goal-mode 会写入用户 Kiro 配置，并可选择给指定 workspace 安装 hooks 或 pin workspace。task-queue 需要给目标 workspace 安装 hooks；具体参数和卸载方式以各包 README 为准。

usage-dashboard 当前没有可安装发布包。side-conversation 用 `packages/side-conversation/install.mjs`。

## 人工 smoke test

自动化测试不能证明 Kiro 私有命令在正在运行的 IDE 中仍然可用。每次涉及 Kiro 接入层的改动，至少验证：

1. 在目标版本的 Kiro 中安装或重新连接扩展；
2. 确认 commands、MCP server 和 hooks 已被 Kiro 识别；
3. 运行一条最小真实工作流；
4. 中断、重启窗口或打开第二个窗口，确认状态不会丢失、串扰或重复投递；
5. 记录 Kiro 版本、操作系统、结果与已知限制。

task-queue 的最小真实工作流是：先启动一个较慢的对话，再入队一条短 prompt，确认前者不被中断、后者只在 Stop 后投递。goal-mode 的最小真实工作流是：创建含一个可验证标准的目标，记录证据，并确认未满足证据时无法完成。

## 修改约定

- 行为变更必须同时更新对应包 README。
- 修改跨包边界、存储格式或 Kiro 接入方式时，同时更新 [架构概览](architecture.md) 和 [Kiro 集成边界](kiro-integration.md)。
- 不通过修改 Kiro 安装目录内的 bundle 来“修复”扩展问题。
- 对文件删除、状态回收和 workspace/session 归属，优先拒绝不确定的输入，而不是猜测目标。
- 新增依赖前先说明其必要性；当前项目刻意保持零依赖安装。
