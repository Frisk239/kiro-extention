/**
 * The tool surface exposed to the model.
 *
 * Design note (copied deliberately from Codex): the split between what the
 * model may do and what the *user* may do is intentional. The model can start a
 * goal, record evidence, ask what to do next, declare completion (only with
 * evidence) and declare itself blocked. Pausing, resuming and clearing are
 * user-controlled -- they exist as tools only because an MCP server has no
 * other channel into the IDE, and SKILL.md forbids the model from calling them
 * unless the user asked.
 */

import {
  STATUS,
  TERMINAL_STATUSES,
  EVIDENCE_STATUS,
  DEFAULT_MAX_ITERATIONS,
  createGoal,
  buildContract,
  criterionFingerprint,
  normaliseBudgets,

  accountTime,
  advance,
  coverage,
  unmetCriteria,
  budgetReport,
  statusCard,
  VERDICT,
} from './goal.mjs';
import { resolveSlot, sanitiseSlot, WORKSPACE_SLOT } from './store.mjs';

const CRITERION_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'What must be true. One checkable statement.' },
    verify: {
      type: 'string',
      description:
        'The exact command, artifact path or observation that proves it, e.g. "npm test -- checkout" or "docs/goals.html builds". Leave empty only if genuinely unverifiable.',
    },
  },
  required: ['text'],
  additionalProperties: false,
};

function publicGoal(goal) {
  if (!goal) return null;
  return {
    goalId: goal.goalId,
    objective: goal.objective,
    workspaceRoot: goal.workspaceRoot ?? null,
    status: goal.status,
    iterations: goal.iterations,
    maxIterations: goal.maxIterations,
    timeUsedSeconds: goal.timeUsedSeconds,
    timeBudgetSeconds: goal.timeBudgetSeconds,
    contract: goal.contract,
    coverage: coverage(goal),
    evidence: goal.evidence,
    amendments: goal.amendments ?? [],
    orphanedEvidence: (goal.evidence ?? []).filter((e) => e.orphanedByAmendment).length,
    terminal: goal.terminal,
    createdAtMs: goal.createdAtMs,
    updatedAtMs: goal.updatedAtMs,
  };
}

function fail(code, message, extra = {}) {
  return { ok: false, error: code, message, ...extra };
}

const WORKSPACE_ARG = {
  type: 'string',
  description:
    'Absolute path of the workspace this goal belongs to. Always pass it: Kiro starts MCP servers without a working directory, so the server cannot infer which project you are in.',
};

const SESSION_ARG = {
  type: 'string',
  description:
    'Your chat session id, e.g. sess_1234abcd-.... A SessionStart/UserPromptSubmit hook prints it into your context as GOAL_SLOT. Always pass it: it is what keeps two chat tabs in one workspace from fighting over a single goal. MCP tool calls carry no session identity, so the server cannot work it out alone.',
};

const SLOT_ARG = {
  type: 'string',
  description:
    'Optional named compartment, e.g. "frontend". Overrides sessionId. Use it for a goal you want to name, or to deliberately pick up a goal started in another tab.',
};

/**
 * Bind this call to a workspace, or refuse.
 *
 * Refusing is the point. Guessing would let a goal set in one project drive the
 * agent in another, which is worse than an error the model can recover from by
 * passing workspaceRoot.
 */
function bind(ctx, args) {
  const resolved = ctx.resolveWorkspace(args?.workspaceRoot);
  if (!resolved.root) {
    return {
      error: fail('workspace_unresolved', resolved.reason, {
        retryWith: 'workspaceRoot',
        source: resolved.source,
      }),
    };
  }
  const slot = resolveSlot({ slot: args?.slot, sessionId: args?.sessionId });
  return { store: ctx.storeFor(resolved.root, slot.slot), workspace: resolved, slot };
}

/**
 * Warn when a call lands in the shared slot while this workspace clearly runs
 * per-session goals. Silence here is how two tabs end up overwriting each other.
 */
function slotWarning(ctx, workspace, slot) {
  if (slot.source !== 'fallback') return null;
  const siblings = ctx.listSlots?.(workspace.root) ?? [];
  const sessionSlots = siblings.filter((s) => s !== WORKSPACE_SLOT);
  if (sessionSlots.length === 0) return null;
  return (
    `You did not pass sessionId, so this call used the shared "${WORKSPACE_SLOT}" slot -- but this workspace already has ` +
    `${sessionSlots.length} session-scoped goal(s). Two chat tabs sharing one slot overwrite each other. ` +
    'Re-send with sessionId (the GOAL_SLOT value from your context), or pass an explicit slot.'
  );
}

function withSlotWarning(result, ctx, workspace, slot) {
  const warning = slotWarning(ctx, workspace, slot);
  return warning
    ? { ...result, slot: { name: slot.slot, resolvedFrom: slot.source }, slotWarning: warning }
    : { ...result, slot: { name: slot.slot, resolvedFrom: slot.source } };
}

/**
 * Warn when the stored goal was created for a different workspace. With the
 * legacy install-dir-keyed state file this is how cross-project bleed surfaces
 * instead of staying silent.
 */
function mismatchWarning(goal, workspace) {
  if (!goal || !workspace?.root) return null;

  // An unstamped goal cannot be attributed to any project. In practice it was
  // written by a pre-fix server -- one that used Kiro's install directory as the
  // workspace for every window -- so it is exactly as likely to belong to some
  // other project as to this one. Trusting it is how another project's goal ends
  // up driving this session, so it has to be claimed explicitly.
  if (!goal.workspaceRoot) {
    return (
      'This goal carries no workspace attribution, so it cannot be proven to belong to this project. ' +
      'That happens when a goal-mode server from before the workspace fix wrote it (those treated Kiro\'s install directory as the workspace for every window). ' +
      'Do not act on it. Tell the user to run `goal-cli.mjs doctor`, then either claim it with `goal-server.mjs --adopt <workspace>` or delete it.'
    );
  }

  const a = goal.workspaceRoot.split(/[\\/]/).join('/').toLowerCase();
  const b = workspace.root.split(/[\\/]/).join('/').toLowerCase();
  if (a === b) return null;
  return (
    `This goal was created for ${goal.workspaceRoot} but you are working in ${workspace.root}. ` +
    'Do not act on it. Tell the user the goal store is shared across workspaces and needs re-pinning.'
  );
}

function withWarning(result, goal, workspace) {
  const warning = mismatchWarning(goal, workspace);
  return warning ? { ...result, workspaceMismatch: warning } : result;
}

function requireActive(state, args, workspace) {
  const goal = state.active;
  if (!goal) return { error: fail('no_goal', 'No goal is active in this workspace. Use goal_set first (only when the user asked for it).') };
  const mismatch = mismatchWarning(goal, workspace);
  if (mismatch) {
    // Never mutate another project's goal, whatever the tool.
    return {
      error: fail('workspace_mismatch', mismatch, {
        goalWorkspace: goal.workspaceRoot,
        yourWorkspace: workspace?.root ?? null,
      }),
    };
  }
  if (args?.goalId && args.goalId !== goal.goalId) {
    // Codex's stale-update protection: an in-flight call from a replaced goal
    // must never mutate the current one.
    return {
      error: fail('stale_goal', 'The goalId you passed is not the active goal. It was replaced or cleared. Call goal_get and re-read the current contract.', {
        activeGoalId: goal.goalId,
      }),
    };
  }
  return { goal };
}

export const TOOLS = [
  // -------------------------------------------------------------------------
  {
    name: 'goal_set',
    description:
      'Create or replace the persistent goal for this workspace. Only call this when the user explicitly asks for a goal (for example via /goal). Never infer a goal from an ordinary task. A new objective resets usage; re-sending the same objective updates budgets while preserving usage.',
    inputSchema: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: 'The end state in one sentence. What should be TRUE when this is done.' },
        acceptanceCriteria: {
          type: 'array',
          items: CRITERION_SCHEMA,
          description:
            'The completion contract. Each criterion needs its own verification surface. Without these the goal cannot be audited and completion is meaningless.',
        },
        constraints: { type: 'array', items: { type: 'string' }, description: 'What must not regress while you work.' },
        boundaries: { type: 'array', items: { type: 'string' }, description: 'Files, services, tools or data you may touch.' },
        iterationPolicy: { type: 'string', description: 'How to choose the next action after each attempt.' },
        blockedStopCondition: { type: 'string', description: 'What to report when no defensible path remains.' },
        maxIterations: { type: 'integer', description: `Iteration cap. Default ${DEFAULT_MAX_ITERATIONS}.`, minimum: 1, maximum: 100 },
        timeBudgetMinutes: { type: 'integer', description: 'Optional wall-clock budget in minutes, counted only while active.', minimum: 1 },
        workspaceRoot: WORKSPACE_ARG,
        sessionId: SESSION_ARG,
        slot: SLOT_ARG,
      },
      required: ['objective'],
      additionalProperties: false,
    },
    handler(args, ctx) {
      const objective = String(args.objective ?? '').trim();
      if (!objective) return fail('bad_request', 'objective must be a non-empty string.');
      const { store, workspace, error } = bind(ctx, args);
      if (error) return error;

      return store.update((state) => {
        const existing = state.active;
        const now = Date.now();

        // Same objective on a live goal => update, preserve usage.
        if (existing && !TERMINAL_STATUSES.has(existing.status) && existing.objective === objective) {
          const touchesContract =
            args.acceptanceCriteria || args.constraints || args.boundaries || args.iterationPolicy || args.blockedStopCondition;
          if (touchesContract) {
            // Merge, never replace wholesale: a call that only tightens the
            // constraints must not silently drop the acceptance criteria (and
            // with them the ids the evidence ledger points at).
            const prev = existing.contract;
            existing.contract = buildContract({
              objective,
              acceptanceCriteria: args.acceptanceCriteria ?? prev.acceptanceCriteria,
              constraints: args.constraints ?? prev.constraints,
              boundaries: args.boundaries ?? prev.boundaries,
              iterationPolicy: args.iterationPolicy ?? prev.iterationPolicy,
              blockedStopCondition: args.blockedStopCondition ?? prev.blockedStopCondition,
            });
          }
          const budgets = normaliseBudgets(args);
          if (args.maxIterations != null) existing.maxIterations = budgets.maxIterations;
          if (args.timeBudgetMinutes != null) existing.timeBudgetSeconds = budgets.timeBudgetSeconds;
          existing.status = STATUS.ACTIVE;
          existing.updatedAtMs = now;
          existing.lastTickMs = now;
          return {
            ok: true,
            action: 'updated',
            goal: publicGoal(existing),
            note: 'Same objective, so usage was preserved.',
            statusCard: statusCard(existing),
          };
        }

        if (existing) store.archiveActive(state, 'replaced');
        const goal = createGoal({ ...args, objective, workspaceRoot: workspace.root }, now);
        state.active = goal;
        return {
          ok: true,
          action: existing ? 'replaced' : 'created',
          goal: publicGoal(goal),
          weakContract: goal.contract.weak,
          note: goal.contract.weak
            ? 'No acceptance criteria were given, so a placeholder was derived from the objective. Tell the user this goal has no real verification surface and offer to tighten it.'
            : 'Echo the contract back to the user before you start working, then call goal_next.',
          statusCard: statusCard(goal),
        };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_amend',
    description:
      'Revise the active goal IN PLACE for /goal change: keeps the same goal, its iteration count and its evidence ledger, and records what changed and why. Use this when the target shifts but the work so far still counts. To start over with a fresh budget, use goal_set with a new objective instead.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Why the goal is changing, in one line. Recorded in the amendment history so the audit trail stays honest.',
        },
        objective: { type: 'string', description: 'New objective. Omit to keep the current one.' },
        acceptanceCriteria: {
          type: 'array',
          items: CRITERION_SCHEMA,
          description:
            'Replacement criteria. Omit to keep the current ones. Evidence recorded against a criterion that no longer exists is kept but stops counting -- it is reported as orphaned, never silently reused.',
        },
        constraints: { type: 'array', items: { type: 'string' } },
        boundaries: { type: 'array', items: { type: 'string' } },
        iterationPolicy: { type: 'string' },
        blockedStopCondition: { type: 'string' },
        maxIterations: { type: 'integer', minimum: 1, maximum: 100, description: 'New iteration cap. Raising it can revive a budget-limited goal.' },
        timeBudgetMinutes: { type: 'integer', minimum: 1 },
        goalId: { type: 'string' },
        workspaceRoot: WORKSPACE_ARG,
        sessionId: SESSION_ARG,
        slot: SLOT_ARG,
      },
      required: ['reason'],
      additionalProperties: false,
    },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;

      return store.update((state) => {
        const { goal, error } = requireActive(state, args, workspace);
        if (error) return error;
        if (goal.status === STATUS.COMPLETE || goal.status === STATUS.BLOCKED) {
          return fail('already_terminal', `The goal is "${goal.status}". Start a new goal with goal_set instead of amending this one.`);
        }

        const prev = goal.contract;
        const changed = [];
        if (args.objective && args.objective.trim() && args.objective.trim() !== goal.objective) changed.push('objective');
        for (const field of ['acceptanceCriteria', 'constraints', 'boundaries', 'iterationPolicy', 'blockedStopCondition']) {
          if (args[field] !== undefined) changed.push(field);
        }
        if (args.maxIterations != null) changed.push('maxIterations');
        if (args.timeBudgetMinutes != null) changed.push('timeBudgetMinutes');
        if (changed.length === 0) {
          return fail('nothing_to_change', 'No fields were supplied. Pass at least one of objective, acceptanceCriteria, constraints, boundaries, iterationPolicy, blockedStopCondition, maxIterations, timeBudgetMinutes.');
        }

        const nextObjective = args.objective?.trim() || goal.objective;
        goal.contract = buildContract({
          objective: nextObjective,
          acceptanceCriteria: args.acceptanceCriteria ?? prev.acceptanceCriteria,
          constraints: args.constraints ?? prev.constraints,
          boundaries: args.boundaries ?? prev.boundaries,
          iterationPolicy: args.iterationPolicy ?? prev.iterationPolicy,
          blockedStopCondition: args.blockedStopCondition ?? prev.blockedStopCondition,
        });

        // Evidence is pinned to the wording it proved. After an amendment an
        // entry only still counts if a current criterion has both the same id
        // and the same text -- otherwise it is kept for the record and flagged,
        // never quietly reused for a statement it never proved.
        const live = new Map(goal.contract.acceptanceCriteria.map((c) => [c.id, criterionFingerprint(c.text)]));
        const orphaned = goal.evidence.filter((e) => {
          const fingerprint = live.get(e.criterionId);
          if (fingerprint === undefined) return true; // criterion is gone
          // Entries from before fingerprinting: pin them now so this is decided once.
          if (e.criterionFingerprint == null) {
            const stillSameText = prev.acceptanceCriteria.find((c) => c.id === e.criterionId);
            e.criterionFingerprint = stillSameText ? criterionFingerprint(stillSameText.text) : 'unknown';
          }
          return e.criterionFingerprint !== fingerprint;
        });
        for (const entry of orphaned) entry.orphanedByAmendment = true;

        const budgets = normaliseBudgets(args);
        if (args.maxIterations != null) goal.maxIterations = budgets.maxIterations;
        if (args.timeBudgetMinutes != null) goal.timeBudgetSeconds = budgets.timeBudgetSeconds;

        const previousObjective = goal.objective;
        goal.objective = nextObjective;
        goal.amendments = goal.amendments ?? [];
        goal.amendments.push({
          atMs: Date.now(),
          reason: String(args.reason).slice(0, 1000),
          changed,
          atIteration: goal.iterations,
          previousObjective: changed.includes('objective') ? previousObjective : undefined,
          criteriaBefore: prev.acceptanceCriteria.length,
          criteriaAfter: goal.contract.acceptanceCriteria.length,
          orphanedEvidence: orphaned.length,
        });

        // The target moved, so give the loop a clean slate on its guards. The
        // iteration count and the ledger deliberately survive.
        goal.consecutiveNoProgress = 0;
        goal.autoContinuations = 0;
        goal.evidenceCountAtLastNext = goal.evidence.length;
        goal.lastVerdict = null;
        goal.interruptedAtMs = null;
        goal.interruptionAnnounced = false;
        goal.updatedAtMs = Date.now();
        goal.lastTickMs = Date.now();

        const overIterations = goal.iterations > goal.maxIterations;
        const overTime = goal.timeBudgetSeconds != null && goal.timeUsedSeconds >= goal.timeBudgetSeconds;
        if (goal.status === STATUS.BUDGET_LIMITED && !overIterations && !overTime) {
          goal.status = STATUS.ACTIVE;
          goal.terminal = null;
        }

        return {
          ok: true,
          changed,
          goal: publicGoal(goal),
          orphanedEvidence: orphaned.length,
          note:
            orphaned.length > 0
              ? `${orphaned.length} evidence entr${orphaned.length === 1 ? 'y' : 'ies'} no longer match any criterion and stopped counting. Tell the user which criteria now need fresh evidence.`
              : 'Iteration count and evidence ledger preserved. Echo the revised contract to the user, then call goal_next.',
          statusCard: statusCard(goal),
        };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_get',
    description: 'Read the current goal, its contract, criterion coverage, evidence ledger and budget usage. Returns null when no goal is set.',
    inputSchema: { type: 'object', properties: { workspaceRoot: WORKSPACE_ARG, sessionId: SESSION_ARG, slot: SLOT_ARG }, additionalProperties: false },
    handler(args, ctx) {
      const { store, workspace, slot, error } = bind(ctx, args);
      if (error) return error;
      const state = store.read();
      return withSlotWarning(
        withWarning(
          {
            ok: true,
            workspace: { root: workspace.root, resolvedFrom: workspace.source },
            goal: publicGoal(state.active),
            statusCard: statusCard(state.active),
            recentHistory: state.history.slice(-3).map((g) => ({ objective: g.objective, status: g.status, iterations: g.iterations })),
          },
          state.active,
          workspace,
        ),
        ctx,
        workspace,
        slot,
      );
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_next',
    description:
      'The loop primitive. Call this once at the end of every iteration. It charges the budget, evaluates every stop condition, and returns a verdict plus the directive you must follow. While the verdict is "continue" you must keep working in the same turn.',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'string', description: 'Optional. Guards against acting on a goal that was replaced mid-run.' },
        note: { type: 'string', description: 'One line on what you just did. Recorded in the iteration log.' },
        workspaceRoot: WORKSPACE_ARG,
        sessionId: SESSION_ARG,
        slot: SLOT_ARG,
      },
      additionalProperties: false,
    },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;
      return store.update((state) => {
        if (state.active && args.goalId && args.goalId !== state.active.goalId) {
          return fail('stale_goal', 'goalId does not match the active goal. Call goal_get and re-read the contract.', {
            activeGoalId: state.active.goalId,
          });
        }
        // Check attribution BEFORE advancing: a goal that belongs to another
        // project must not have its iteration or time budget charged here, and
        // must never drive this workspace's loop.
        const mismatch = mismatchWarning(state.active, workspace);
        if (mismatch) {
          return fail('workspace_mismatch', mismatch, {
            verdict: VERDICT.NO_GOAL,
            mustContinue: false,
            goalWorkspace: state.active.workspaceRoot,
            yourWorkspace: workspace.root,
          });
        }

        const result = advance(state.active, Date.now());
        if (state.active && args.note) {
          state.active.iterationLog.push({ iteration: state.active.iterations, atMs: Date.now(), note: String(args.note).slice(0, 500) });
          if (state.active.iterationLog.length > 100) state.active.iterationLog = state.active.iterationLog.slice(-100);
        }
        return {
          ok: true,
          workspace: { root: workspace.root, resolvedFrom: workspace.source },
          verdict: result.verdict,
          mustContinue: result.verdict === VERDICT.CONTINUE,
          directive: result.directive,
          goal: publicGoal(state.active),
        };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_record_evidence',
    description:
      'Append one entry to the evidence ledger. Record failures too -- an iteration with no recorded evidence counts as no progress and will stop the loop. Only "confirmed" evidence retires an acceptance criterion.',
    inputSchema: {
      type: 'object',
      properties: {
        criterionId: { type: 'string', description: 'The acceptance criterion id, e.g. "AC2".' },
        status: {
          type: 'string',
          enum: EVIDENCE_STATUS,
          description:
            'confirmed = the criterion is proven; approximate = close but not exact; support_only = indirect support; failed = the check ran and did not pass; blocked = the check could not run.',
        },
        route: { type: 'string', description: 'What you did to produce this evidence.' },
        surface: {
          type: 'string',
          description: 'The concrete proof: command run, its exit code and the key output lines, or the artifact path. Not a summary of your belief.',
        },
        uncertainty: { type: 'string', description: 'What remains unproven about this criterion.' },
        goalId: { type: 'string' },
        workspaceRoot: WORKSPACE_ARG,
        sessionId: SESSION_ARG,
        slot: SLOT_ARG,
      },
      required: ['criterionId', 'status', 'surface'],
      additionalProperties: false,
    },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;
      return store.update((state) => {
        const { goal, error } = requireActive(state, args, workspace);
        if (error) return error;
        if (!EVIDENCE_STATUS.includes(args.status)) {
          return fail('bad_request', `status must be one of: ${EVIDENCE_STATUS.join(', ')}`);
        }
        const known = goal.contract.acceptanceCriteria.map((c) => c.id);
        if (!known.includes(args.criterionId)) {
          return fail('unknown_criterion', `No such acceptance criterion. Known ids: ${known.join(', ')}`, { known });
        }
        const criterion = goal.contract.acceptanceCriteria.find((c) => c.id === args.criterionId);
        const entry = {
          seq: goal.evidence.length + 1,
          criterionId: args.criterionId,
          // Pins this entry to the exact wording it proves. See criterionFingerprint().
          criterionFingerprint: criterionFingerprint(criterion.text),
          status: args.status,
          route: String(args.route ?? '').slice(0, 1000),
          surface: String(args.surface).slice(0, 4000),
          uncertainty: String(args.uncertainty ?? '').slice(0, 1000),
          iteration: goal.iterations,
          atMs: Date.now(),
        };
        goal.evidence.push(entry);
        goal.updatedAtMs = entry.atMs;
        // Real progress earns back the auto-resume allowance.
        goal.autoContinuations = 0;
        const cov = coverage(goal);
        return {
          ok: true,
          recorded: entry,
          coverage: cov,
          remainingCriteria: cov.filter((c) => !c.satisfied).map((c) => c.id),
        };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_complete',
    description:
      'Mark the goal complete. Rejected unless every acceptance criterion has confirmed evidence -- belief is not enough. On success it returns a budget report you must relay to the user.',
    inputSchema: {
      type: 'object',
      properties: {
        report: { type: 'string', description: 'Short factual summary: what changed, what proved it, what is still uncertain.' },
        goalId: { type: 'string' },
        workspaceRoot: WORKSPACE_ARG,
        sessionId: SESSION_ARG,
        slot: SLOT_ARG,
      },
      required: ['report'],
      additionalProperties: false,
    },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;
      return store.update((state) => {
        const { goal, error } = requireActive(state, args, workspace);
        if (error) return error;
        if (TERMINAL_STATUSES.has(goal.status)) {
          return fail('already_terminal', `The goal is already "${goal.status}".`, { goal: publicGoal(goal) });
        }
        const unmet = unmetCriteria(goal);
        if (unmet.length > 0) {
          return fail(
            'evidence_missing',
            'Cannot complete: these criteria have no confirmed evidence. Produce the evidence, record it, and keep looping. If a criterion genuinely cannot be proven, use goal_block instead of overclaiming.',
            { unmet, coverage: coverage(goal) },
          );
        }
        accountTime(goal, Date.now());
        goal.status = STATUS.COMPLETE;
        goal.terminal = { kind: 'complete', report: String(args.report).slice(0, 4000), atMs: Date.now() };
        goal.updatedAtMs = Date.now();
        const report = `Goal achieved. Report this budget usage to the user: ${budgetReport(goal)}.`;
        return { ok: true, goal: publicGoal(goal), completionBudgetReport: report, statusCard: statusCard(goal) };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_block',
    description:
      'Declare the goal honestly blocked. Use this instead of overclaiming when no defensible path remains. Requires the paths you attempted, the blocker, and what would unblock you.',
    inputSchema: {
      type: 'object',
      properties: {
        attemptedPaths: { type: 'array', items: { type: 'string' }, description: 'What you tried and what each attempt showed.' },
        blocker: { type: 'string', description: 'The specific thing preventing progress.' },
        neededInput: { type: 'string', description: 'The decision, access or data that would unblock this.' },
        goalId: { type: 'string' },
        workspaceRoot: WORKSPACE_ARG,
        sessionId: SESSION_ARG,
        slot: SLOT_ARG,
      },
      required: ['attemptedPaths', 'blocker', 'neededInput'],
      additionalProperties: false,
    },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;
      return store.update((state) => {
        const { goal, error } = requireActive(state, args, workspace);
        if (error) return error;
        const paths = (Array.isArray(args.attemptedPaths) ? args.attemptedPaths : [args.attemptedPaths]).map(String).filter(Boolean);
        if (paths.length === 0) return fail('bad_request', 'attemptedPaths must list at least one attempt.');
        accountTime(goal, Date.now());
        goal.status = STATUS.BLOCKED;
        goal.terminal = {
          kind: 'blocked',
          reason: String(args.blocker).slice(0, 1000),
          report: [`Attempted:`, ...paths.map((p) => `  - ${p}`), `Blocker: ${args.blocker}`, `Needed: ${args.neededInput}`].join('\n'),
          atMs: Date.now(),
        };
        goal.updatedAtMs = Date.now();
        return { ok: true, goal: publicGoal(goal), statusCard: statusCard(goal), note: 'Relay the blocker and the needed input to the user, then end your turn.' };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_pause',
    description: 'USER-CONTROLLED. Pause the active goal. Only call this when the user explicitly asks (/goal pause). Paused goals stop burning the time budget.',
    inputSchema: { type: 'object', properties: { goalId: { type: 'string' }, workspaceRoot: WORKSPACE_ARG, sessionId: SESSION_ARG, slot: SLOT_ARG }, additionalProperties: false },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;
      return store.update((state) => {
        const { goal, error } = requireActive(state, args, workspace);
        if (error) return error;
        if (TERMINAL_STATUSES.has(goal.status)) return fail('already_terminal', `The goal is "${goal.status}" and cannot be paused.`);
        accountTime(goal, Date.now());
        goal.status = STATUS.PAUSED;
        goal.updatedAtMs = Date.now();
        return { ok: true, goal: publicGoal(goal), statusCard: statusCard(goal) };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_resume',
    description:
      'USER-CONTROLLED. Resume a paused goal, or give a budget-limited goal more room. Only call when the user asks (/goal resume). Pass extraIterations to raise the cap.',
    inputSchema: {
      type: 'object',
      properties: {
        extraIterations: { type: 'integer', minimum: 1, maximum: 100, description: 'Raise the iteration cap by this much.' },
        extraMinutes: { type: 'integer', minimum: 1, description: 'Raise the time budget by this many minutes.' },
        goalId: { type: 'string' },
        workspaceRoot: WORKSPACE_ARG,
        sessionId: SESSION_ARG,
        slot: SLOT_ARG,
      },
      additionalProperties: false,
    },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;
      return store.update((state) => {
        const { goal, error } = requireActive(state, args, workspace);
        if (error) return error;
        if (goal.status === STATUS.COMPLETE || goal.status === STATUS.BLOCKED) {
          return fail('already_terminal', `The goal is "${goal.status}". Start a new goal instead of resuming this one.`);
        }
        if (args.extraIterations) goal.maxIterations += Number(args.extraIterations);
        if (args.extraMinutes && goal.timeBudgetSeconds != null) goal.timeBudgetSeconds += Number(args.extraMinutes) * 60;

        const stillOverIterations = goal.iterations > goal.maxIterations;
        const stillOverTime = goal.timeBudgetSeconds != null && goal.timeUsedSeconds >= goal.timeBudgetSeconds;
        if (goal.status === STATUS.BUDGET_LIMITED && (stillOverIterations || stillOverTime)) {
          return fail(
            'budget_still_exhausted',
            'The goal is budget-limited and the budget is still exhausted. Ask the user how much more to allow, then resume with extraIterations / extraMinutes.',
            { goal: publicGoal(goal) },
          );
        }
        goal.status = STATUS.ACTIVE;
        goal.terminal = null;
        goal.consecutiveNoProgress = 0;
        goal.autoContinuations = 0; // the user asked for this, so start fresh
        // Cleared so a later interruption is announced again.
        goal.interruptedAtMs = null;
        goal.interruptionAnnounced = false;
        goal.lastVerdict = null;
        goal.lastTickMs = Date.now(); // paused time is not charged
        goal.updatedAtMs = Date.now();
        return { ok: true, goal: publicGoal(goal), statusCard: statusCard(goal), note: 'Now call goal_next and continue the loop.' };
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'goal_clear',
    description:
      'USER-CONTROLLED. Remove the active goal. Only call when the user asks (/goal clear). Files already changed on disk are left alone -- clearing the goal is not a revert.',
    inputSchema: { type: 'object', properties: { goalId: { type: 'string' }, workspaceRoot: WORKSPACE_ARG, sessionId: SESSION_ARG, slot: SLOT_ARG }, additionalProperties: false },
    handler(args, ctx) {
      const { store, workspace, error: bindError } = bind(ctx, args);
      if (bindError) return bindError;
      return store.update((state) => {
        if (!state.active) return { ok: true, cleared: false, note: 'There was no active goal.' };
        const mismatch = mismatchWarning(state.active, workspace);
        if (mismatch) {
          return fail('workspace_mismatch', `${mismatch} Refusing to clear a goal that belongs to another workspace.`, {
            goalWorkspace: state.active.workspaceRoot,
            yourWorkspace: workspace.root,
          });
        }
        if (args.goalId && args.goalId !== state.active.goalId) {
          return fail('stale_goal', 'goalId does not match the active goal.', { activeGoalId: state.active.goalId });
        }
        const archived = store.archiveActive(state, 'cleared');
        return {
          ok: true,
          cleared: true,
          clearedObjective: archived?.objective,
          note: 'Goal cleared. Any file changes remain on disk; tell the user so they can revert if they want to.',
        };
      });
    },
  },
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
