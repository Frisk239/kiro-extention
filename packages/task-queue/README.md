# Kiro Task Queue

Line up prompts for Kiro instead of interrupting the task that is running. Each
queued task is submitted automatically when the previous turn ends.

## The problem

Kiro runs one turn at a time. Submit a prompt while a turn is in flight and the
chat composer dispatches its `interrupt` intent, which cancels the live turn and
re-prompts with your new text. You lose the work in progress.

That behaviour lives inside Kiro's chat webview bundle. This pack does not patch
it. Instead it gives queueing its own front door, and none of those paths touch
the running turn.

## How it works

Three moving parts, because no single one of them can do the whole job:

| Part | Job | Why it has to be separate |
| --- | --- | --- |
| `core/` | the queue itself: a JSON file plus the state transitions | shared by the other two so they can never disagree about what is queued |
| `cli/queue-cli.mjs` | run by Kiro's hooks on every turn boundary | hooks are child processes, so they see turn ends with perfect timing but cannot submit anything |
| `vscode-extension/` | the UI, and the actual submit | only an extension can call `kiroAgent.focusChatInput`, but nothing tells an extension when a turn ends |

So the CLI decides *what* runs next and parks it in a hand-off slot; the
extension notices and performs the submit through Kiro's own composer, exactly as
if you had typed it.

```
you add a task          ->  written to the queue file. Nothing else happens.
Kiro finishes its turn  ->  Stop hook: complete the finished task, promote the next
extension sees it       ->  kiroAgent.focusChatInput({ prompt, submit: true })
```

## Install

```
node install.mjs --hook "D:\path\to\your\project"
```

That copies the CLI to `~/.kiro/task-queue/`, installs the `/queue` skill, builds
a `.vsix` and hands it to `kiro --install-extension`, and writes the hooks into
that project.

Then reload the window. You should see a **Task Queue** view in the Kiro panel.

Useful flags:

```
node install.mjs --dry-run              print every change, write nothing
node install.mjs --no-extension         build the .vsix but do not install it
node install.mjs --home <dir>           install into a sandbox
node install.mjs --extensions-dir <dir> put the extension somewhere else
```

Run `node install.mjs --hook <project>` once per project you want the queue in.
The hooks are per workspace; the CLI, skill and extension are installed once.

## Using it

| | |
| --- | --- |
| `Ctrl+Alt+Q` | queue a task — it runs after the current turn ends |
| `Ctrl+Alt+Enter` | send a prompt to Kiro **now**; if a turn is running it is interrupted (you are warned first) |
| `Ctrl+Alt+Shift+Q` | open the queue manager |
| status bar | pending count, hover for the list, click to manage |
| Task Queue view | sections for waiting / waiting to start / running / needs attention / recent |
| right-click in an editor | queue the current selection |
| `/queue …` in chat | split one request into several tasks (see the caveat) |

Adding a task while Kiro is busy is safe: it takes a file lock, writes JSON, and
repaints the status bar. It issues no Kiro command at all — there is a test that
asserts exactly that.

### Two ways to send

- **Queue for After Current Turn** (default): persisted immediately, submitted
  only when the current turn ends. Never touches a running turn.
- **Send to Kiro Now**: explicit and risky. Creates the same kind of persisted
  task, then dispatches it at once. If Kiro is mid-turn you get a modal warning
  that the running task will be interrupted, and must confirm. If the send
  fails or its outcome is unknowable, the task is **never lost and never
  silently resent** — it lands in "needs attention" where you can retry or
  dismiss it.

A task whose delivery outcome cannot be known (extension died mid-send, the
prompt's start was never observed, a Stop arrived before the start) becomes
`delivery_unknown` and shows under **Needs attention** with the reason. It is
never sent again automatically; retry it explicitly from the view, or with
`queue-cli retry <id>` / `dismiss <id>`.

### The chat caveat

`/queue …` is itself a prompt, so using it mid-task interrupts that task — the
thing the queue exists to prevent. Use it when Kiro is **idle** (it is the nicest
way to line up several pieces of work at once), and use the keybinding or the
view when Kiro is **busy**.

### Write each task to stand alone

Every queued task starts a fresh turn with no memory of the conversation you were
having. "then add tests for it" will not know what *it* is. Spell it out.

## Settings

All under `kiroTaskQueue.*`:

| Setting | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | off means tasks still queue, but nothing is ever submitted |
| `autoStart` | `true` | submit the next task as soon as Kiro is idle |
| `settleMs` | `1200` | pause after a turn ends before submitting, to let the UI settle |
| `dispatchMode` | `chatInput` | `chatInput` drives the composer; `acp` sends straight to the agent |
| `multilineMode` | `nodes` | how multi-line prompts reach the composer |
| `dispatchOnStartup` | `false` | fire a leftover queue when Kiro starts |
| `staleDispatchSeconds` | `120` | recover a hand-off the extension never completed |
| `notifyOnStart` | `true` | flash a status bar message on submit |
| `statusBar.enabled` | `true` | |
| `statusBar.alwaysShow` | `false` | keep the item visible when the queue is empty |
| `stateFile` | `""` | override the state file path |

### `dispatchMode`, and the one real trade-off

`chatInput` (default) drives Kiro's own composer. Your prompt appears in the
transcript exactly as a typed one would, and everything downstream behaves
normally. The composer is a rich-text editor, though, so it round-trips the text
through markdown on submit. Plain instructions survive untouched; a prompt that
is mostly fenced code may come out reformatted.

`acp` calls `kiroAgent.sessions.sendPrompt` instead, which delivers byte-exact
text. The cost is that the prompt may not appear in the live transcript, because
the webview renders your message optimistically and never learns about this one.

Default to `chatInput`. Switch to `acp` if you queue prompts where exact
characters matter more than a tidy transcript.

## Where state lives

```
~/.kiro/queues/<project>-<hash>.json
```

Outside your repos, so a queue never shows up in `git status`. Create
`<workspace>/.kiro/queue/` if you would rather keep it in the project, or set
`KIRO_QUEUE_IN_REPO=1`.

The filename is derived from the lower-cased absolute path, so the extension
(which reads `workspaceFolders[0]`) and the hooks (which read the payload's
`cwd`) always resolve the same file even when Windows disagrees with itself about
drive-letter case.

Check what anything resolves to:

```
node ~/.kiro/task-queue/cli/queue-cli.mjs where
```

## The hooks

Three, all `command` type, so none of them can start an agent turn and none can
loop:

| Trigger | What it does |
| --- | --- |
| `UserPromptSubmit` | marks the agent busy. Without this the extension cannot tell a hand-typed turn is running, and auto-start would interrupt it. Prints nothing, because this hook's stdout is injected into the model's context. |
| `Stop` | the turn ended. Completes the task that was running, promotes the next one. |
| `SessionStart` | tells a fresh session that work is waiting. Only speaks up when the queue is non-empty. |

They appear in the Agent Hooks view. Disabling them there switches the queue off
without uninstalling anything.

## When nothing is being dispatched

Start with the doctor, which checks all of the below in one pass:

```
node ~/.kiro/task-queue/cli/queue-cli.mjs doctor
```

1. `node ~/.kiro/task-queue/cli/queue-cli.mjs status --json`
2. `paused: true` → resume from the view or `queue-cli resume`.
3. `busy: true` and stuck → a Stop hook never fired, usually because Kiro was
   killed mid-turn. Run **Kiro Queue: Force Agent State to Idle**.
4. No `.kiro/hooks/task-queue.json` in the project → the queue can never learn a
   turn ended. Run `node install.mjs --hook <project>`. The extension warns about
   this once per project on startup.
5. No Task Queue view → the extension is not loaded. Reload the window; check the
   Extensions view for `local.kiro-task-queue`.
6. A task sits under **Needs attention** → its delivery outcome is unknowable
   (see above). It never resends itself; retry or dismiss it.

The **Kiro Task Queue** output channel logs every promotion, claim, dispatch and
unknown outcome.

## Verifying

```
node test/check-syntax.mjs     # node --check every file
node test/run-tests.mjs        # 341 assertions, no Kiro required
```

The suite covers the queue engine and store, the CLI driven by the exact stdin
payloads Kiro sends for `UserPromptSubmit` and `Stop`, the extension activated
against a stub `vscode` (including that queueing issues zero `kiroAgent.*`
commands), and the `.vsix` writer.

What it cannot prove: that Kiro's commands behave as documented while the IDE is
actually running. It does check that `kiroAgent.focusChatInput` and
`kiroAgent.sessions.sendPrompt` exist in the installed Kiro bundle, and that the
chat webview listens for `onFocusChatInput`. The end-to-end behaviour needs one
manual run.

## Verified against

The hook payloads, exit-code semantics and event order this pack depends on are
recorded in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — verified against
**Kiro 1.0.242** (Windows, 2026-08-07). That document also lists what is still
unverified and must be re-checked after a Kiro upgrade.

### Manual smoke test

1. Ask Kiro for something slow — "read every file under `core/` and summarise".
2. While it works, press `Ctrl+Alt+Q` and queue `print the current date`.
3. The running task must keep going. The status bar shows `Queue 1`.
4. When the first task ends, the queued prompt appears in the composer and
   submits itself.

If step 3 fails — the first task gets cancelled — the `UserPromptSubmit` hook is
not firing. Check the Agent Hooks view.

## Uninstall

```
node uninstall.mjs --hook "D:\path\to\your\project"
```

Queued tasks are kept. Add `--state` to delete them too.

## Known limits

- **Per workspace, one queue.** Two Kiro windows on the same folder share it. A
  claim in the hand-off slot keeps them from both submitting the same task, but
  which window submits is whichever gets there first.
- **A "task" is one turn, not one goal.** A task is marked done when the turn
  carrying it ends, whether or not the agent finished the job. Same granularity
  as the underlying event. A task only becomes "running" after Kiro reports its
  own prompt starting (session + prompt fingerprint match), so a stale Stop from
  an interrupted turn cannot complete a freshly submitted task.
- **Delivery outcomes are conservative.** When the outcome of a send cannot be
  known, the task goes to `delivery_unknown` ("needs attention") and is never
  resent automatically — duplicate prompts are worse than a manual retry.
- **No dependencies between tasks.** Strictly FIFO. If task B needs task A to
  have succeeded, say so in B's text.
- **Chat `Enter` is unchanged.** Submitting mid-turn from the chat box still
  interrupts. Changing that would mean patching Kiro's webview bundle, which this
  pack does not do.
