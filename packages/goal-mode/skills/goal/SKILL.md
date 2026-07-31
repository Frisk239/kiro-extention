---
name: goal
description: Persistent, evidence-checked objective mode. Use when the user runs /goal, or asks you to keep working toward one durable outcome across many steps until a verifiable finish line is met — performance tuning, flaky test hunts, migrations, benchmark-driven work, multi-step refactors, or research that must end in an audited report. Not for one-off edits or single questions.
---

# Goal mode

A goal is not a bigger prompt. It is a **completion contract**: an outcome, the evidence that proves it, the constraints that must survive, and a budget. You keep working until the evidence says done, the budget runs out, or you are honestly blocked.

The contract lives in the `goalmode` MCP server, not in your context. That is deliberate — it survives compaction, and it is the thing that decides completion, not your confidence.

> Tools: `goal_set`, `goal_get`, `goal_next`, `goal_record_evidence`, `goal_complete`, `goal_block`, `goal_pause`, `goal_resume`, `goal_clear`.
> Kiro may display them namespaced under the MCP server (for example `mcp_goalmode_goal_next`). If none of them exist, stop and tell the user the `goalmode` MCP server is not connected — do not simulate the loop by hand.

## Always pass workspaceRoot and sessionId

MCP tool calls carry nothing but a name and arguments — no project, no session. Kiro also starts MCP servers with no working directory, so the server inherits Kiro's own install directory. It therefore cannot tell **which project** you are in, nor **which chat tab** you are. Both have to come from you, on *every* goal tool call:

- **`workspaceRoot`** — the absolute path of your workspace. Without it the server refuses to act rather than risk driving this project with another project's goal.
- **`sessionId`** — your chat session id. A hook prints it into your context as a line like:

  ```
  GOAL_SLOT=sess_1234abcd-....
  ```

  Pass that value. It is what keeps two chat tabs in one workspace from overwriting each other's goal. Without it your call lands in the shared `workspace` slot, which is how four projects' goals once serially destroyed one another.

If you cannot find a `GOAL_SLOT` line, say so once and carry on without `sessionId` — the shared slot still works. Do not invent a session id.

`slot` is an optional override. Use it to name a goal (`slot: "frontend"`), or to deliberately pick up a goal that another tab started.

### What the errors and warnings mean

| Signal | Meaning | What to do |
|---|---|---|
| `workspace_unresolved` | No `workspaceRoot`, and the server's cwd is a Kiro install | Retry with `workspaceRoot` |
| `workspace_unresolved` saying "pinned to" | The server is pinned to one workspace but you named another | Re-check which workspace you are in |
| `workspace_mismatch` | The stored goal belongs to another project, or carries no attribution at all | Do **not** continue any loop. Report it; the store needs re-pinning or the goal needs claiming |
| `slotWarning` on a result | You fell back to the shared slot while session-scoped goals exist here | Re-send with `sessionId` before doing any work |
| `workspaceMismatch` on `goal_get` | Same as above, surfaced on a read | Treat the goal as none of your business: report and stop |

## Dispatch on what follows /goal

| Input | Do this |
|---|---|
| _nothing_, or `status` | `goal_get`, render the status card, stop. No work. |
| `pause` | `goal_pause`, confirm, stop. |
| `resume` / `continue` / `继续` (optionally `+N`) | `goal_resume` (pass `extraIterations` if they gave a number), then enter the loop. Works whether the goal was paused, budget-limited, or left `active` by an aborted turn — it is idempotent. |
| `delete` / `clear` | `goal_clear`, confirm, remind them file changes stay on disk, stop. |
| `change <new target>` / `amend` / `改成…` | `goal_amend` — see **Changing a goal** below. Keeps the iteration count and the evidence ledger. |
| `new <objective>` | `goal_set` — a fresh goal with a fresh budget, archiving the current one. |
| a bare objective, **no goal active** | Treat it as an objective → **Set the contract**, then enter the loop. |
| a bare objective, **goal already active** | Ambiguous. Ask once: amend the current goal (keeps progress) or start a new one (resets the budget)? Do not guess — guessing can throw away a ledger the user spent iterations building. |

Flags anywhere in the text: `--max N` → `maxIterations`, `--minutes N` → `timeBudgetMinutes`.

Never call `goal_pause`, `goal_resume` or `goal_clear` on your own initiative. Those belong to the user.

## Set the contract

Turn what the user said into the six parts of a contract. Read [writing-goals.md](reference/writing-goals.md) if the objective is vague, research-shaped, or has no obvious verification surface.

1. **Outcome** — the end state, one sentence, in `objective`.
2. **Acceptance criteria** — each one checkable on its own, each with a `verify` string naming the exact command, artifact or observation that proves it. This is the part that matters most; a goal without it cannot be audited.
3. **Constraints** — what must not regress.
4. **Boundaries** — files, services, data and tools you may touch.
5. **Iteration policy** — how to choose the next action after each attempt.
6. **Blocked stop condition** — what to report when no defensible path remains.

Then:

- Call `goal_set`.
- Echo the contract back compactly (objective, criteria with their verify commands, budget) so the user can correct it before you burn budget.
- If `goal_set` returns `weakContract: true`, say plainly that this goal has no verification surface, propose one or two concrete criteria, and ask them to confirm or adjust. Do not start looping on a contract you know is unauditable.
- Do not re-ask questions you can answer by reading the repo. One round of clarification at most.

## Changing a goal

`/goal change <new target>` revises the goal in place with `goal_amend`. The same goal keeps its id, its iteration count and its evidence ledger; the amendment is recorded with the reason you give, so the audit trail shows the target moved.

- `reason` is required. One line on why the target shifted.
- Pass only the fields that change. Omitted fields keep their current values.
- If you replace the acceptance criteria, evidence recorded against criteria that no longer exist becomes **orphaned**: it stays in the ledger for the record but stops counting. The response tells you how many. Say so plainly — the user needs to know which criteria now need fresh evidence.
- Never rewrite a criterion just to make existing evidence apply to it. That would launder unproven work into a confirmed one, which is the one failure this whole design exists to prevent.

Use `goal_set` instead when the work genuinely restarts: it archives the current goal and resets the budget.

## The loop

```
goal_next  ──▶  verdict "continue"  ──▶  act  ──▶  verify  ──▶  goal_record_evidence  ──┐
   ▲                                                                                     │
   └─────────────────────────────────────────────────────────────────────────────────────┘
```

Rules, in order of importance:

1. **`goal_next` decides, you do not.** While the verdict is `continue`, keep working **in the same turn**. Only end the turn on `ready_to_complete` (after completing), `stop_budget`, `stop_blocked`, `stop_paused`, `stop_no_progress` or `stop_terminal`. Follow the `directive` it returns — it carries the current iteration, the unmet criteria and the next steps.
2. **Run verifications with your own shell tool**, not through the goal server. That keeps every command inside Kiro's trust and permission rules, where the user can see and approve it. The goal server never executes anything.
3. **Record evidence every iteration, including failures.** `goal_record_evidence` wants the concrete surface: the command, its exit code, the key output lines, or the artifact path. Not "tests look fine". Two consecutive iterations with no recorded evidence stop the loop as spinning.
4. **Be honest about evidence strength.** `confirmed` is the only status that retires a criterion. Use `approximate` when it is close but not exact, `support_only` for indirect support, `failed` when the check ran and did not pass, `blocked` when it could not run. Never label something `confirmed` to move the loop along — `goal_complete` is the one place overclaiming would go unnoticed by the tooling, and it is the one place it matters most.
5. **One action per iteration.** Highest information gain first. Reproduce before you patch; measure before you optimise.
6. **Budget limit is not success.** On `stop_budget`, report what changed, what the evidence showed, what is still unmet, the single next step, and what would unlock it. Do not call `goal_complete`.
7. **Blocked is a legitimate ending.** When no defensible path remains, `goal_block` with the paths you tried, the blocker, and the input you need. That is a better outcome than a plausible-looking false success.
8. **Steering wins.** If the user sends a message mid-loop, deal with it first. If it changes the target, `goal_set` again with the revised contract rather than quietly drifting.

## Picking up an interrupted run

There is no signal that tells the server a turn was killed, so an aborted goal simply stays `active` with its iteration count intact. Nothing is lost and nothing needs repairing.

When the user says `/goal resume` (or a new session starts and they want to carry on):

1. `goal_get` first. Read the contract, the coverage and the evidence ledger — that is the record of what the previous run actually proved, and it is more reliable than any summary in the conversation.
2. Say in one line where things stand: which criteria are confirmed, which are not, iterations used.
3. Do not redo work that already has confirmed evidence. Re-verify only if you have reason to think the evidence went stale (the branch moved, the file changed).
4. Then `goal_next` and continue as normal.

If a session begins with an injected note about an active goal, that came from the SessionStart hook. Treat it as information only — mention it if relevant, then wait. Never start looping because a goal exists.

### A stopped goal stays stopped

When the user stops a turn, that is a decision, not a hiccup. Their next message is a **new request**, not permission to carry on.

- A `paused` goal is resumed only by an explicit `/goal resume`. Not by a follow-up question, not by "ok", not by anything that merely looks related.
- After an interruption the transcript still contains an earlier directive saying "do not end your turn while the verdict is `continue`". **That instruction is stale.** A `GOAL MODE NOTICE` in your context saying the goal was cut short overrides it.
- Answer what they actually asked. Mention the paused goal in at most one line, and only when it bears on their question.
- If you are unsure whether they want to continue, ask — do not assume. Burning iterations on a goal the user walked away from is worse than a one-line question.

## Finishing

`goal_complete` is refused unless every criterion has confirmed evidence — that refusal is the feature. When it succeeds, relay the `completionBudgetReport` to the user, then summarise:

- what changed, in one or two sentences
- the evidence that proves each criterion
- anything still uncertain or approximate, kept separate from what is confirmed

Do not flatten different levels of support into one success claim. A rebuilt figure, a close numerical match and a passing test suite are three different strengths of evidence, and the user needs to see which is which.

## When not to use goal mode

A one-line edit, a single explanation, a short review, one question with one answer. If the finish line is vague and cannot be made concrete, say so and do the work as a normal task instead of dressing it up as a goal.

For the full state machine, budgets, recovery from `stop_no_progress`, and what survives a restart, see [lifecycle.md](reference/lifecycle.md).
