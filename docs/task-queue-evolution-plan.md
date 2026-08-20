# Task Queue 演进计划

## 计划目的

把现有 task-queue 从“能在一轮结束后自动投递”的实现，演进为一个可预测、可恢复、交互清晰的 Kiro 消息队列。

本计划是给执行者的实施合同：先修正投递正确性，再暴露明确的用户意图，最后处理会话隔离和发布验证。除非前一切片的验收条件已满足，不应跳到后一切片。

## 产品合同

用户需要能清楚选择两种意图：

| 意图 | 用户可见行为 | 安全承诺 |
| --- | --- | --- |
| 当前轮结束后发送 | 持久化入队；当前 Kiro 轮及其工具调用不被打断；收到本轮结束信号后再投递 | 绝不因入队动作调用 Kiro 聊天命令 |
| 立即发送 | 明确确认后立即调用 Kiro 聊天输入；若当前轮正在运行，Kiro 可能中断它 | 不假装这是无中断操作；命令结果不明确时不自动重复发送 |

默认动作始终是“当前轮结束后发送”。立即发送是显式的、带风险提示的覆盖动作。

### 不在本轮计划内

- 不修改 Kiro 安装包或聊天 WebView bundle；
- 不把一个队列任务升级成“保证任务完成”的长目标；
- 不在没有证据的情况下承诺 Kiro 私有命令跨版本稳定；
- 不把 usage-dashboard 纳入工作范围。

## 现状与首要风险

现有实现已经具备纯状态机、原子状态存储、hook CLI、VS Code Tree View 和聊天投递适配逻辑。延后投递的主路径是：

~~~text
UserPromptSubmit -> agent busy
Stop -> promote pending task
VS Code extension -> claim -> submit -> running
next Stop -> done
~~~

首要风险在“立即发送”路径：当前代码为允许投递而将 agent.busy 强制置为 false。若旧轮因立即发送而结束，其 Stop 事件与新 prompt 的 UserPromptSubmit 事件交错，旧 Stop 可能把刚提交的新队列任务提前标记为 done。

第二个风险是私有聊天命令的调用无法提供跨进程原子确认：扩展可能在命令已送达 Kiro 后崩溃，重启时无法区分“未发送”和“已经发送但还没记账”。这类情况自动重试会产生重复 prompt。

## 交付语义

目标不是无法证明的“exactly once”，而是以下可验证的语义：

1. 同一条任务同一时刻最多只有一个窗口持有投递 claim。
2. 扩展在调用 Kiro 私有命令前，先把投递尝试持久化。
3. 收到“命令调用抛错”时，任务可安全回到 pending 或 failed。
4. 命令可能已送达、但无法确认结果时，任务进入 delivery_unknown，绝不自动重发。
5. 只有观察到与该投递相匹配的 prompt 启动后，任务才进入 running。
6. 只有与该 running 任务匹配的 Stop 才能将其标为 done。
7. 用户始终可以查看、取消或明确重试 delivery_unknown 任务。

这会优先避免重复或静默丢失，而不是为了“自动恢复”猜测 Kiro 已经做了什么。

## 目标状态机

实现可以采用不同字段名，但以下状态含义与转换是不变的：

~~~mermaid
stateDiagram-v2
    [*] --> pending
    pending --> dispatching: claim dispatch
    dispatching --> awaiting_start: Kiro submit command resolved
    dispatching --> pending: command rejected before delivery
    dispatching --> delivery_unknown: process stopped at ambiguous point
    awaiting_start --> running: matching UserPromptSubmit
    awaiting_start --> delivery_unknown: expiry or unmatched lifecycle event
    running --> done: matching Stop
    pending --> cancelled: user removes task
    dispatching --> cancelled: user removes task
    awaiting_start --> cancelled: user removes task
    delivery_unknown --> pending: explicit user retry
    delivery_unknown --> cancelled: user dismisses
    pending --> failed: explicit no-retry failure
~~~

每次投递尝试应有一个新的 attemptId，并至少记录：

- taskId、attemptId、意图（deferred 或 immediate）；
- 目标 workspace，及可用时的目标 session；
- prompt 指纹或其他可用于关联的最小信息；
- claimedBy、claimedAt、submitStartedAt、submitResolvedAt；
- startObservedAt、lastError 与不确定原因。

### 生命周期关联规则

开始实施前必须先在真实 Kiro 中采集 UserPromptSubmit 与 Stop 的 payload，确认 session_id、prompt 与事件顺序的实际形状。不能根据测试夹具假定它们必然存在。

若 Kiro payload 能提供可信的 session 与 prompt 匹配信息：

- UserPromptSubmit 仅在 session 和 prompt 指纹均匹配当前 attempt 时，将 awaiting_start 转为 running；
- Stop 仅在 session 匹配 running task 的 session，且该 task 已观察到 prompt 启动后，才能完成任务。

若 payload 无法提供足够关联信息：

- 不使用“收到任意 Stop 就完成当前任务”的旧规则；
- 采用更保守的 delivery_unknown 或人工确认策略；
- 把这一限制明确显示给用户，而不是隐蔽地降低正确性。

## 模块设计

现有 core/queue.js 已经是一个有价值的纯状态机 Module；应扩展它而不是让 UI、hook 和存储各自复制生命周期判断。

~~~mermaid
flowchart LR
    H["Hook CLI Adapter"] --> L["Queue Lifecycle Module"]
    U["UI Presenter Module"] --> C["Queue Dispatch Controller Module"]
    C --> L
    C --> S["State Store Module"]
    C --> D["Kiro Prompt Dispatcher Adapter"]
    S --> F["Queue state file"]
    D --> K["Kiro private chat commands"]
~~~

### Queue Lifecycle Module

这是核心的深 Module。它的 Interface 应以用户动作和外部事件表达，不让调用者手写 status 字符串或直接修改任务字段。

它负责：

- 入队、取消、重排、暂停、恢复；
- claim、提交前记录、提交成功、提交失败；
- 观察 prompt 启动与 turn 结束；
- 超时回收和 delivery_unknown 判定；
- 返回可供 UI 展示的结果与下一步动作。

它不负责：

- 读写文件；
- 调用 VS Code；
- 调用 Kiro 私有命令；
- 选择当前聊天 tab。

### State Store Module

保留现有原子写入和锁的职责，演进 state version 与迁移逻辑。其 Interface 继续是“对一个已解析 target 进行串行 read-modify-write”，不把状态机细节泄漏到调用者。

state version 从 1 升级时，必须保留已有 pending 顺序、历史记录和暂停状态。旧的 dispatching/running 状态不能直接猜测为成功；应迁移为可解释的待恢复或 delivery_unknown 状态。

### Kiro Prompt Dispatcher Adapter

Kiro 私有命令属于真正的外部依赖，因此这里是一个真实 Seam。定义一个小 Interface，例如：

~~~text
inspect() -> supported modes / diagnostic
submit({ text, sessionId, mode }) -> accepted receipt or typed failure
~~~

生产 Adapter 封装 kiroAgent.focusChatInput、kiroAgent.sessions.sendPrompt 和多行 prompt 结构；测试 Adapter 用受控结果模拟成功、抛错、延迟和不确定交接。

除该 Adapter 外，其他代码不得直接调用 Kiro 聊天命令。这样 Kiro 版本兼容、降级提示与投递格式能集中维护，获得 Locality。

### Queue Dispatch Controller Module

从现有 extension.js 中提取“何时可投递、谁拿 claim、如何调用 Dispatcher、如何写回结果”的协调逻辑。它使用 State Store Module 和 Prompt Dispatcher Adapter，但不依赖 Tree View 或状态栏。

UI 与 hook 都通过 Queue Lifecycle Module 产生事件；Controller 只在状态表示可投递且当前窗口有资格投递时工作。

### UI Presenter Module

Tree View、Quick Pick、状态栏和 command 注册只负责呈现与收集用户意图。它不判断投递是否安全，不手改 agent.busy，不直接调用 Kiro 私有命令。

## 分切片执行计划

### TQ-0：建立真实行为基线

目的：先把 Kiro 行为从假设变成可复现证据。

工作：

1. 在目标 Kiro 版本记录 UserPromptSubmit、Stop、SessionStart 的真实 payload 样例，并脱敏。
2. 验证正常结束、用户中断、立即发送导致的旧轮结束、新 prompt 启动、扩展重启这五种事件顺序。
3. 验证两个 Kiro 窗口打开同一 workspace 时，现有 claim、hook 和聊天命令的实际表现。
4. 将结果写到 packages/task-queue/docs/COMPATIBILITY.md，并更新 README 的已验证版本。

验收：

- 每个关键场景都有可复现步骤、事件顺序和 Kiro 版本；
- 明确 prompt/session 能否用来关联生命周期；
- 未确认的行为列为风险，不进入实现假设。

依赖：无。

### TQ-1：投递状态机与安全迁移

目的：去除“强制 idle 后立即发送”造成的完成竞态。

工作：

1. 将状态升级为版本 2，引入 attemptId、delivery intent、awaiting_start 与 delivery_unknown 语义。
2. 用显式 lifecycle event 取代“任何 Stop 完成所有 running 任务”。
3. 把旧 running/dispatching 状态的迁移行为定义为保守、可解释的结果。
4. 保留现有队列排序、暂停、取消、claim 和锁行为。
5. 增加纯状态机测试，覆盖旧 Stop 先到、新 prompt 先到、重复 hook、过期 handoff、取消和迁移。

验收：

- 立即发送场景中旧 Stop 不会完成新任务；
- 同一 attempt 的重复事件幂等；
- 不存在“自动把不明确投递再发一次”的转换；
- 原有 task-queue 测试和新增状态机测试都通过。

依赖：TQ-0。

### TQ-2：提取 Kiro Prompt Dispatcher 与 Dispatch Controller

目的：把私有命令与 UI 从投递正确性中隔离。

工作：

1. 引入 Prompt Dispatcher Adapter，并将现有 chatInput、acp、多行文本处理移入其中。
2. 引入 Dispatch Controller，集中 claim、提交前落盘、提交结果写回、超时与诊断。
3. 用 fake Dispatcher Adapter 写成功、明确失败、命令已调用后进程停止、慢响应和多窗口竞争测试。
4. UI 层与 CLI 层不再直接调用 Kiro 聊天命令或修改投递状态。

验收：

- 搜索代码后，Kiro 私有聊天命令只出现在生产 Dispatcher Adapter 与其兼容性测试中；
- Controller 通过 fake Adapter 的测试即可覆盖全部投递分支；
- 明确失败可重试，结果不明进入 delivery_unknown；
- 现有聊天输入和 acp 模式保持可用。

依赖：TQ-1。

### TQ-3：明确的“延后发送 / 立即发送”交互

目的：让用户不需要理解内部状态机也能正确表达意图。

工作：

1. 将现有“Add Task”命名和文案统一为“当前轮结束后发送”。
2. 新增“立即发送”命令与入口；当前轮 busy 时展示明确的中断警告和确认按钮。
3. 立即发送也先创建持久任务与 attempt，再交给 Controller，不走临时旁路。
4. Tree View 按“等待当前轮”“等待启动”“正在运行”“需要处理”“最近记录”呈现任务。
5. 为 delivery_unknown 提供“查看原因 / 明确重试 / 取消”动作。
6. 保留向前兼容的旧命令 ID 一段时间，避免已配置的快捷键和 command URI 失效。

验收：

- 在 busy 状态入队时，测试证明零 Kiro 聊天命令被调用；
- 立即发送的确认文字说明会中断当前轮；
- 用户可从 UI 看懂每条任务为何等待或需要处理；
- 立即发送失败或不确定时不丢失任务。

依赖：TQ-2。

### TQ-4：会话隔离决策与实现

目的：解决“一个 workspace 内多个 chat tab/窗口共用一个队列”的语义问题。

先做决策门：

1. 实现或验证一个 Session Locator Adapter，能可靠识别当前聚焦 Kiro chat 的 session。
2. 在不同 tab、不同窗口、窗口切换和重启时验证它。
3. 若不能稳定识别，当前版本保持“workspace shared queue”，在 UI 明确显示此范围，并不假装是单会话队列。

若 Locator 通过验证，再实施：

1. 默认按 workspace + session 分槽保存任务；
2. 提供显式的 workspace shared queue 作为高级选项，而不是隐式默认；
3. 迁移旧队列时询问或放入 legacy/shared 槽，绝不静默猜测归属；
4. Dispatcher 只对当前窗口有资格投递的 session claim。

验收：

- 多 tab 时任务不会被错误提交到另一个聊天；
- 一个 tab 的 Stop 不会完成另一 tab 的任务；
- 无法确定目标 session 时，系统拒绝自动投递并给出可执行说明。

依赖：TQ-0、TQ-3。若决策门失败，记录结论并跳过 session 分槽实施，不能用猜测替代。

### TQ-5：恢复、可观测性、安装与发布验证

目的：让用户能信任故障后的状态。

工作：

1. 增加每条任务的简洁事件历史：入队、claim、提交、启动、结束、失败、用户操作。
2. 为状态文件损坏、锁超时、扩展重启、Kiro 重启、hook 缺失和私有命令不可用提供诊断。
3. 扩展 CLI 的 status JSON，使其显示 scope、active attempt、delivery_unknown 和建议动作。
4. 更新安装器诊断、README、skill、包内兼容性文档和项目路线图。
5. 建立人工 smoke test 清单，覆盖正常延后、立即发送、恢复、多窗口和升级后兼容性。

验收：

- 用户不需要打开 JSON 文件就能解释队列为何没有继续；
- 安装遗漏 hooks 或私有命令失效时有明确告警；
- 自动化测试、打包测试与目标 Kiro 版本的手工 smoke test 全部通过；
- 新旧安装路径和卸载保留队列状态的行为都有文档。

依赖：TQ-1 至 TQ-4。

## 测试矩阵

| 层 | 依赖类型 | 应测内容 |
| --- | --- | --- |
| Queue Lifecycle Module | in-process | 状态转换、幂等性、迁移、取消、排序、超时、事件乱序 |
| State Store Module | local-substitutable | 原子写、锁竞争、损坏状态、跨进程顺序、版本迁移 |
| Dispatch Controller | fake Prompt Dispatcher Adapter | 成功、明确失败、结果不明、claim 竞争、重启恢复 |
| Prompt Dispatcher Adapter | VS Code stub + Kiro bundle probe | chatInput/acp 参数、多行文本、能力诊断 |
| 真实 Kiro | 人工 smoke test | hooks 事件顺序、立即中断、延后不打断、多窗口、重启 |

测试应穿过每个 Module 的 Interface 断言可观察结果，而不是依赖内部字段布局。保留现有纯状态机测试的价值；当新的深 Module 接口覆盖旧的浅层测试时，再删除只验证内部实现细节的测试。

## 执行顺序与交接

执行者应一次只接一个切片，并在完成时交付：

1. 改动范围与关键设计决定；
2. 自动化测试命令及结果；
3. 真实 Kiro 手工验证的版本、步骤和结果；
4. 已知剩余风险；
5. 更新后的文档链接。

建议交接顺序：TQ-0 -> TQ-1 -> TQ-2 -> TQ-3 -> TQ-4 决策门 -> TQ-4 实施（若通过） -> TQ-5。

任何发现 Kiro 事件无法可靠关联的证据，都应立即反馈给计划者；这会改变 TQ-1 和 TQ-4 的实现策略，但不应被局部 workaround 掩盖。
