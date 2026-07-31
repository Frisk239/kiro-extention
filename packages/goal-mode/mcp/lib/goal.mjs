/**
 * Goal lifecycle: the completion contract, budget accounting, stop conditions
 * and the continuation directives handed back to the model.
 *
 * This is the layer that decides "keep going" vs "stop". Nothing here trusts
 * the model's opinion about whether the work is done -- only recorded evidence
 * can satisfy an acceptance criterion.
 */

import crypto from 'node:crypto';
import { newGoalId } from './store.mjs';

/**
 * Content fingerprint of an acceptance criterion.
 *
 * Criterion ids are positional (`AC1`, `AC2`), which is friendly for the model
 * but useless as identity: replace the criteria and the new first one is also
 * `AC1`, so evidence proving the OLD statement would silently count towards the
 * NEW one. Stamping each evidence entry with the fingerprint of the text it was
 * recorded against closes that hole -- change the wording and the old evidence
 * stops counting.
 */
export function criterionFingerprint(text) {
  const normalised = String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return crypto.createHash('sha1').update(normalised).digest('hex').slice(0, 12);
}

export const STATUS = {
  ACTIVE: 'active',
  PAUSED: 'paused',
  BUDGET_LIMITED: 'budget_limited',
  BLOCKED: 'blocked',
  COMPLETE: 'complete',
};

export const TERMINAL_STATUSES = new Set([STATUS.BUDGET_LIMITED, STATUS.BLOCKED, STATUS.COMPLETE]);

/** Evidence strength, borrowed from the Codex cookbook's research ledger. */
export const EVIDENCE_STATUS = ['confirmed', 'approximate', 'support_only', 'failed', 'blocked'];

/** Evidence strong enough, on its own, to retire an acceptance criterion. */
const SATISFYING = new Set(['confirmed']);

/** Ranking used to report the strongest evidence seen for a criterion. */
const EVIDENCE_RANK = { blocked: 0, failed: 1, support_only: 2, approximate: 3, confirmed: 4 };

export const DEFAULT_MAX_ITERATIONS = 5; // matches Kiro CLI `/goal` default
const NO_PROGRESS_LIMIT = 2; // consecutive goal_next calls with no new evidence

/**
 * Most wall-clock seconds a single accounting tick may charge.
 *
 * There is no event telling the server that a turn was aborted, so a long gap
 * between goal_next calls is indistinguishable from a long-running iteration.
 * Capping the charge keeps an abandoned goal from burning its whole time budget
 * while idle. The Stop hook (see hooks/) removes the ambiguity when installed.
 */
const MAX_CHARGE_PER_TICK_SECONDS = 300;

// ---------------------------------------------------------------------------
// Contract construction
// ---------------------------------------------------------------------------

function asList(value) {
  if (value == null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr.map((v) => String(v).trim()).filter(Boolean);
}

/**
 * Normalise whatever the model passed into a completion contract.
 *
 * A goal with no acceptance criteria is not rejected -- it is downgraded to a
 * single criterion derived from the objective and flagged as `weak`, so the
 * skill can tell the user their goal has no verification surface.
 */
export function buildContract(input) {
  const rawCriteria = Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria : [];
  const acceptanceCriteria = rawCriteria
    .map((c, i) => {
      const text = typeof c === 'string' ? c : String(c?.text ?? '').trim();
      if (!text) return null;
      const verify = typeof c === 'string' ? '' : String(c?.verify ?? '').trim();
      return { id: `AC${i + 1}`, text, verify };
    })
    .filter(Boolean)
    // Re-index so ids stay contiguous after dropping blanks.
    .map((c, i) => ({ ...c, id: `AC${i + 1}` }));

  const weak = acceptanceCriteria.length === 0;
  if (weak) {
    acceptanceCriteria.push({
      id: 'AC1',
      text: `The stated objective is demonstrably true: ${String(input.objective).trim()}`,
      verify: '',
    });
  }

  return {
    acceptanceCriteria,
    constraints: asList(input.constraints),
    boundaries: asList(input.boundaries),
    iterationPolicy:
      String(input.iterationPolicy ?? '').trim() ||
      'After each attempt, record what changed, what the verification showed, and pick the single next action with the highest information gain.',
    blockedStopCondition:
      String(input.blockedStopCondition ?? '').trim() ||
      'If no defensible path remains, stop and report the attempted paths, the evidence gathered, the blocker, and the input needed to unblock.',
    weak,
  };
}

// ---------------------------------------------------------------------------
// Goal creation / replacement
// ---------------------------------------------------------------------------

/** Clamp the user-supplied budgets into sane ranges. */
export function normaliseBudgets(input) {
  return {
    maxIterations: clampInt(input.maxIterations, 1, 100, DEFAULT_MAX_ITERATIONS),
    timeBudgetSeconds:
      input.timeBudgetMinutes == null ? null : clampInt(input.timeBudgetMinutes, 1, 24 * 60, 60) * 60,
  };
}

/**
 * Codex replacement semantics live in tools.mjs: a *new* objective replaces the
 * goal and resets usage, while the *same* objective on a non-terminal goal is an
 * update that preserves usage. This function only builds the fresh record.
 */
export function createGoal(input, now = Date.now()) {
  const contract = buildContract(input);
  const { maxIterations, timeBudgetSeconds } = normaliseBudgets(input);

  return {
    goalId: newGoalId(),
    objective: String(input.objective).trim(),
    // Recorded so a goal can be attributed to a project even if the store file
    // is shared. See resolveWorkspace() in store.mjs.
    workspaceRoot: input.workspaceRoot ? String(input.workspaceRoot) : null,
    contract,
    status: STATUS.ACTIVE,
    maxIterations,
    timeBudgetSeconds,
    iterations: 0,
    timeUsedSeconds: 0,
    createdAtMs: now,
    updatedAtMs: now,
    lastTickMs: now,
    evidence: [],
    iterationLog: [],
    consecutiveNoProgress: 0,
    evidenceCountAtLastNext: 0,
    // Set by advance(). The Stop hook uses it to tell "the agent was mid-loop
    // when the turn ended" from "the agent finished properly".
    lastVerdict: null,
    // How many times the Stop hook has auto-resumed this goal without the user
    // saying anything. Bounds a mechanism Kiro itself does not bound.
    autoContinuations: 0,
    terminal: null,
  };
}

/** Hard ceiling on Stop-hook auto-resumes between user messages. */
export const MAX_AUTO_CONTINUATIONS = 3;

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// ---------------------------------------------------------------------------
// Accounting
// ---------------------------------------------------------------------------

/**
 * Fold elapsed wall-clock time into the goal. Time is only charged while the
 * goal is active, so a paused goal does not burn its budget.
 */
export function accountTime(goal, now = Date.now()) {
  if (goal.status !== STATUS.ACTIVE) {
    goal.lastTickMs = now;
    return goal;
  }
  const deltaSeconds = Math.max(0, Math.round((now - (goal.lastTickMs ?? now)) / 1000));

  // A gap this large means nobody was working: the turn was aborted, the window
  // was closed, or the user walked away. Charging it would let a goal blow its
  // time budget while sitting idle, so only the capped portion is charged and
  // the rest is recorded as idle for transparency.
  if (deltaSeconds > MAX_CHARGE_PER_TICK_SECONDS) {
    goal.timeUsedSeconds += MAX_CHARGE_PER_TICK_SECONDS;
    goal.idleSecondsNotCharged = (goal.idleSecondsNotCharged ?? 0) + (deltaSeconds - MAX_CHARGE_PER_TICK_SECONDS);
  } else {
    goal.timeUsedSeconds += deltaSeconds;
  }
  goal.lastTickMs = now;
  return goal;
}

/**
 * Freeze the clock without charging the gap that follows.
 *
 * Called at turn end by the Stop hook. Between turns no work happens, so time
 * should not accrue -- this is what makes the wall-clock budget mean "time the
 * agent actually spent" rather than "time since you started".
 */
export function markTurnEnd(goal, now = Date.now()) {
  if (!goal) return null;
  accountTime(goal, now);
  goal.lastTurnEndedAtMs = now;
  goal.updatedAtMs = now;
  return goal;
}

export function budgetReport(goal) {
  const parts = [`iterations used: ${goal.iterations} of ${goal.maxIterations}`];
  if (goal.timeBudgetSeconds) {
    parts.push(`time used: ${goal.timeUsedSeconds}s of ${goal.timeBudgetSeconds}s`);
  } else {
    parts.push(`time used: ${goal.timeUsedSeconds}s (no time budget)`);
  }
  parts.push(`evidence entries: ${goal.evidence.length}`);
  return parts.join('; ');
}

// ---------------------------------------------------------------------------
// Criterion coverage
// ---------------------------------------------------------------------------

export function coverage(goal) {
  return goal.contract.acceptanceCriteria.map((criterion) => {
    const fingerprint = criterionFingerprint(criterion.text);
    const entries = goal.evidence.filter(
      (e) =>
        e.criterionId === criterion.id &&
        // Entries written before fingerprinting existed have none; trust them by
        // id so upgrading an in-flight goal does not wipe its coverage.
        (e.criterionFingerprint == null || e.criterionFingerprint === fingerprint),
    );
    // Report the strongest evidence seen, not the most recent one.
    const best = entries.reduce((acc, e) => {
      if (acc == null) return e.status ?? null;
      return (EVIDENCE_RANK[e.status] ?? -1) > (EVIDENCE_RANK[acc] ?? -1) ? e.status : acc;
    }, null);
    return {
      id: criterion.id,
      text: criterion.text,
      verify: criterion.verify,
      satisfied: entries.some((e) => SATISFYING.has(e.status)),
      strongestEvidence: best,
      evidenceCount: entries.length,
    };
  });
}

export function unmetCriteria(goal) {
  return coverage(goal).filter((c) => !c.satisfied);
}

// ---------------------------------------------------------------------------
// The loop primitive: what should happen next?
// ---------------------------------------------------------------------------

export const VERDICT = {
  NO_GOAL: 'no_goal',
  CONTINUE: 'continue',
  READY_TO_COMPLETE: 'ready_to_complete',
  STOP_PAUSED: 'stop_paused',
  STOP_TERMINAL: 'stop_terminal',
  STOP_BUDGET: 'stop_budget',
  STOP_NO_PROGRESS: 'stop_no_progress',
};

/**
 * Advance the goal by one iteration and return the verdict plus the directive
 * text the model should act on.
 *
 * Every stop condition lives here, which is what keeps the loop bounded:
 *   - terminal status (complete / blocked / budget_limited)
 *   - paused by the user
 *   - iteration cap
 *   - wall-clock cap
 *   - no-progress guard (two consecutive iterations that recorded no evidence)
 */
export function advance(goal, now = Date.now()) {
  const result = advanceInner(goal, now);
  if (goal) goal.lastVerdict = result.verdict;
  return result;
}

function advanceInner(goal, now) {
  if (!goal) {
    return {
      verdict: VERDICT.NO_GOAL,
      directive:
        'No goal is active in this workspace. Do not start one on your own: only `goal_set` when the user explicitly asks (for example via `/goal <objective>`). End your turn.',
    };
  }

  if (goal.status === STATUS.PAUSED) {
    accountTime(goal, now);
    return {
      verdict: VERDICT.STOP_PAUSED,
      directive:
        'The goal is paused by the user. Do no further goal work. Summarise where things stand in one short paragraph and end your turn. The user resumes with `/goal resume`.',
      goal,
    };
  }

  if (TERMINAL_STATUSES.has(goal.status)) {
    return {
      verdict: goal.status === STATUS.BUDGET_LIMITED ? VERDICT.STOP_BUDGET : VERDICT.STOP_TERMINAL,
      directive: `The goal already reached the terminal status "${goal.status}". Do not restart it. Report the recorded outcome and end your turn. ${budgetReport(goal)}.`,
      goal,
    };
  }

  accountTime(goal, now);
  goal.iterations += 1;
  goal.updatedAtMs = now;

  // --- budget stop conditions -------------------------------------------------
  const overTime = goal.timeBudgetSeconds != null && goal.timeUsedSeconds >= goal.timeBudgetSeconds;
  const overIterations = goal.iterations > goal.maxIterations;
  if (overTime || overIterations) {
    goal.status = STATUS.BUDGET_LIMITED;
    goal.terminal = {
      kind: 'budget',
      reason: overIterations ? 'iteration cap reached' : 'time budget exhausted',
      atMs: now,
    };
    return {
      verdict: VERDICT.STOP_BUDGET,
      directive: renderBudgetDirective(goal),
      goal,
    };
  }

  // --- no-progress guard ------------------------------------------------------
  // Iteration 1 is the kickoff call, made before any work has happened, so it
  // is exempt. From iteration 2 on, an iteration that records no evidence is
  // counted as spinning.
  const newEvidence = goal.evidence.length - (goal.evidenceCountAtLastNext ?? 0);
  if (goal.iterations > 1) {
    goal.consecutiveNoProgress = newEvidence > 0 ? 0 : (goal.consecutiveNoProgress ?? 0) + 1;
  }
  goal.evidenceCountAtLastNext = goal.evidence.length;

  if (goal.consecutiveNoProgress >= NO_PROGRESS_LIMIT) {
    // Deliberately NOT terminal: the user can inspect and `/goal resume`.
    goal.consecutiveNoProgress = 0;
    return {
      verdict: VERDICT.STOP_NO_PROGRESS,
      directive:
        `Stopping: ${NO_PROGRESS_LIMIT} consecutive iterations recorded no new evidence, which means the loop is spinning rather than progressing. ` +
        'Do not call goal_next again in this turn. Tell the user what you tried, why no evidence could be produced, and what you need from them. They can resume with `/goal resume`.',
      goal,
    };
  }

  // --- ready to complete ------------------------------------------------------
  const unmet = unmetCriteria(goal);
  if (unmet.length === 0) {
    return {
      verdict: VERDICT.READY_TO_COMPLETE,
      directive:
        'Every acceptance criterion has confirmed evidence. Re-read the evidence ledger once to be sure each entry really proves its criterion, then call `goal_complete` with a short report. If any entry does not hold up, record corrected evidence and keep going instead.',
      goal,
      unmet,
    };
  }

  return {
    verdict: VERDICT.CONTINUE,
    directive: renderContinueDirective(goal, unmet),
    goal,
    unmet,
  };
}

// ---------------------------------------------------------------------------
// Directive templates (the analogue of Codex's continuation.md / budget_limit.md)
// ---------------------------------------------------------------------------

function bullet(items) {
  return items.length ? items.map((i) => `  - ${i}`).join('\n') : '  - (none stated)';
}

function renderContinueDirective(goal, unmet) {
  const lines = [];
  lines.push(`GOAL CONTINUATION -- iteration ${goal.iterations} of ${goal.maxIterations}`);
  lines.push('');
  lines.push(`Objective: ${goal.objective}`);
  lines.push('');
  lines.push('Acceptance criteria still unmet:');
  lines.push(
    unmet
      .map((c) => {
        const verify = c.verify ? ` [verify with: ${c.verify}]` : ' [no verification command declared]';
        const seen = c.strongestEvidence ? ` (strongest evidence so far: ${c.strongestEvidence})` : '';
        return `  - ${c.id}: ${c.text}${verify}${seen}`;
      })
      .join('\n'),
  );
  lines.push('');
  lines.push('Constraints that must keep holding:');
  lines.push(bullet(goal.contract.constraints));
  lines.push('Boundaries you may work within:');
  lines.push(bullet(goal.contract.boundaries));
  lines.push('');
  lines.push(`Iteration policy: ${goal.contract.iterationPolicy}`);
  lines.push(`Blocked stop condition: ${goal.contract.blockedStopCondition}`);
  lines.push('');
  lines.push('Do this now, in order:');
  lines.push('  1. Pick the single action with the highest information gain for the unmet criteria above.');
  lines.push('  2. Carry it out (read, edit, run commands) using your normal tools, so the user\'s permission rules still apply.');
  lines.push('  3. Run the declared verification for every criterion you believe you just satisfied.');
  lines.push('  4. Call `goal_record_evidence` once per criterion you checked -- including failures. An iteration that records no evidence counts as no progress.');
  lines.push('  5. Call `goal_next` again.');
  lines.push('');
  lines.push('Do not end your turn while the verdict is `continue`. Never mark the goal complete from belief -- evidence decides.');
  lines.push(`Budget so far: ${budgetReport(goal)}.`);
  return lines.join('\n');
}

function renderBudgetDirective(goal) {
  const unmet = unmetCriteria(goal);
  const lines = [];
  lines.push(`GOAL BUDGET LIMIT REACHED -- ${goal.terminal?.reason ?? 'budget exhausted'}.`);
  lines.push('');
  lines.push('This is NOT completion. Stop substantive work now. Do not call `goal_complete`.');
  lines.push('');
  lines.push('Report to the user, briefly:');
  lines.push('  - what you changed');
  lines.push('  - what the evidence actually showed');
  lines.push(
    `  - which criteria remain unmet: ${unmet.length ? unmet.map((c) => c.id).join(', ') : 'none (but completion was never recorded)'}`,
  );
  lines.push('  - the single next step you would take');
  lines.push('  - what would unlock progress (a bigger budget via `/goal --max N`, a decision from them, missing access)');
  lines.push('');
  lines.push(`Budget: ${budgetReport(goal)}.`);
  lines.push('Then end your turn.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Human-readable status card
// ---------------------------------------------------------------------------

export function statusCard(goal) {
  if (!goal) return 'No active goal in this workspace.';
  const cov = coverage(goal);
  const done = cov.filter((c) => c.satisfied).length;
  const lines = [];
  lines.push(`Goal (${goal.status}): ${goal.objective}`);
  lines.push(`Progress: ${done}/${cov.length} criteria confirmed | ${budgetReport(goal)}`);
  lines.push('Criteria:');
  for (const c of cov) {
    const mark = c.satisfied ? 'x' : ' ';
    const note = c.strongestEvidence && !c.satisfied ? ` -- strongest: ${c.strongestEvidence}` : '';
    lines.push(`  [${mark}] ${c.id} ${c.text}${note}`);
  }
  if (goal.contract.weak) {
    lines.push('');
    lines.push('WARNING: this goal has no explicit acceptance criteria, so completion cannot be audited well. Consider re-stating it with a verification surface.');
  }
  if (goal.terminal) {
    lines.push('');
    lines.push(`Terminal: ${goal.terminal.kind} -- ${goal.terminal.reason ?? ''}`);
    if (goal.terminal.report) lines.push(goal.terminal.report);
  }
  return lines.join('\n');
}
