# Kiro 兼容性与真实行为基线（TQ-0）

> 本文是 [Task Queue 演进计划](../../docs/task-queue-evolution-plan.md) TQ-0 切片的交付物：
> 把 Kiro 行为从假设变成可复现证据。本文只记录证据，不承诺跨版本兼容。

## 环境

| 项目 | 值 |
| --- | --- |
| Kiro 版本 | 1.0.242（commit `ee57728480983e01ae261859e9e74f7d105e16da`） |
| 操作系统 | Windows 10.0.26200 x64 |
| Node.js | v24.14.1 |
| 验证日期 | 2026-08-07 |
| 验证工作区 | `d:\Tools\Kiro`（活跃会话 `sess_<uuid>` 实时运行中） |

证据来源分两类，文中明确标注：

- **静态**：反编译/阅读已安装 bundle
  `D:\Tools\Kiro\resources\app\extensions\kiro.kiro-agent\dist\extension.js`
  与 chat webview bundle 中 hook 系统的构造代码；
- **实况**：同一工作区里 goal-mode 的三条同类型 command hook
  （Stop / SessionStart / UserPromptSubmit）自 2026-07-31 起在真实 Kiro 中持续运行，
  其 stdout 注入与状态写入行为在本机会话里可复现。

## 1. Hook payload 真实形状

Kiro 的 hook 执行器把 payload 作为 JSON 写到 command hook 子进程的 stdin。
bundle 中 payload 构造函数（`j2`）确认如下，字段顺序即实际序列化顺序：

```js
// 所有 trigger 的公共字段
const base = {
  session_id: e19.sessionId,   // 聊天会话 id，形状 sess_<uuid>
  hook_event_name: e19.trigger,
  cwd: e19.cwd,                // 工作区根目录
};
```

| trigger | 额外字段 | 说明 |
| --- | --- | --- |
| `UserPromptSubmit` | `prompt` | 完整 prompt 文本（hook 执行于本轮开始前） |
| `Stop` | `user_decision`（仅在有 `confirm` 步骤的 hook 上出现） | 普通 command hook 的 Stop payload **没有** `user_decision`，也没有任何 prompt 引用 |
| `SessionStart` | 无 | 仅公共字段 |
| `Manual` | 无 | 用户从 Hooks 视图手动触发 |
| `PreToolUse` | `tool_name`、`tool_input` | 本队列未使用 |
| `PostToolUse` / `PostFileCreate` / `PostFileSave` / `PostFileDelete` | `tool_name`/`tool_input` 或 `file_path` | 本队列未使用 |

`session_id` 来自会话层传入的 `chatSessionId`（与
`~/.kiro/sessions/<workspaceHash>/sess_<uuid>/session.json` 中的 `id` 一致）。

**示例（脱敏，字段形状与真实 payload 一致）：**

```jsonc
// UserPromptSubmit（on-prompt-submit 收到的 stdin）
{
  "session_id": "sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  "hook_event_name": "UserPromptSubmit",
  "cwd": "d:\\Tools\\Kiro",
  "prompt": "<完整 prompt 文本；trace 中截断为前 200 字符>"
}

// Stop（on-stop 收到的 stdin，普通 command hook）
{
  "session_id": "sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  "hook_event_name": "Stop",
  "cwd": "d:\\Tools\\Kiro"
}

// SessionStart（on-session-start 收到的 stdin）
{
  "session_id": "sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  "hook_event_name": "SessionStart",
  "cwd": "d:\\Tools\\Kiro"
}
```

### 实况采集方式

本工作区（`d:\Tools\Kiro\.kiro\hooks\task-queue.json`）已安装三条带
`--trace` 的 command hook，把每个真实 payload 的字段形状追加写入：

```
C:\Users\<user>\.kiro\queues\trace-1.0.242.jsonl
```

每条 JSONL 含 `command`、`session_id`、`hook_event_name`、`cwd`、
`user_decision`、`has_prompt`、`prompt_preview`（截断 200 字符）、
`raw_keys`（真实 payload 的字段清单，用于对照上表）。
`prompt` 截断是刻意的：形状是目的，prompt 可能是私有内容。
后续真实对话的每一轮都会向该文件追加条目，可随时对照。

**已采集到的真实样本（2026-08-07，Kiro 1.0.242，工作区 d:\Tools\Kiro）：**

```jsonc
// 02:25:54 —— 真实 UserPromptSubmit（由扩展 focusChatInput 投递触发）
{
  "at": "2026-08-07T02:25:54.727Z",
  "command": "on-prompt-submit",
  "session_id": "sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  "hook_event_name": "UserPromptSubmit",
  "cwd": "d:\\Tools\\Kiro",
  "user_decision": null,
  "has_prompt": true,
  "prompt_preview": "",
  "raw_keys": ["cwd", "hook_event_name", "prompt", "session_id"]
}

// 02:27:02 —— 真实 Stop（该轮结束后）
{
  "at": "2026-08-07T02:27:02.131Z",
  "command": "on-stop",
  "session_id": "sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  "hook_event_name": "Stop",
  "cwd": "d:\\Tools\\Kiro",
  "user_decision": null,
  "has_prompt": false,
  "prompt_preview": null,
  "raw_keys": ["cwd", "hook_event_name", "session_id"]
}
```

对照 §1 的静态分析逐字段一致：`session_id` 为真实聊天会话 id，
Stop 无 `user_decision`、无 prompt 引用；UserPromptSubmit 携带
`prompt` 字段。SessionStart 样本会在新会话创建时自动追加（见 §5 说明）。

## 2. Hook 执行语义（静态证据）

### 2.1 命令如何执行

- command hook 是 Kiro spawn 的子进程：stdin = payload JSON，
  `cwd` = payload 的 cwd（工作区根目录），带 AbortSignal，
  默认超时 60s（hook 文件可配置 `timeout`）。
- **hook 只在 `v2Hooks` feature flag 开启且工作区受信任时执行**；
  否则执行器整体替换为空操作（不报错，静默跳过）。
  本机 goal-mode 三条 hook 持续生效，证明这两个条件当前均满足。

### 2.2 退出码与 stdout/stderr 的语义（静态证据，必须遵守）

| trigger | exit 0 | exit 1 | exit 2 |
| --- | --- | --- | --- |
| `UserPromptSubmit` | **stdout 拼进 effectivePrompt**（`prompt + "\n\n" + stdout`），注入模型上下文 | 普通处理 | **阻塞本轮 prompt**，stderr 作为原因展示 |
| `SessionStart` | **stdout 注入会话初始上下文** | 普通处理 | 无特殊语义 |
| `Stop` | 无输出转发；若 stdout 是 JSON 且含 `hookSpecificOutput.decision === "block"`，**agent 继续** | **agent 继续**（reason 取 stdout/stderr） | 无特殊语义 |

结论：

- **队列的 hook 必须永远对 UserPromptSubmit 静默（exit 0、stdout 为空）**，
  否则会把队列入队状态注入模型上下文；exit 2 会阻塞用户消息，绝不允许。
  当前 `on-prompt-submit` 满足（有测试断言）。
- **队列的 Stop hook 必须永远 exit 0 且 stdout 为空 JSON/无输出**，
  否则会让 agent 无限继续。当前 `on-stop` 的 catch 分支也保证 exit 0。
- goal-mode 的 slot 桥接（`GOAL_SLOT=...` 进入会话上下文）就是
  "UserPromptSubmit/SessionStart stdout 注入上下文" 的实况证明。

### 2.3 触发时机（静态证据）

- `UserPromptSubmit`：在 agent 处理 prompt **之前**执行（其输出参与构造
  effectivePrompt），携带完整 prompt 文本。`focusChatInput` 程序化提交走
  与手输相同的 webview composer → `session/prompt` 管线（Kiro 自身的
  "create hook" 流程就用 `focusChatInput({ prompt, submit: true })` 发起一轮），
  因此 **队列投递的 prompt 也会产生 UserPromptSubmit**（静态强推断，见风险 R2）。
- `Stop`：在 agent 停止流程（AgentStop）中执行；`SessionEnd` 也被映射为
  Stop trigger。
- `SessionStart`：会话创建时执行，stdout 注入新会话上下文。

## 3. 事件顺序

### 3.1 正常结束（已由实况+静态确认）

```
UserPromptSubmit(session_id, prompt)   -> agent 执行 -> Stop(session_id)
```

实况证据一（Stop 必然在轮结束时触发）：goal-mode 的 Stop hook
（`goal-cli turn-end`）在每次轮结束时写 goal 状态文件；
本机 `~/.kiro/goals/kiro-827fe6c5a5.json` 的 mtime 为
`2026-08-07 09:03:24.185 +0800`，与该轮 `session.json` 的
`lastModifiedAt = 2026-08-07T01:03:24.223Z`（同一时刻）精确吻合——
Stop hook 确实在轮结束时刻执行并完成了写盘。

实况证据二：goal-mode 的三条同 trigger hook 与队列 hook 同工作区共存，
其 stdout 注入与状态写入在本机会话中持续正确生效。

实况证据三（真实事件顺序，2026-08-07）：trace 文件记录了完整的一对真实事件——
`UserPromptSubmit`（02:25:54，session `sess_aaaaaaaa-...`）先于
`Stop`（02:27:02，同 session）。顺序与本节一致。

### 3.2 用户中断（未实况验证，见风险 R1）

静态证据：中断会中止当前 execution → AgentStop 流程 → Stop hook 执行。
本轮未能在真实窗口按下 Stop 验证，列为风险。

### 3.3 立即发送导致旧轮结束（未实况验证，见风险 R3）

webview 确认：运行中提交时 composer 走 `interrupt` intent
（提示语为 "Interrupt and send (Enter)"），取消旧轮并发送新 prompt。
**旧轮 Stop 与新 prompt 的 UserPromptSubmit 谁先到，静态证据不足，必须实况测量。**

这正是 TQ-1 要防御的竞态：同一 session 的两个轮共享同一个 `session_id`，
仅凭 session 无法区分 Stop 属于哪一轮。

### 3.4 新 prompt 启动 / 扩展重启（未实况验证）

新 prompt 启动 = 3.1 的 UserPromptSubmit 段；扩展重启涉及扩展宿主生命周期，
需手工 smoke（见 §5）。

## 4. 生命周期关联能力（TQ-1 的输入结论）

| 关联需求 | payload 能否提供 | 结论 |
| --- | --- | --- |
| UserPromptSubmit 与某个 attempt 关联 | `session_id` + `prompt`（全文） | **可以**：session 匹配 + prompt 指纹匹配 |
| Stop 与某个 attempt 关联 | 只有 `session_id`，**无 prompt、无 user_decision（普通 hook）** | **只能按 session 关联，不能按 prompt** |
| 区分同 session 内"旧轮的 Stop"与"新轮的 Stop" | 无任何区分字段 | **不能**，必须依赖事件顺序与 awaiting_start 窗口 |

据此 TQ-1 的约束：

- `awaiting_start -> running` 可以用 session + prompt 指纹双重匹配；
- `running -> done` 只能按 session 匹配 Stop；为避免"旧 Stop 完成新任务"，
  必须保证任务在观察到自己的 UserPromptSubmit **之前**不进入 running
  （即投递后先等 prompt 启动信号），且对"同 session 提前到达的 Stop"
  采取保守策略而不是完成任何任务；
- `user_decision` 不存在于普通 hook 的 Stop payload 中，代码不得依赖它。

## 5. 手工 smoke 清单（记录 Kiro 1.0.242）

前置（2026-08-07 已完成）：

- 扩展 `local.kiro-task-queue` 0.1.0 已通过 `node install.mjs --hook "D:\Tools\Kiro"`
  安装到真实 Kiro（`~/.kiro/extensions/local.kiro-task-queue-0.1.0`）；
- 日志实证 `v2 hooks loaded 6 standalone hooks from .kiro/hooks/`
  （3 条 goal-mode + 3 条 task-queue），hooks 在窗口启动时加载；
- 队列状态文件：`~/.kiro/queues/kiro-827fe6c5a5.json`。

| # | 场景 | 步骤 | 应观察到 |
| --- | --- | --- | --- |
| 5.1 | 正常结束 | 在聊天里发一条消息，等本轮结束 | trace 出现 `UserPromptSubmit`（含 prompt）→ 随后 `Stop`（无 prompt）——**已实测通过**（02:25:54 → 02:27:02） |
| 5.2 | 用户中断 | 发一条长任务，进行中按 Stop | trace 出现 `Stop`；记录其与后续事件的相对顺序 |
| 5.3 | 立即发送中断旧轮 | 队列中放任务，agent 忙时执行"立即发送"（或手动在 busy 时再发一条消息） | trace 中旧轮 `Stop` 与新 prompt `UserPromptSubmit` 的先后；确认是否恒定 |
| 5.4 | 扩展重启 | `Developer: Reload Window` | 重启前后队列状态不丢；重启后不自动投递（默认）；已提交未确认的任务进入"需要处理"而非自动重发 |
| 5.5 | 双窗口同 workspace | 打开第二个窗口到同一目录 | 两窗口各自 hook 都写同一 state 文件；claim 只被一个窗口赢得 |
| 5.6 | 延迟投递不打断 | busy 时 `Ctrl+Alt+Q` 入队 | 运行中的轮不中断；轮结束后任务自动提交——**部分实测**：入队 → 扩展认领（claimedBy）→ 提交前落盘 → submitResolved → awaiting_start 全链路在真实 Kiro 工作；prompt 内容是否到达 composer 依赖 chat 面板可见（见 R8） |
| 5.7 | 恢复 | 入队后杀掉 Kiro，重启 | 队列状态保留；新轮结束后续跑；`delivery_unknown` 任务显示原因，可重试/取消 |
| 5.8 | 升级后兼容 | 升级 Kiro 后跑 `doctor` + 5.1 | `doctor` 提示私有命令是否失效；失效时任务留在队列并给出兼容性提示 |

**SessionStart 样本**：新建聊天会话时自动触发并追加到 trace 文件
（hook 已装；本窗口重启恢复旧会话不触发 SessionStart，新会话才触发）。

执行后把结果（版本、日期、事件顺序）追加到本文"验证记录"。

### 验证记录

| 日期 | Kiro 版本 | 场景 | 结果 |
| --- | --- | --- | --- |
| 2026-08-07 | 1.0.242 | 5.1（静态+goal-mode 实况佐证） | 通过（见 §3.1） |
| 2026-08-07 | 1.0.242 | 安装：扩展 + hooks | 通过（见 §5 前置） |
| 2026-08-07 | 1.0.242 | 5.1 真实 payload 采集 | 通过（UserPromptSubmit 02:25:54 → Stop 02:27:02，字段与静态分析一致） |
| 2026-08-07 | 1.0.242 | 5.6 投递链路 | 部分通过：claim→落盘→resolve→awaiting_start 全链路真实工作；composer 投递受 R8 限制 |
| 2026-08-07 | 1.0.242 | 5.4 重启状态保留 | 通过：窗口重启后队列状态保留（awaiting_start 任务仍在）、未自动重投 |
| 2026-08-07 | 1.0.242 | 5.5 双窗口 claim | 通过：两窗口同时运行，任务仅被一个实例认领（claimedBy），单一提交链，无重复 |
| 2026-08-07 | 1.0.242 | 5.7 杀掉重启恢复 | 通过：入队→认领→提交后杀掉 Kiro→重启→状态保留→120s 后保守回收为 delivery_unknown（start_not_observed_within_120s），未自动重投 |
| 2026-08-07 | 1.0.242 | 实况修复验证 | 通过：delivery_unknown 存在时队列自动推进到下一任务（claimedBy=37420-cb622e），unknown 任务原样保留 |
| 2026-08-07 | 1.0.242 | 5.2 / 5.3 / 5.6 补测 / SessionStart | 未执行 → 风险 R1/R3/R8，需用户 GUI 操作（见 §5 标注） |

## 6. 风险清单（未确认行为不得进入实现假设）

- **R1**：用户中断是否在本版本必然触发 Stop hook —— 未实况验证。
- **R2**：`focusChatInput`/`sendPrompt` 程序化提交是否产生 UserPromptSubmit ——
  **已实况验证（2026-08-07）**：focusChatInput 投递确实触发 UserPromptSubmit
  （02:25:54 真实样本），但 prompt 内容可能为空（见 R8）；
  sendPrompt 路径未单独实测。
- **R3**：立即发送场景下旧轮 `Stop` 与新 `UserPromptSubmit` 的先后 ——
  未实况验证，TQ-1 的状态机必须对两种顺序都安全。
- **R4**：双窗口同 workspace 下 claim / hook / 聊天命令的实际表现 ——
  未实况验证（claim 逻辑有锁与测试，但真实双窗口未测）。
- **R5**：扩展重启后队列恢复行为 —— 未实况验证。
- **R6**：hook 是否随文件写入即时生效，还是需要窗口重载 ——
  **已确认启动时加载**（日志 "v2 hooks loaded 6 standalone hooks"）；
  运行中写入文件后是否即时生效仍未验证。
- **R7**：`SessionEnd -> Stop` 映射是否意味着会话关闭也触发队列的 Stop
  hook —— 静态存在映射，未实况验证；若属实，队列需区分"会话关闭"与
  "正常轮结束"，否则可能把未完成任务错误置 done。
- **R8（2026-08-07 实况新增）**：`focusChatInput` 在 chat 面板未就绪/
  不可见时**静默解析成功**——多次真实投递中多数零效果（无 session/prompt
  调用）、1 次提交了空 prompt（02:25:54，prompt 为空串）。命令 resolve
  不代表 prompt 已送达。**这证明 v2 的"awaiting_start + prompt 指纹匹配 +
  超时 → delivery_unknown"保守路径在真实环境中是必需的**：若按旧版
  confirmDispatch 直接标记 running，空 prompt/无效投递会被误判为成功。
  需要用户侧确认：chat 面板可见时投递是否稳定成功（smoke 5.6 补测）。

- **R9（2026-08-07 实况新增）**：`delivery_unknown` 任务若按"active"处理会
  冻结队列（其后所有任务无法自动投递）——实况复现后已修复：
  状态机新增 `inflightTask`（仅 dispatching/awaiting_start/running 视为
  在飞），delivery_unknown 不阻塞后续投递；修复已在真实 Kiro 验证。
  用户仍需处理 unknown 任务（重试/取消），但队列不再因此停摆。

- **R10（2026-08-07 实况新增）**：扩展轮询只在状态签名变化时调用
  controller，导致静态状态下 awaiting_start 超时回收永不执行——实况复现
  （任务在 120s 后仍停留 awaiting_start）后已修复（每次轮询都给 controller
  一次机会），修复已在真实 Kiro 验证（超时任务被回收为 delivery_unknown）。

任何一项在真实窗口中验证/推翻后，都应回到本文更新结论，
并重新评估 TQ-1/TQ-4 的实现策略。
