# Turning a request into a contract

Read this when the objective is vague, research-shaped, or has no obvious verification surface.

## The pattern

> `<desired end state>` verified by `<specific evidence>` while preserving `<constraints>`. Use `<allowed inputs, tools, boundaries>`. Between iterations, `<how to choose the next action>`. If blocked, `<what to report and what would unlock progress>`.

## Weak vs workable

| Weak | Why it fails | Workable |
|---|---|---|
| Improve performance | No number, no surface, never done | Reduce p95 checkout latency below 120 ms on the checkout benchmark while the correctness suite stays green |
| Fix the flaky test | Too narrow if the cause is upstream; no definition of "fixed" | Make `checkout.spec.ts` pass 20 consecutive runs on this branch without changing public API behaviour |
| Refactor this code | No end state, no constraint | Extract the pricing rules into one module, with the existing test suite green and no change to the HTTP contract |
| Write docs for this feature | Nothing to inspect | Produce a docs page covering lifecycle, commands and two examples; the site builds locally and every command shown matches actual CLI behaviour |

Narrow enough to audit, broad enough to let you choose the next action. "Fix the failing checkout test" is too narrow when the real fault is a dependency. "Improve the system" has no audit surface at all.

## Picking the verification surface

In descending order of usefulness:

1. A command with a pass/fail exit code — a test, a lint, a type check, a build.
2. A command with a number you compare to a threshold — a benchmark, a bundle size, a query plan cost.
3. An artifact that must exist and be well-formed — a generated page that builds, a report with required sections.
4. A repeated observation — N consecutive passes, for flakiness.
5. A reading of the source material — for research goals, a claim mapped to the specific paragraph, table or figure that supports it.

If a criterion can only be checked by your own judgement, say so out loud when you echo the contract. Judgement is not evidence, and the criterion will not retire on its own.

## Research and investigation goals

Define the evidence standard **before** the work starts, because exact proof often will not be available. Ask for a claim inventory rather than a conclusion:

> Produce the strongest evidence-backed reproduction of `<paper>` from the available materials. Attempt the headline results, verify outputs where possible, and end with a report separating confirmed findings, approximate reconstructions, blocked claims, and remaining uncertainty.

Each ledger entry then looks like:

```
Claim:                what the source asserts
Route:                what you did to test it
Evidence surface:     the concrete output you inspected
Status:               confirmed | approximate | support_only | failed | blocked
Remaining uncertainty: what is still unproven
```

That structure is what keeps a plausible artifact from becoming an overclaimed conclusion.

## Budgets

- `--max N` sets the iteration cap. Default is 5, matching Kiro CLI's `/goal`.
- `--minutes N` adds a wall-clock budget, charged only while the goal is active.
- Pick a cap the user can afford to be wrong about. A budget limit is a checkpoint where they decide whether to extend, not a failure.

## Helping the user write one

If they describe the work in plain language, offer a draft contract and let them tighten it. Two rounds at most — draft, correct, go. Do not interrogate them for detail you could get by reading the repo.
