# Lifecycle, budgets and stop conditions

## States

```
                 goal_set
                    │
                    ▼
   ┌───────────▶ active ──────── goal_complete (evidence-gated) ──▶ complete
   │              │  │
goal_resume       │  └────────── goal_block ──────────────────────▶ blocked
   │              │
   │       goal_pause                       iteration or time cap
   │              │                                  │
   └──────────── paused                              ▼
                                              budget_limited
                                                     │
                                        goal_resume(extraIterations)
                                                     │
                                                     ▼
                                                   active
```

`complete` and `blocked` are final — start a new goal instead of reviving them. `budget_limited` is recoverable only by explicitly granting more budget.

## What `goal_next` returns

| Verdict | Meaning | What you do |
|---|---|---|
| `continue` | Work remains and budget allows it | Follow the directive, stay in the turn |
| `ready_to_complete` | Every criterion has confirmed evidence | Re-check the ledger honestly, then `goal_complete` |
| `stop_budget` | Iteration or time cap hit | Report progress, unmet criteria, next step. Not success |
| `stop_no_progress` | Two consecutive iterations recorded no evidence | Stop, explain why nothing could be verified, hand back to the user |
| `stop_paused` | User paused it | Summarise, stop |
| `stop_terminal` | Already complete or blocked | Report the recorded outcome, stop |
| `no_goal` | Nothing is set | Stop. Do not invent a goal |

## Accounting

- **Iterations** are counted by `goal_next`. The first call is the kickoff, before any work — it does not count as no-progress.
- **Wall-clock time** accrues only while the status is `active`. Pausing stops the clock; resuming restarts it without charging the paused interval.
- **Tokens are not tracked.** An MCP server cannot see token usage, so goal mode budgets iterations and time instead. Kiro's own context limits still apply independently.

## Recovering from `stop_no_progress`

This fires when the loop is spinning: two iterations in a row that produced no evidence entry at all. It is not terminal and it does not consume the goal — the status stays `active`.

Usually it means one of:

- the verification command cannot run (missing fixture, missing credential, wrong directory) — record that as `blocked` evidence and say so
- the criterion is not actually checkable — the contract needs tightening
- you were reading and thinking rather than testing — record what you learned as `support_only` evidence so the next iteration counts

The user restarts it with `/goal resume`.

## What survives what

| Event | Goal survives? |
|---|---|
| New chat session | Yes — state is on disk, per workspace, and per chat session when hooks inject `GOAL_SLOT` |
| Kiro restart | Yes |
| Context compaction | Yes — the contract is re-read from `goal_get` / `goal_next`, not from your context |
| Switching workspace | No — each workspace has its own goal |
| Two chat tabs in one workspace | Isolated when `sessionId` is passed (hooks print `GOAL_SLOT`). Omitting it falls back to a shared workspace slot |
| `goal_clear` | No, but file changes stay on disk. Clearing is not a revert |

## Stale goals

Every `goal_set` that replaces an objective mints a new `goalId` and archives the old goal. Mutating tools accept an optional `goalId`; if it no longer matches, the call is refused with `stale_goal` instead of corrupting the current run. Pass the `goalId` you got from `goal_next` when you want that protection.
