# 会话隔离决策门（TQ-4）结论

> 对应 [Task Queue 演进计划](../../docs/task-queue-evolution-plan.md) 的 TQ-4 决策门。
> 结论：**决策门失败，本版本保持 workspace shared queue，不实施 session 分槽。**

## 决策问题

能否可靠识别"当前聚焦的 Kiro chat 会话"，以便把队列按 workspace + session 分槽、
把任务投递到正确的聊天？

## 证据（Kiro 1.0.242，bundle 静态分析）

### 第三方扩展可见的命令面

已注册的 `kiroAgent.*` 会话相关命令：

```
sessions.create          sessions.sendPrompt(sessionId, text)
openChatSession          viewSession          newSession
chat.nextSessionTab      chat.previousSessionTab   chat.closeSessionTab
focusChatInput(payload)  loadSessionWithPrompt
```

- **有**：`sessions.sendPrompt(sessionId, text)` —— 可以按 session 定向投递
  （acp 模式已在用）。
- **有**：`chat.nextSessionTab` / `previousSessionTab` / `closeSessionTab` ——
  可以切 tab，但不能"读取当前是哪个 tab"。
- **没有**：任何"读取当前聚焦 session id"的命令或事件。

### 焦点跟踪是 kiro-agent 内部实现

chat webview 的焦点/失焦跟踪（`lastActiveViewProvider`、sidebar/editor 双面板路由）
全部封装在 kiro.kiro-agent 扩展内部，不通过 `package.json` 的 commands 或
任何 VS Code 公共 API 暴露给第三方扩展。`focusChatInput` 的投递目标就是
"该窗口内用户最后交互过的 chat 面板"——队列扩展无法查询这个目标。

### hook 只能提供"历史会话"，不能提供"当前焦点"

三个 hook payload 都带 `session_id`，但那描述的是**事件发生时的会话**
（上一轮在哪个会话里提交/结束）。多个 tab 或多个窗口可以交替产生事件，
`agent.sessionId` 只是最后一个事件归属，不是"用户当前盯着哪个会话"。
窗口切换、tab 切换时没有任何事件让队列感知焦点变化。

### 结论

在 1.0.242 上，第三方扩展**不能稳定识别当前聚焦会话**。任何基于猜测的
"按会话分槽投递"都会违反计划的铁律："无法确定目标 session 时，
系统拒绝自动投递并给出可执行说明"——而当前是"永远无法确定"，
分槽投递会退化为不可用或错误投递。

## 本版本的范围决定

1. 保持 **workspace shared queue**：一个 workspace 一个队列，
   所有 chat tab / 窗口共享（与 TQ-0 之前一致）。
2. UI 明示此范围，不假装是单会话队列（见扩展的状态栏提示、
   管理面板标题与空状态描述）。
3. 不实施 session 分槽；不为此引入无法验证的私有命令依赖。
4. 已具备的定向能力（`sessions.sendPrompt(sessionId)`）保留在
   Dispatcher Adapter 内，作为未来 locator 出现时的投递基础，
   不承诺跨版本稳定。

## 未来重新打开决策门的条件

- Kiro 提供公开的"当前聚焦 session"查询/事件（如 `kiroAgent.getActiveSession`
  或等价的 webview 消息协议）；或
- 实测证明存在可靠的焦点信号（如窗口激活事件 + session 状态文件
  `status: in_progress` 的组合在真实多窗口场景下可区分）；或
- 队列产品需求降级为"按最近活跃会话定向"，并接受其不确定性。

在满足任一条件并重新验证前，不做 session 分槽，不用猜测替代。
