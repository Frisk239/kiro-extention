# goal-mode

给 Kiro IDE 加一个 Codex 风格的 `/goal` 模式：一个**持久化的目标 + 完成契约**，Kiro 会一直干活到证据证明达成、预算用尽，或者诚实地报告被卡住。

不是"更长的 prompt"，而是一份契约：目标状态、证明它的证据、不能被破坏的约束、以及预算。

---

## 为什么是这个架构

先说清楚约束，这决定了实现方式。

Kiro **没有公开（declared）** 的扩展 API 来操作 chat agent：`package.json` 里没有声明相关命令，`kiro.kiro-agent` 也没有导出可用的 exports，官方文档里也没有这类 API。

> **更正。** 这一节原来写的是「Kiro 没有给第三方扩展提供任何操作 chat agent 的 API」，那个说法过头了，同仓库的 [side-session FINDINGS.md](../side-session/docs/FINDINGS.md) 指出了这一点：kiro-agent 用 `registerCommand` 注册了约 50 个**未在 `package.json` 声明**的命令，其中若干构成了会话编排能力。同仓库的 [task-queue](../task-queue) 就是靠 `kiroAgent.focusChatInput({ prompt, submit: true })` 真的往 chat 里提交 prompt 的。
>
> 所以准确的说法是：**存在可用的私有命令，但没有受支持的公开 API。** 未声明意味着不保证兼容，Kiro 升级随时可能改掉。本包因此仍然选择只用 Kiro 自己的扩展机制（MCP + skill + hook）来实现主流程 —— 那些是有文档、有版本承诺的面。如果将来要把续跑改成扩展驱动，`focusChatInput` 是可行的路，但那是拿稳定性换即时性。

按这四层拼出完整功能：

| Codex `/goal` 的层 | 本包对应的实现 |
| --- | --- |
| SQLite 表存 thread goal | `mcp/lib/store.mjs` —— 按 workspace 存一份 JSON，原子写入 |
| app-server 的 JSON-RPC 方法 | MCP 协议（`mcp/goal-server.mjs`，手写 stdio JSON-RPC，零依赖） |
| 模型可见的 `create_goal` / `update_goal` / `get_goal` | 9 个 MCP 工具（`mcp/lib/tools.mjs`） |
| runtime 的续跑调度 + 预算记账 | `goal_next` 这个"循环原语" + `mcp/lib/goal.mjs` 状态机 |
| TUI 的斜杠命令 + 状态栏 | Skill `/goal`（`skills/goal/SKILL.md`）+ 可选的状态栏扩展 |

**续跑机制的关键取舍**：Codex 是运行时在 turn 结束后自动再发一轮。IDE 里没有这个钩子（`Stop` hook 的 stdout 会被忽略，官方文档明确写 `Stop` 不能 block）。所以本包把循环放在**同一个 turn 内**：`goal_next` 每次返回一段 directive，只要 verdict 是 `continue`，Skill 就要求 agent 不许结束回答、继续下一轮。循环的终止条件全部由服务端判定，模型说了不算。

这也更贴近 Kiro CLI 自带的 `/goal`（默认 5 轮迭代），本包的默认迭代上限就设成了 5。

---

## 实测踩到的坑：Kiro 不给 MCP server 传 workspace

这条是装完真跑起来才发现的，值得单独写，因为它会**跨项目串目标**。

现象：本会话在 `D:\Tools\Kiro` 里调 `goal_get`，读回来的却是另一个窗口（`D:\code\multi-agent`）刚设的目标。

排查链：

1. `~\.kiro\goals\` 下只有一个文件 `Kiro-827fe6c5a5.json`，是 `D:\Tools\Kiro` 的路径哈希 —— 说明两个窗口写的是同一份状态。
2. `Get-CimInstance Win32_Process` 显示有 2 个 `goal-server.mjs` 进程；日志目录确认 window1 = `D:\Tools\Kiro`、window2 = `D:\code\multi-agent`。
3. 反查 `kiro.kiro-agent/dist/extension.js`（22 MB）：`new StdioClientTransport({ ..., cwd: t16.cwd || s33 })`，调用处是 `constructStdioTransport(this.config, this.cwd)`。两者都没设 → `cwd: undefined` → 子进程**继承 Kiro 主进程的 cwd，也就是安装目录**。
4. 顺手排除了两条本来指望的自动路径：
   - MCP 的 `roots` 能力：Kiro 客户端只声明 `capabilities: { elicitation: ... }`，`ListRootsRequestSchema` 仅出现在 schema 定义和 union 里，没有注册 handler → **不支持 roots**。
   - mcp.json 里的 `${workspaceFolder}` 变量替换：全文只有 1 处 `${workspaceFolder`，是日志模板字符串 → **不支持替换**。

所以 `process.cwd()` 在 Kiro IDE 里根本不能当 workspace 用。这个 bug 只因为当时的 workspace 恰好就是安装目录才暴露；换任何别的项目组合，它会安静地把 A 项目的目标喂给 B 项目的 agent。

修法是分层解析 + 拒绝猜：

| 优先级 | 来源 | 说明 |
| --- | --- | --- |
| 1 | `KIRO_GOAL_WORKSPACE` 环境变量 | 在**项目级** `.kiro/settings/mcp.json` 里钉死，精确且不需要模型配合 |
| 2 | 调用方传的 `workspaceRoot` | agent 知道自己在哪个 workspace；skill 要求每次都传 |
| 3 | `process.cwd()` | 仅当它**不像** Kiro 安装目录时才采用 |
| 4 | 拒绝 | 返回 `workspace_unresolved`，而不是随便挑一个 |

1 和 2 同时存在且不一致 → 返回冲突错误，不静默偏向任何一边。

再加两道安全网：

- 每个目标记录里存 `workspaceRoot`。所有工具在动手之前先比对；不匹配就返回 `workspace_mismatch` 并**拒绝执行** —— `goal_next` 连迭代数都不会加，不会烧掉别人的预算。
- `goal_get` 遇到不匹配会带一个 `workspaceMismatch` 字段，skill 要求 agent 见到就停下来上报。

给项目钉死（推荐，最省事）：

```powershell
node install.mjs --pin "D:\path\to\project"
```

写到该项目的 `.kiro/settings/mcp.json`（Kiro 的项目级配置覆盖用户级），之后那个项目就完全自动隔离。

随时诊断某个目录会解析成什么：

```powershell
node "$HOME\.kiro\goal-mode\mcp\goal-server.mjs" --where
```

如果你是从修复前的版本升级，旧目标会滞留在按安装目录哈希命名的那个文件里。一次性搬过去：

```powershell
node "$HOME\.kiro\goal-mode\mcp\goal-server.mjs" --adopt "D:\path\to\project"
```

它会把迭代数、证据台账原样带过去，给目标补上 `workspaceRoot`，并把旧文件改名留底（不删）。

## 安装

需要 Node 18+。没有任何 npm 依赖，不需要构建。

```powershell
cd D:\Tools\Kiro\kiro-extention\packages\goal-mode

# 先看会改哪些文件，不落盘
node install.mjs --dry-run

# 真正安装
node install.mjs
```

安装脚本会动这些位置：

```
~/.kiro/goal-mode/mcp/**          MCP 服务端（复制过去）
~/.kiro/skills/goal/**            /goal 斜杠命令
~/.kiro/agents/goal-runner.md     可选的自定义 agent（--no-agent 可跳过）
~/.kiro/settings/mcp.json         只新增一个 "goalmode" 条目，改前自动备份
```

`mcp.json` 是**增量合并**的：已有的 server、key、env 一个都不碰，改之前先复制一份 `.bak-<时间戳>`。如果那个文件不是合法 JSON，脚本会直接报错退出，不会覆盖它。

（已确认你机器上这个文件存在、用的是 `mcpServers` 根键、里面有 3 个 server，其中一个带 API key —— 合并会原样保留。）

同样已确认：`~/.kiro/skills/` 下有 26 个 skill，没有叫 `goal` 的，所以 `/goal` 不会撞名。

装完：

```powershell
# 不启动 Kiro 也能自检
node "$HOME\.kiro\goal-mode\mcp\goal-server.mjs" --selftest
node "$HOME\.kiro\goal-mode\mcp\test\run-tests.mjs"
```

然后重启 Kiro（或在 Kiro 面板的 MCP Servers 里 reconnect `goalmode`），确认连上并列出 9 个工具。

卸载：

```powershell
node uninstall.mjs            # 也会删掉历史目标记录
node uninstall.mjs --keep-state
```

---

## 用法

```
/goal                         查看当前目标状态
/goal <目标描述>              设定目标并开始跑
/goal pause                   暂停（暂停期间不计时间预算）
/goal resume                  继续；被预算掐停时要给额度才能续
/goal change 我们的目标是xxx   改目标：保留迭代数和证据台账
/goal new <目标描述>          全新目标：归档当前的，预算重置
/goal delete                  删除目标（注意：已改的文件不会回滚）
```

`clear` 是 `delete` 的别名。当前已有目标、而你直接给了一句新目标描述时，skill 会**问一次**是 change 还是 new —— 不会替你猜，猜错会扔掉你花了好几轮才攒出来的证据台账。

行内 flag：`--max N` 设迭代上限，`--minutes N` 设挂钟预算。

弱目标 vs 可用目标：

```
弱： /goal 把性能优化一下

可用： /goal 把 checkout 的 p95 延迟降到 120ms 以下，用 checkout benchmark 验证，
       同时 correctness 测试套件保持全绿。只改 checkout 服务和它的测试。
       每轮记录改了什么、benchmark 什么结果、下一步试什么。
       如果 benchmark 跑不起来或者没有可行路径了，就停下来报告尝试过的路径、
       已有证据、卡点，以及需要我提供什么。 --max 8
```

Skill 会把这段话拆成六件事：outcome / 验收标准（每条带验证命令）/ 约束 / 边界 / 迭代策略 / 卡住时的停止条件，写进 `goal_set`，然后把契约回显给你确认，再开始烧预算。

---

## 循环长什么样

```
goal_next ──▶ verdict "continue" ──▶ 干活 ──▶ 跑验证 ──▶ goal_record_evidence ──┐
   ▲                                                                            │
   └────────────────────────────────────────────────────────────────────────────┘
```

一个真实迭代大致是：

1. `goal_next` 返回 directive（当前第几轮、哪些验收标准还没满足、约束是什么、下一步做什么）
2. agent 用**自己的 shell 工具**跑验证命令 —— 不是让 MCP 服务端去跑
3. `goal_record_evidence` 把命令、退出码、关键输出记进证据台账，**失败也要记**
4. 再调 `goal_next`

### 9 个工具

| 工具 | 谁调 | 作用 |
| --- | --- | --- |
| `goal_set` | 模型（用户要求时） | 建立/替换目标契约。换目标 = 重置用量；同一目标 = 只更新预算，保留用量 |
| `goal_amend` | 模型（`/goal change`） | 原地改目标，保留迭代数和证据台账，记修订历史 |
| `goal_get` | 模型 | 读契约、覆盖率、证据台账、预算 |
| `goal_next` | 模型 | **循环原语**：记账、判定所有停止条件、返回 verdict + directive |
| `goal_record_evidence` | 模型 | 追加一条证据 |
| `goal_complete` | 模型 | 标记完成 —— **每条验收标准都有 confirmed 证据才允许** |
| `goal_block` | 模型 | 诚实认卡：尝试过的路径 + 卡点 + 需要什么 |
| `goal_pause` / `goal_resume` / `goal_clear` | **用户** | 生命周期控制；SKILL.md 禁止模型自己调 |

这个"模型能做什么 / 用户能做什么"的不对称是照抄 Codex 的设计：模型可以开目标、可以宣布完成（但要有证据），暂停/恢复/清除属于用户。之所以它们仍然以 MCP 工具的形式存在，是因为 MCP server 没有别的通道进 IDE —— 约束是靠 prompt 层（SKILL.md）落地的，不是靠协议强制的。这是和 Codex 的一个真实差异。

### 停止条件

循环有界，全部由服务端判定：

| verdict | 触发 | agent 该做什么 |
| --- | --- | --- |
| `ready_to_complete` | 所有验收标准都有 confirmed 证据 | 复核台账 → `goal_complete` |
| `stop_budget` | 迭代上限或时间预算用尽 | 报告进展、未满足项、下一步、需要什么才能解锁。**不是成功** |
| `stop_no_progress` | 连续 2 轮没记下任何证据 | 停下来说明为什么验证不出东西。非终态，可 `/goal resume` |
| `stop_blocked` | 调了 `goal_block` | 报告卡点 |
| `stop_paused` | 用户暂停 | 总结后结束 |
| `stop_terminal` | 已经 complete / blocked | 报告已记录的结果 |
| `no_goal` | 没有目标 | 结束。不许自己造一个目标 |

`stop_no_progress` 是防打转的：光读代码不产出证据的迭代不算进展。它不是终态，状态仍然是 `active`，用户可以恢复。

### 完成必须有证据

`goal_complete` 在有任何验收标准缺少 `confirmed` 证据时会直接拒绝，并把缺哪些告诉模型。证据强度分五档，只有 `confirmed` 能消掉一条验收标准：

`confirmed`（证明了）/ `approximate`（接近但不精确）/ `support_only`（间接支持）/ `failed`（跑了没过）/ `blocked`（跑不起来）

这样"重建出来的图表"、"数值接近"、"测试全绿"不会被拍平成同一句"搞定了"。

---

## 中断、恢复、跨会话

Kiro 里没有「暂停正在工作的 agent」这个动作，实际用法就是**直接终止**。所以这条路径必须是一等公民。

### 终止后状态会怎样

什么都不会坏。状态文件是每次工具调用后就落盘的，被杀掉的那个 turn 只是没有下一次写入：

- `status` 仍是 `active`（它确实还是个活着的目标，只是没人在推它）
- `iterations`、证据台账、`iterationLog` 全部保留到最后一次成功的工具调用
- 已经 `confirmed` 的验收标准不会退回

唯一原本会出问题的是**挂钟计费**：`goal_next` 按 `now - lastTickMs` 计时，你终止后隔一小时回来，会被记上 3600 秒，设了 `--minutes` 预算的话一次就爆。现在两层挡住：

1. **单次计费上限 300 秒**（无需任何 hook，默认生效）。超出部分记到 `idleSecondsNotCharged`，不计入预算。
2. **`Stop` hook 在每个 turn 结束时冻结时钟**（精确解）。turn 之间不算时间，于是挂钟预算的含义变成「agent 真正花掉的时间」，而不是「从你开始算起的时间」。

### 恢复：输入什么

```
/goal resume          最直接。对 paused、budget_limited、以及被终止后仍是 active 的目标都有效（幂等）
/goal                 只看状态，不干活
/goal resume +10      顺手把迭代上限加 10
```

`/goal resume` 会让 agent 先 `goal_get` 读回契约和证据台账 —— 那份台账比对话里的任何总结都可靠，它是上一轮**真正验证过什么**的记录。已经 confirmed 的不会重做。

关掉 Kiro 再开也一样，状态在磁盘上。装了 `SessionStart` hook 的话更省事：新会话开局就会自动被注入一段目标摘要，你不用先去问「上次干到哪了」。它明确写了「不要自己续跑，等用户说 resume」，所以不会一开会话就乱动。

### 三个 hook

`node install.mjs --hook <项目路径>` 会装一个文件、三条 hook：

| 触发 | 动作 | 作用 |
| --- | --- | --- |
| `Stop` | `goal-cli.mjs turn-end --on-interrupt pause` | 冻结时钟；循环被打断则暂停目标 |
| `SessionStart` | `goal-cli.mjs status --brief` | 新会话注入目标摘要 |
| `UserPromptSubmit` | `goal-cli.mjs user-took-over` | 用户发言 → 重置自动续跑额度 |

### 「终止 = 暂停」是怎么实现的

Kiro 里没有「暂停正在工作的 agent」，实际操作是点停止按钮把当前 turn 掐掉。这套东西把那个动作解释成**暂停**。

识别信号是 `lastVerdict`：skill 明令 agent 在 verdict 是 `continue` 时不许结束 turn，所以**正常收尾一定留下某个 `stop_*`**。turn 结束时若 `lastVerdict === 'continue'`，说明它是在循环中途被掐断的 —— 用户点了停止、报错、或者模型自己提前收尾。

`--on-interrupt` 三种策略：

| 值 | 行为 |
| --- | --- |
| `pause`（默认） | 置为 `paused`，记下 `interruptedAtMs`，stdout 为空 → turn 正常结束。用 `/goal resume` 继续 |
| `continue` | 请求 Kiro 续跑，最多 `MAX_AUTO_CONTINUATIONS`（3）次；额度用尽则退回 pause |
| `nothing` | 只冻结时钟，状态不动 |

拼错的值一律退化成 `pause`，不会意外变成续跑。额度在两种情况归零：用户发消息，或记下新证据（真进展）。

这个设计顺带消掉了最后一个危险未知项。原来的两难是「abort 时 Stop 会不会触发」——
如果会，自动续跑就在跟你的终止意图对抗。改成 pause 之后两种情况都安全：

- `Stop` 在 abort 时触发 → 目标被暂停，正是想要的
- 不触发 → 状态保持 `active`，等价于没装 hook，也没坏处

**默认配置下不可能出现无限循环。**

`goal-cli.mjs` 也能手动用，不依赖 hook：

```powershell
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" status          # 完整状态卡
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" pause           # 真正暂停（终止 agent 后补一刀）
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" resume +10
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" list            # 机器上所有目标 + 归属文件夹
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" where           # 诊断 workspace 解析
```

### Kiro 的 Stop hook 真实契约（文档是错的）

官方 IDE 文档说 `Stop` 不能 block、stdout 被忽略。**读实现发现不是这样**，`kiro.kiro-agent/dist/extension.js` 里：

```js
// 只有 Stop 触发会走这个解码
m52 = trigger === Stop ? Me2(exitCode, stdout, stderr) : undefined
continueDecision: m52?.continue ?? false,  continueReason: m52?.reason

function Me2(exitCode, stdout, stderr) {
  if (exitCode === 1) return { continue: true, reason: stderr.trim() || stdout.trim() };
  if (exitCode === 0) return Ue2(stdout);
}
function Ue2(stdout) {                       // exit 0 分支
  const n = JSON.parse(stdout).hookSpecificOutput ?? JSON.parse(stdout);
  if (n.decision === "block") return { continue: true, reason: n.reason };
  return;                                    // 其他一律正常结束
}
```

所以 `command` 动作的 `Stop` hook 有三种结果：

| 返回 | Kiro 的行为 |
| --- | --- |
| exit 0，stdout 是 `{"decision":"block","reason":"..."}`（可包在 `hookSpecificOutput` 里） | **续跑**，reason 作为人类消息注入 |
| exit 1 | **续跑**，reason 取 stderr（stdout 兜底） |
| 其他任何情况（含 exit 0 + 空 stdout） | 正常结束 turn |

续跑的实现是：

```js
case "continue": text += `<HOOK_INSTRUCTION> ${reason} </HOOK_INSTRUCTION>`
...
return { ...state, context: context.withNewMessage(人类消息), shouldRestartGraph: true }
```

**这条链路上没有任何计数器。** 所以：

- 用 `agent` 动作做续跑是**必然无限循环** —— 它产生的 prompt 非空就走同一个 `shouldRestartGraph: true`，无条件。本包因此删掉了原来那个 agent 版 hook。
- 用 `command` 动作是**条件性**的，边界必须由脚本自己提供。

顺便两个文档里没有的东西：hook schema 支持 `confirm: { question, options: [{ id, label, run, continueReason }] }`（hook 可以弹问题给用户选）；`Stop` 的 stdin payload 里带 `user_decision`（用户选了哪个 confirm 选项）。

`mcp/test/hook-decision-tests.mjs` 用 26 项检查覆盖这个 wire format，因为方向错了两边都很糟：多余的 exit 1 会让 agent 无限打转，格式写错则永远不会续跑。其中专门有一项遍历所有子命令断言**没有任何一个会意外 exit 1**。

### 改目标：`/goal change`

`goal_amend` 原地改，**保留 goalId、迭代数、证据台账**，并记一条修订历史（`reason` 必填）。只传要改的字段，其余保持不变。

这里有个必须防的漏洞，而且是测试先抓到的：验收标准的 id 是位置性的（`AC1`、`AC2`），换一批标准之后新的第一条**也叫 `AC1`**，于是证明旧标准的证据会自动算到新标准头上 —— 证据洗白。

修法是给每条证据盖上它所证明的那句话的**内容指纹**：

```js
criterionFingerprint(text) = sha1(text 归一化后).slice(0, 12)
```

`coverage()` 要求 id 和指纹**同时**匹配才计入。改了措辞，旧证据自动失效并被标 `orphanedByAmendment`，保留在台账里备查但不再计数，响应里会告诉你有几条。升级前记的证据没有指纹，按 id 照旧信任，所以在跑的目标不会因为升级被清零（已在真实数据上验证：8 条无指纹证据，6/6 依然成立）。

SKILL.md 里明确写了：**不许为了让已有证据适用而改写标准措辞。** 那正好是这整套设计要防的唯一一种失败。

真要从头开始就用 `/goal new`，它归档当前目标、预算重置。

`goal-cli.mjs` 也能手动用，不依赖 hook：

```powershell
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" status          # 完整状态卡
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" pause           # 真正暂停（终止 agent 后补一刀）
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" resume +10
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" list            # 机器上所有目标 + 归属文件夹
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" where           # 诊断 workspace 解析
```

## workspace 到底是什么

**就是你本地磁盘上一个文件夹的绝对路径** —— 你在 Kiro 里打开的那个根文件夹。这条路径本身就是目标的身份，状态文件名由它算出来：

```js
const resolved   = path.resolve(workspaceRoot);                       // 去掉尾斜杠、解开 ..
const normalised = resolved.replace(/[\\/]+/g, '/')                   // 统一分隔符
                           .replace(/\/+$/, '').toLowerCase();        // 去尾、转小写
const hash       = sha1(normalised).slice(0, 10);                     // 身份
const label      = basename(resolved).toLowerCase();                  // 只为了肉眼可读
// -> ~/.kiro/goals/<label>-<hash>.json
```

所以同一个文件夹的各种写法都归一到同一份状态：

```
D:\code\multi-agent            -> multi-agent-7749c593c8.json
D:\code\multi-agent\           -> multi-agent-7749c593c8.json   尾斜杠
d:/code/multi-agent            -> multi-agent-7749c593c8.json   正斜杠 + 小写盘符
D:\code\Multi-Agent            -> multi-agent-7749c593c8.json   大小写
D:\code\multi-agent\sub\..     -> multi-agent-7749c593c8.json   绕一圈
D:\code\multi-agent\app        -> app-aebcc8b506.json           子文件夹 = 另一个 workspace
```

`label` 也转小写是必要的：否则 `D:\Code` 和 `D:\code` 哈希相同但文件名不同，Windows 上恰好是同一个文件，Linux/macOS 上会变成两份状态、脑裂。

### 三条锐边

**1. 重命名或移动项目文件夹 → 目标会「丢」。** 路径变了就是新身份，旧目标还在磁盘上但没人指向它。用 `list` 找回来，它会标出文件夹已不存在：

```powershell
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" list
# D:\code\old-name   active   3/6 crit, iter 6/40   ...   <-- folder is GONE (renamed or moved?)
```

然后搬到新路径（迭代数和证据台账原样带过去）：

```powershell
node "$HOME\.kiro\goal-mode\mcp\goal-server.mjs" --adopt "D:\code\new-name"
```

**2. 打开子文件夹 ≠ 打开根目录。** 在 `D:\code\proj` 设的目标，在 `D:\code\proj\app` 里看不到。这是设计如此（子项目可以有自己的目标），但如果你习惯有时开根目录、有时开子目录，会觉得目标时有时无。钉死能消除这个不确定性。

**3. 多根 workspace（`.code-workspace` 带好几个文件夹）没有明确定义。** MCP server 只拿到一个路径：钉死了就用钉的那个，没钉就用 agent 声明的那个 —— 而 agent 可能这次报 A、下次报 B，于是变成两个目标。这种项目**务必钉死**：

```powershell
node install.mjs --pin "D:\code\the-folder-you-want"
```

### 一眼看全机器上所有目标

```powershell
node "$HOME\.kiro\goal-mode\mcp\goal-cli.mjs" list
```

输出是「文件夹 → 状态 → 进度 → 目标摘要」，文件夹不存在的会被标出来。

## 并发与隔离：老实说到哪一步

| 维度 | 状态 |
| --- | --- |
| 跨 workspace 隔离 | **可以**。钉死或 agent 声明，两个项目互不可见，且别人的目标一律拒绝执行 |
| 并发写不丢数据 | **可以**。跨进程文件锁 + 原子 rename，两个窗口同时记证据不会互相覆盖 |
| 锁死机恢复 | **可以**。超过 30 秒的锁按陈旧接管，进程崩了不会永久卡住 |
| 同一 workspace 里多个会话/tab | **不隔离**。它们共用同一个目标 |
| 不同 agent（默认 agent vs goal-runner） | 同上，按 workspace 共用，不按 agent 分 |
| 状态文件损坏 | 自动隔离到 `.corrupt-<时间戳>` 并重新开始，不会卡住循环 |

同一 workspace 多会话共用一个目标，是本实现和 Codex 最大的差异。Codex 的目标绑在 thread 上，而 MCP server **看不到 chat thread id** —— 工具调用里没有这个信息，协议也没给。所以「一个 workspace 一个目标」是刻意的简化。

实际影响：

- 两个 tab 都在推同一个目标 → 迭代数会被两边一起消耗，证据台账混在一起。锁保证不丢数据，但**语义上是乱的**。
- 想在一个仓库里并行跑两个目标，目前只能开两个 workspace 文件夹（或者接受它们共享）。

如果这个限制挡住你了，可以做的扩展是给 `goal_set` 加一个 `slot` 名字，一个 workspace 下存多个具名目标，由用户在 `/goal` 里指定。我没做，因为它把「一个持久目标」这个心智模型变复杂了，而且模型很容易记错 slot。需要的话说一声。

## 安全上的取舍

**MCP 服务端不执行任何命令。** 验证命令由 agent 用 Kiro 自己的 shell 工具跑，因此仍然走 Kiro 的 trust / permissions 体系，你能看见、能批准、能拒绝。服务端只保存"验证计划"和事后提交的证据。

代价是模型可以在 `goal_record_evidence` 里写一条它没真跑过的证据。这是有意的取舍：把命令执行权收进一个自动批准的 MCP 工具里，等于绕过 Kiro 的权限模型，那个风险更大。

安装脚本在 `mcp.json` 的条目里只把三个只读/记账工具（`goal_get`、`goal_next`、`goal_record_evidence`）写进 `autoApprove`，会改变契约或宣布结果的 `goal_set` / `goal_complete` / `goal_clear` 不在里面。不过要说清楚：你这个 Kiro 版本（agent 扩展 1.0.428）已经把信任配置迁到了 `~/.kiro/settings/permissions.yaml`（Trust v2），`mcp.json` 里的 `autoApprove` 有可能被忽略。它放在那儿是无害的兜底，真正的批准策略请以 `permissions.yaml` 为准。

目标状态默认存在**仓库外面**（`~/.kiro/goals/<name>-<hash>.json`），不会污染 `git status`。想让契约进 PR 评审，在 `mcp.json` 里给 server 加 `"env": { "KIRO_GOAL_IN_REPO": "1" }`，就会改存到 `<workspace>/.kiro/goal/state.json`。

---

## 可选组件

### 状态栏扩展（`vscode-extension/`）

纯 JS，无构建。状态栏显示 `$(target) Goal 2/3 · iter 4/8`，悬浮显示目标和每条验收标准的勾选状态；命令面板里有 `Goal Mode: Show Status`（输出面板打印完整证据台账）和 `Goal Mode: Open State File`。

**只读**。状态文件的所有者是 MCP 服务端，扩展再去写会和它抢；生命周期一律走 chat 的 `/goal pause` 之类。

打包安装：

```powershell
cd vscode-extension
npx @vscode/vsce package
# 然后在 Kiro 里：Extensions 面板 → ... → Install from VSIX
```

### `goal-runner` agent（`agents/goal-runner.md`）

预置好目标循环规则的自定义 agent，chat 输入框的 agent 选择器里能选到。适合"这个会话专门用来跑一个长目标"的场景。

---

## 和 Codex `/goal` 的已知差异

| 维度 | Codex | 本包 | 原因 |
| --- | --- | --- | --- |
| 作用域 | 一个 thread 一个目标 | 一个 **workspace** 一个目标 | MCP server 看不到 chat thread id。同一 workspace 开两个 chat tab 会共用一个目标 |
| workspace 识别 | 运行时天然知道 thread | 靠环境变量钉死或 agent 声明 | Kiro 不给 MCP server 传 cwd，也不支持 roots。见上文「实测踩到的坑」 |
| 续跑 | 运行时在 turn 结束后自动再发一轮 | 同一 turn 内由 `goal_next` 的 directive 驱动 | IDE 没有可用的 turn-end 续跑钩子 |
| 预算 | token 预算 | **迭代次数 + 挂钟时间** | MCP server 看不到 token 用量 |
| pause/resume | 运行时控制，模型完全碰不到 | MCP 工具，靠 SKILL.md 约束模型不碰 | MCP 没有别的通道 |
| 完成判定 | 模型 `update_goal(complete)`，prompt 要求先审计 | 服务端**强制**校验证据覆盖率，不满足直接拒绝 | 这是本包比 Codex 更严的一处 |
| 防打转 | 一轮没有 tool call 就抑制下一次续跑 | 连续 2 轮没有新证据就停 | 同样目的，换了可观测的信号 |

---

## 目录结构

```
packages/goal-mode/
├─ mcp/
│  ├─ goal-server.mjs         MCP stdio 服务端（手写 JSON-RPC，零依赖）
│  ├─ goal-cli.mjs            hook 侧入口：turn-end / status / pause / resume / where
│  ├─ lib/goal.mjs            契约构建、预算记账、停止条件、directive 模板
│  ├─ lib/tools.mjs           10 个工具的 schema 和实现
│  ├─ lib/store.mjs           持久化：workspace 解析、跨进程锁、原子写、损坏隔离
│  └─ test/run-tests.mjs      37 个用例，零依赖
├─ skills/goal/
│  ├─ SKILL.md                /goal 命令：分发、契约构建、循环规则
│  └─ reference/
│     ├─ writing-goals.md     怎么把模糊需求写成可审计的契约
│     └─ lifecycle.md         状态机、预算、恢复、什么能跨会话存活
├─ agents/goal-runner.md      可选自定义 agent
├─ hooks/goal-continue.json   可选 Stop hook（默认关闭，未实测）
├─ vscode-extension/          可选只读状态栏
├─ install.mjs / uninstall.mjs
└─ package.json               只有 scripts，没有依赖
```

---

## 验证状态

已在 Node v24.14.1 / Windows 上实测通过：

| 项 | 结果 |
| --- | --- |
| `npm test` | 45 单元 + 26 契约，全绿 |
| `node mcp/test/run-tests.mjs` | 45/45（含 10 workspace 归属/路径归一、5 中断与并发、6 改目标与证据洗白、2 续跑边界） |
| `node mcp/test/hook-decision-tests.mjs` | 26/26（Stop hook 的 stdout 契约与三种中断策略） |
| `node mcp/goal-server.mjs --selftest` | 协议协商 2025-06-18，列出 9 个工具 |
| `node mcp/goal-server.mjs --where` | 正确解析出 workspace 和 state 路径 |
| 真实 stdio JSON-RPC 端到端 | 17 项检查全过 |
| `node install.mjs --dry-run` / `uninstall.mjs --dry-run` | 路径解析、mcp.json 备份+合并计划正确 |

端到端那一轮覆盖的是**协议层 + 完整目标生命周期**：`initialize` 握手、`notifications/initialized` 不打断流、`ping`、`tools/list` 返回 9 个、未知方法返回 `-32601`、`goal_set` → `goal_next`（directive 里正确带出 `iteration 1 of 3` 和两条未满足标准）→ `goal_complete` 在零证据和半覆盖时**两次被拒**（`evidence_missing`）→ 补齐证据后 verdict 翻成 `ready_to_complete` → 完成并输出预算报告 → 已完成的目标再调 `goal_next` 返回 `stop_terminal` 不会重启 → 状态正确落盘。

还没验的两项，都依赖真实 Kiro 运行时：

1. **Skill 的参数传递** —— IDE 里 `/goal` 后面的文本会不会以 `$ARGUMENTS` 形式注入没有官方文档。SKILL.md 已按"拿得到就用、拿不到就从对话消息里读"两种情况都写了，理论上都能工作，但需要你实际用一次确认。
2. **用户主动终止 turn 时 `Stop` hook 会不会触发。** 现在这一条**不再是安全前提**（见「终止 = 暂停」），只影响能不能做到自动暂停：触发就自动暂停，不触发就保持 `active`，两种都不会坏事。

第 2 项的验证办法。探针本身零风险：只写日志，exit 0 + 空 stdout，按上面那份契约不可能引发续跑。

```powershell
# 探针已装在 D:\Tools\Kiro\.kiro\hooks\probe-*.json
# hook 是会话开始时读入的，必须开新会话才生效
Get-Content D:\Tools\Kiro\kiro-extention\packages\goal-mode\tmp-probe.log
```

在新会话里做两件事：先正常问一句话（看 `Stop` 有没有出现），再让 agent 干一件长活并**中途点终止**（看有没有第二条 `Stop`）。两种 payload 一比就有答案。

验完删掉 `tmp-probe.mjs`、`tmp-probe.log`、`.kiro/hooks/probe-*.json`。

另外一句：这个项目现在建在 `d:\Tools\Kiro\` 也就是 Kiro 的**安装目录**下面。Kiro 升级时安装目录可能被覆盖或清理，建议把 `goal-mode\` 整个文件夹移到你正常放代码的地方；安装脚本只依赖自身所在目录的相对路径，移到哪儿都能跑。
