---
name: queue
description: Manage the Kiro task queue — queue up prompts to run one after another instead of interrupting the running task. Use when the user runs /queue, or says things like 排队/加到队列/queue this up/做完这个再做/依次执行 followed by one or more pieces of work. Also use to list, reorder, pause or clear the queue.
---

# Task queue

Kiro runs one turn at a time. Submitting a prompt while a turn is in flight
fires the composer's `interrupt` intent, which cancels the running turn. The task
queue exists so work can be lined up instead of colliding.

This skill is the chat-side door. The queue itself is a JSON file managed by a
CLI, and a VS Code extension submits each task when the previous one ends.

## The important caveat

**Talking to me is itself a turn.** If a task is already running, typing
`/queue ...` interrupts it — the exact thing the queue is meant to avoid. So:

- Agent **idle** → `/queue ...` is fine, and is the nicest way to line up several
  pieces of work at once.
- Agent **busy** → do not use chat. Use `Ctrl+Alt+Q` (add a task), or the Task
  Queue view in the Kiro panel, or the status bar item. None of those touch the
  running turn.

Say this plainly if the user tries to queue something mid-task.

## The CLI

Resolve it once per session; it is installed next to Kiro's own config:

```
~/.kiro/task-queue/cli/queue-cli.mjs
```

Always run it from the workspace root so it resolves the right queue. Check with
`node <cli> where` if anything looks off.

| Intent | Command |
| --- | --- |
| Add one task | `node <cli> add "the prompt text"` |
| Add to the front | `node <cli> add --front "urgent thing"` |
| Show the queue | `node <cli> list` |
| Machine-readable | `node <cli> status --json` |
| Remove one | `node <cli> remove <id>` |
| Cancel all pending | `node <cli> clear` |
| Stop auto-advancing | `node <cli> pause` |
| Start again | `node <cli> resume` |
| Where does state live | `node <cli> where` |

`add` prints a short id; `list` shows the last six characters, which is what
`remove` accepts.

## Splitting a request

When the user gives several pieces of work in one message, make each one a
separate task. One task per `add` call.

> /queue 先把 parser 的重构做完，然后补上单测，最后更新 changelog

becomes three calls:

```
node <cli> add "把 parser 的重构做完"
node <cli> add "为 parser 重构补上单测"
node <cli> add "更新 changelog"
```

Write each task as a **standalone instruction**. Each one starts a fresh turn
with no memory of this conversation, so "然后补上单测" alone is useless — say
what it applies to. Expand pronouns and references into the text.

Keep the user's original wording and language; do not translate or "improve"
their intent. Add only the context a fresh turn needs.

## Reporting back

After queueing, say what was queued in order and what happens next. Short:

> 排了 3 条，当前任务跑完会依次自动执行：
> 1. 把 parser 的重构做完
> 2. 为 parser 重构补上单测
> 3. 更新 changelog

Do not start doing the work yourself unless the user asked for that too. Queueing
and executing are different requests.

## When the queue looks stuck

Nothing is being dispatched. Check in this order:

1. `node <cli> status --json` — is `paused` true? Is `busy` stuck at true?
2. `busy` stuck true means a Stop hook did not fire (Kiro was killed mid-turn).
   Fix with the **Kiro Queue: Force Agent State to Idle** command, or
   `node <cli> next --force`.
3. No hooks installed → the queue can never learn a turn ended. Confirm
   `.kiro/hooks/task-queue.json` exists in the workspace and is enabled in the
   Agent Hooks view.
4. The extension is not loaded → nothing can submit. Check for the Task Queue
   view in the Kiro panel.

Report which of these it was rather than guessing.
