# 可行性实测记录

目标：给 Kiro 加一个「辅助会话 / side session」——从侧边栏一键弹出，弹出瞬间继承主会话上下文，点 × 即销毁。

所有结论都在 **Kiro 1.0.428 / Windows / Node v24** 上实测过。探测脚本在 `tmp/`（只读，不修改 Kiro 任何文件）。

> 背景约束：同目录的 `kiro-goal-mode/README.md` 曾断言「Kiro 没有给第三方扩展提供任何操作 chat agent 的公开 API」。**这个结论只对 `package.json` 里声明的命令成立。** 本次探测发现 kiro-agent 用 `registerCommand` 注册了 50 个**未在 `package.json` 声明**的命令，其中若干正好构成完整的会话编排 API。见 §2。

---

## 1. 主会话上下文在磁盘上的位置与格式

### 位置

```
~/.kiro/sessions/<workspaceHash>/sess_<uuid>/
├─ session.json        会话元数据
├─ messages.jsonl      完整对话流水（append-only）
├─ publish.cursor      已发布游标
├─ snapshots/<hash>/   文件快照（rewind 用）
└─ sub-executions/*.jsonl   子 agent 的执行流水
```

探测命令与输出（截取）：

```powershell
Get-ChildItem "$HOME\.kiro\sessions" -Recurse |
  Select-Object Mode,Length,LastWriteTime,FullName |
  Sort-Object LastWriteTime -Descending | Select-Object -First 25
```

```
-a----     713 2026/7/31 22:42:08 ...\sessions\61b5b19737f0f8e7\sess_a51001a5-...\session.json
-a----   42996 2026/7/31 22:42:08 ...\sessions\61b5b19737f0f8e7\sess_a51001a5-...\messages.jsonl
-a---- 1946128 2026/7/31 22:42:08 ...\sessions\1a55680c8bb3f7d7\sess_732c2359-...\messages.jsonl
```

`messages.jsonl` 是**实时追加**的：上面这一行的时间戳就是本会话正在进行中的那一刻。所以「弹出瞬间复制一份」在磁盘层面是可行的，不需要任何 IDE 内部 API。

### `<workspaceHash>` 的算法（已破解）

16 位十六进制 = `sha256` 前 8 字节，输入是**正斜杠化 + 全小写**的 workspace 绝对路径：

```js
crypto.createHash('sha256')
      .update(root.replace(/\\/g, '/').toLowerCase(), 'utf8')
      .digest('hex').slice(0, 16)
```

用机器上 4 个真实 workspace 全量验证（`tmp/crack-hash.mjs`）：

```
exact matches: [ 'sha256 / fwdLower / head16' ]
sample "d:\Tools\Kiro" wants 61b5b19737f0f8e7
  PARTIAL sha256/fwdLower: 61b5b19737f0f8e75894234e111ec25b...
```

对照表（来自 `~/.kiro/workspace-roots/<hash>/.trust-migration.json`，里面直接写着 `root`）：

| workspace | hash |
| --- | --- |
| `d:\Tools\Kiro` | `61b5b19737f0f8e7` |
| `d:\code\multi-agent` | `1a55680c8bb3f7d7` |
| `d:\code\Live-Tu` | `67253f74911ef60e` |
| `d:\work\lqxx\iparking-enterprise` | `eca74448f13f8f98` |

**取舍**：实现里哈希只当**快速路径**。主路径是扫 `~/.kiro/sessions/*/sess_*/session.json` 并匹配 `workspacePaths` 字段——那是 Kiro 自己写下的权威归属，Kiro 换哈希算法也不会挂。

### `session.json`

```json
{
  "schemaVersion": "1.0.0",
  "dataModelVersion": 1,
  "id": "sess_a51001a5-139c-4f47-9ee9-6a09b17d0b5d",
  "title": "/goal 我想给我的kiro，开发一个辅助会话的功能...",
  "agentMode": "vibe",
  "workspacePaths": ["d:\\Tools\\Kiro"],
  "createdAt": "2026-07-31T14:38:45.809Z",
  "lastModifiedAt": "2026-07-31T14:42:24.137Z",
  "modelId": "claude-opus-5",
  "autopilot": true,
  "effortLevel": "max",
  "status": "in_progress"
}
```

`workspacePaths` 是数组（支持多根），`status: in_progress` 可用来认「活着的会话」。

### `messages.jsonl`

每行一个信封：`{ id, timestamp, payload }`，`payload.type` 区分事件种类。实测出现过 `user`、`turn_start`：

```json
{"id":"831b0986-...","timestamp":"2026-07-31T14:40:36.230Z",
 "payload":{"type":"user","content":"/goal 我想给我的kiro...","images":[],"documents":[],
            "_meta":{"traceparent":"00-...","kiro":{"__callerClientId":"client_3"}}}}
{"id":"1f95e64b-...-turn-start","timestamp":"2026-07-31T14:40:36.240Z",
 "payload":{"type":"turn_start","executionId":"1f95e64b-..."}}
```

**注意编码**：文件是 UTF-8，但 PowerShell 默认按 GBK 解读中文会花屏。实现必须显式按 UTF-8 读。

---

## 2. 辅助会话怎么拿到模型回复

**结论：复用 Kiro 自己的 agent，不需要任何 API key。**

### 2.1 agent 核心走 ACP（Agent Client Protocol）

`resources/app/extensions/kiro.kiro-agent/AGENTS.md` 自述：

> 本包消费 kiro-agent 的四个 `@kiro/*` 包（agent 核心、**ACP transport**、共享类型、chat webview UI）。

`dist/extension.js` 里有完整的 ACP 方法表：

```
session/cancel  session/close  session/fork  session/list  session/load
session/new     session/prompt session/resume session/set_config_option
session/set_mode session/set_model
```

其中 `session/fork` 就是「把一个会话的上下文分叉出一份」的官方原语（`unstable_forkSession`，capability 名 `session.fork`）。它的持久层实现直接印证了 §1 的磁盘格式：

```js
async forkSession(t16) {
  const s33 = await this.loadParentSession(t16.sessionId, t16.parentWorkspacePaths),
        n31 = Fe9(w15(s33.messages), t16.messageId),   // 按 messageId 截断父会话消息
        o32 = n31.messages,
        a37 = `sess_${$40.randomUUID()}`;              // 新会话目录
  ...
}
```

ACP 连接活在 kiro-agent 的扩展宿主里，第三方扩展**拿不到**这个 connection 对象。所以不走 ACP，走下面的命令层。

### 2.2 未声明的命令：完整的会话编排 API

`package.json` 声明了 81 个命令；`registerCommand` 实际注册了 85 个 id，其中 **50 个没有声明**（`tmp/list-commands.mjs`）：

```
registerCommand ids found: 85
declared in package.json: 81
=== NOT declared in package.json (50) ===
  kiro.config.getWorkspaceState
  kiro.config.setWorkspaceState
  kiroAgent.sessions.create
  kiroAgent.sessions.createRemote
  kiroAgent.sessions.sendPrompt
  kiroAgent.sessions.switch
  kiroAgent.viewSession
  kiroAgent.loadSessionWithPrompt
  ...
```

未声明不等于不可调用——`vscode.commands.executeCommand` 对未声明的命令一样有效，只是不出现在命令面板里。逐个核实签名：

| 命令 | 实测签名 | 作用 |
| --- | --- | --- |
| `kiroAgent.sessions.create` | `() => Promise<{ sessionId }>` | 走 ACP `newSession`，配好 model/autonomy/effort，返回新会话 id |
| `kiroAgent.sessions.sendPrompt` | `(sessionId, promptText) => Promise<void>` | 走 ACP `prompt`，**往任意会话注入一轮真实提问** |
| `kiroAgent.viewSession` | `(sessionId, title?) => void` | `switchToSidebarSession`，把会话挂到侧边栏 chat 面板 |
| `kiroAgent.sessions.switch` | `(sessionId, windowId?, source?) => Promise<void>` | 切换活动会话，支持 remote |
| `kiro.config.getWorkspaceState` | `(key) => any` | 读 **kiro-agent 自己的** `workspaceState` |
| `kiro.config.setWorkspaceState` | `(key, value) => Promise<void>` | 写同一个 memento |

源码证据（`dist/extension.js`，为可读做了换行）：

```js
vscode141.commands.registerCommand("kiroAgent.sessions.create", async () => {
  const client2 = await getKiroClient();
  const response = await client2.newSession({ ...buildWorkspaceMeta(), mcpServers: [] });
  await configureSessionModel(client2, response.sessionId, response.configOptions);
  await configureSessionAutonomy(client2, response.sessionId, response.configOptions);
  await configureSessionEffort(client2, response.sessionId);
  ...
  return { sessionId: response.sessionId };
}),

vscode141.commands.registerCommand("kiroAgent.sessions.sendPrompt", async (sessionId, promptText) => {
  const client2 = await getKiroClient();
  await client2.prompt({ sessionId, prompt: [{ type: "text", text: promptText }] });
}),

vscode141.commands.registerCommand("kiroAgent.viewSession", (sessionId, title) => {
  const sessionPanelManager2 = getSessionPanelManager();
  if (!sessionPanelManager2 || !sessionId) return;
  sessionPanelManager2.switchToSidebarSession(sessionId, typeof title === "string" ? title : void 0);
}),

vscode176.commands.registerCommand("kiro.config.getWorkspaceState", (key) => {
  return context3.workspaceState.get(key);
}),
```

**这三个命令连起来就是辅助会话的全部后端**：`create` 拿到空会话 → `sendPrompt` 把主会话上下文快照灌进去 → `viewSession` 弹出来。模型、工具、权限、计费全部沿用 Kiro 自己的，用户不需要配任何 key。

### 2.3 走不通 / 不选的路

| 路 | 结论 |
| --- | --- |
| 直接连 ACP connection | 对象在 kiro-agent 扩展宿主内部，无 exports，拿不到 |
| `kiroAgent.openChatSession` | 交互式：`pickChatSession()` + `pickSessionLocation()` 两个 QuickPick，不接受参数，无法一键 |
| `kiroAgent.startNewChatSession` | 同上，也是 QuickPick 选位置 |
| `kiroAgent.loadSessionWithPrompt(id, prompt)` | **名字骗人**：实测忽略第一个参数，只是 `dispatchEditorAction({ prompt })` 往当前活动 chat 发，不能指定会话 |
| `openSessionInEditor(sessionId, title)` | 存在，但是 webview 内部 API（`agent-chat/api/methods/`），**没有**对应的 vscode 命令；只有侧边栏那条有 |
| 自带 API key 调外部模型 | 能做但没必要，且会脱离 Kiro 的模型/工具/权限体系。留作 fallback，不作主路径 |
| CDP 驱动 webview | Kiro 官方 e2e（`integration-tests-v2`）就是这么干的，但要求带 `--remote-debugging-port` 启动，不适合日常功能 |

---

## 3. UI 怎么挂载 + × 关闭怎么感知

### 3.1 辅助会话就是一个真正的 Kiro 会话 tab

Kiro 的 chat 面板本身支持多会话 tab，命令 `kiroAgent.chat.nextSessionTab` / `previousSessionTab` / `closeSessionTab` 就是给它们用的。`kiroAgent.viewSession(id, title)` 会新增一个 tab 并聚焦。tab 自带 ×。

用户当前布局里 chat 在**第二侧边栏（auxiliary bar）**——从 `state.vscdb` 读到：

```
workbench.auxiliarybar.activepanelid = workbench.view.extension.chat
```

所以「从侧边栏弹出」在这套布局下就是：点一下 → 第二侧边栏出现一个新的辅助会话 tab。

### 3.2 × 关闭可感知：`sessionPanels.entries`

会话面板注册表持久化在 kiro-agent 的 memento 里（`src/extension/agent-chat/session-panels/session-panel-registry.ts`）：

```js
ENTRIES_KEY = "sessionPanels.entries";
FOCUSED_KEY = "sessionPanels.focused";
```

真实数据（`tmp/probe-state.mjs` 直接扫 `state.vscdb` 原始字节）：

```
=== ...\workspaceStorage\67c281f244443cd23cc351074c8b8713\state.vscdb (69632 bytes) ===
  key "sessionPanels.entries": found @ 18802
      "sessionPanels.entries":[{"id":"sess_ce458de1-5e10-431c-a33c-896529e57842",
                                "title":"Building /goal mode for Kiro","location":"sidebar"}],
      "sessionPanels.focused":"sess_ce458de1-5e10-431c-a33c-896529e57842"
```

条目结构：`{ id, title, location: 'sidebar' | 'editor', viewColumn? }`。

于是两件事都成立：

1. **认出主会话** —— `kiro.config.getWorkspaceState('sessionPanels.focused')` 就是当前聚焦的会话 id，比「按 mtime 猜最近的目录」精确。磁盘扫描作为兜底。
2. **感知 ×** —— 轮询 `sessionPanels.entries`，辅助会话 id 从数组里消失就是被关了，此时销毁它的会话目录与快照。

（注意：`state.vscdb` 是**周期性 flush** 的，直接读文件会读到旧值——上面那条就比当前会话旧。从扩展里走 `kiro.config.getWorkspaceState` 读的是内存里的活值，准确。文件只用于离线取证。）

### 3.3 启动入口

纯 VS Code 扩展能力，无需 Kiro 配合：命令面板命令 + 状态栏按钮 + 快捷键 + 活动栏视图的 title button。

---

## 4. 由此定下的架构

```
点击「辅助会话」
   │
   ├─1 认主会话  kiro.config.getWorkspaceState('sessionPanels.focused')
   │             兜底：扫 ~/.kiro/sessions/*/sess_*/session.json 匹配 workspacePaths
   │
   ├─2 拍快照    把 session.json + messages.jsonl 复制到
   │             ~/.kiro/side-sessions/<auxId>/snapshot/   ← 点时冻结，只读复制
   │
   ├─3 建会话    kiroAgent.sessions.create  →  { sessionId }
   │
   ├─4 灌上下文  kiroAgent.sessions.sendPrompt(auxId, 种子 prompt)
   │             种子 = 扁平化 transcript 摘要 + 快照文件路径
   │
   └─5 弹出      kiroAgent.viewSession(auxId, '↳ 辅助会话 · <主会话标题>')

点 ×
   └─ 轮询 sessionPanels.entries 发现 auxId 不见了
      → 删除辅助会话目录 + 快照目录（主会话数据一个字节都不动）
```

关键取舍：

- **不改 Kiro 一个字节**，只用它已经注册好的命令。Kiro 升级如果改了这些命令名，功能降级为报错提示，不会破坏主会话。
- **快照是点时冻结的复制**，不是引用。主会话之后继续跑，辅助会话看到的还是弹出那一刻的样子——这正是用户要的语义。
- **只读复制**：全流程对 `~/.kiro/sessions/` 只有 read，写和删只发生在 `~/.kiro/side-sessions/` 和新建的辅助会话目录上。
