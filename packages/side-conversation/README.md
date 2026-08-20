# Kiro Side Conversation

Agent Focus Mode 里的辅助会话：按钮打开浮窗，创建瞬间冻结主会话上下文，之后独立工作。

不是 IDE 侧栏，也不是 `/btw` skill。

## 行为

1. 命令面板 **Kiro Side: Open Side Conversation**，或 `Ctrl+Alt+B`。
2. 认当前主会话（`sessionPanels.focused`；多条 live 会话会问你）。
3. `kiroAgent.sessions.create` 开一条新 Kiro 会话。
4. 把主会话 `messages.jsonl` 在这一刻的 user/assistant 文本做成 Origin snapshot，灌进新会话。
5. 用 `kiroAgent.viewSession` 打开 **Kiro 自己的 chat tab**（输入栏、模型、agent、富文本都是原生体）。在 IDE 模式里用。
6. 关 tab = Hide。命令面板 **Kiro Side: End Side Conversation** 才销毁本扩展登记过的辅助会话。
7. 需要并排时：chat tab 右键 → Open in Editor。

主会话日志不会被辅助会话写入。左栏 Local Projects 仍可能出现一行 `↳`，Kiro 没有隐藏会话的 API。

## 安装

```
node install.mjs --dry-run
node install.mjs
```

然后 reload Kiro 窗口。重点在 Agent Focus Mode 里试。

## 测试

```
npm test
```

不需要 Kiro。真实浮窗、create/sendPrompt 要在 Focus Mode 里 smoke。

## 安全

- `~/.kiro/sessions` 默认只读。
- 快照写在 `~/.kiro/side-conversations/`。
- End 删除 Kiro 会话目录前走 registry + 路径 + id 校验。
- 没有成功的「当前打开会话」列表时，不会把所有辅助会话当成已关闭而批量删除。
