'use strict';
/**
 * Queue transitions (state version 2). Every function here mutates the state
 * object in place and returns a small result; nothing does I/O. That keeps the
 * interesting logic testable without a filesystem and without VS Code.
 *
 * Task lifecycle (v2)
 * -------------------
 *   pending           queued, nobody has touched it
 *   dispatching       a hand-off slot exists; the extension has claimed it and
 *                     is about to call Kiro's chat commands
 *   awaiting_start    the submit command resolved (Kiro has the prompt), but
 *                     the matching UserPromptSubmit has not been observed yet
 *   running           the matching UserPromptSubmit was observed; a turn is
 *                     in flight
 *   done              the matching Stop ended that turn
 *   delivery_unknown  the submit may or may not have reached Kiro, or a Stop
 *                     arrived we cannot attribute. Never auto-retried.
 *   cancelled         removed by the user before it ran (or dismissed)
 *   failed            an explicit no-retry failure
 *
 * v2 exists because the v1 rule "any Stop completes every running task" lets a
 * stale Stop -- e.g. the interrupted old turn in an immediate-send scenario --
 * finish a task whose prompt was just submitted. Kiro's Stop payload carries
 * only session_id, no prompt reference (see docs/COMPATIBILITY.md), so a Stop
 * can only be attributed by session + ordering:
 *
 *   - a task turns running only after it observed its own prompt start
 *     (session + prompt fingerprint both match);
 *   - a Stop completes a running task only when its session matches;
 *   - a Stop arriving while a task is awaiting_start is either the expected
 *     interrupt of the turn that was busy when we submitted (ignore it) or an
 *     unattributable event (delivery_unknown -- the task may have run and the
 *     prompt-start hook may have been lost);
 *   - nothing here ever re-sends an unattributable delivery. The user retries
 *     explicitly.
 */

const crypto = require('node:crypto');

const ACTIVE = new Set(['dispatching', 'awaiting_start', 'running', 'delivery_unknown']);
const FINISHED = new Set(['done', 'cancelled', 'failed', 'delivery_unknown']);

function newId(prefix) {
  // Not security-sensitive; just needs to be unique inside one queue.
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function pendingTasks(state) {
  return state.tasks.filter((t) => t.status === 'pending');
}

function activeTask(state) {
  return state.tasks.find((t) => ACTIVE.has(t.status)) || null;
}

/**
 * A task that is actually occupying the dispatch slot / a turn. Unlike
 * `activeTask`, this deliberately excludes delivery_unknown: an unknown
 * delivery is "needs attention", not "in flight" -- it must not freeze the
 * queue behind it (the user retries or dismisses it at their own pace).
 */
function inflightTask(state) {
  return state.tasks.find((t) => ['dispatching', 'awaiting_start', 'running'].includes(t.status)) || null;
}

function findTask(state, id) {
  return state.tasks.find((t) => t.id === id) || null;
}

/** Drop finished tasks beyond `keep`, oldest first, so the file stays small. */
function pruneHistory(state, keep = 50) {
  const finished = state.tasks.filter((t) => !ACTIVE.has(t.status) && t.status !== 'pending');
  if (finished.length <= keep) return 0;
  const drop = new Set(finished.slice(0, finished.length - keep).map((t) => t.id));
  state.tasks = state.tasks.filter((t) => !drop.has(t.id));
  return drop.size;
}

// ---------------------------------------------------------------------------
// Prompt matching. The UserPromptSubmit payload carries the prompt text; the
// Stop payload does not. We fingerprint the text we submitted and only accept
// a prompt start whose fingerprint (or whitespace-normalised form) matches.
// ---------------------------------------------------------------------------

function fingerprint(text) {
  return crypto.createHash('sha1').update(String(text).replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 16);
}

function normaliseForMatch(text) {
  return String(text).toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * How well an observed prompt matches the prompt this attempt submitted.
 * Returns 'exact' | 'normalized' | null. The composer round-trips the text
 * through markdown, so a whitespace-normalised equality is the fallback.
 */
function promptMatches(attempt, observedPrompt) {
  if (typeof observedPrompt !== 'string') return null;
  const exact = fingerprint(observedPrompt) === attempt.promptFingerprint;
  if (exact) return 'exact';
  const a = normaliseForMatch(attempt.text);
  const b = normaliseForMatch(observedPrompt);
  if (a && b && a === b) return 'normalized';
  return null;
}

/** A Stop/UserPromptSubmit can only be attributed to an attempt with a session. */
function sessionMatches(attempt, eventSessionId) {
  return Boolean(attempt.sessionId) && attempt.sessionId === eventSessionId;
}

// ---------------------------------------------------------------------------
// Attempt bookkeeping
// ---------------------------------------------------------------------------

function newAttempt(task, { at, intent, sessionId, submittedWhileBusy, workspaceRoot }) {
  return {
    id: newId('att'),
    intent: intent || task.intent || 'deferred',
    taskId: task.id,
    text: task.text,
    workspaceRoot: workspaceRoot || null,
    sessionId: sessionId || null,
    promptFingerprint: fingerprint(task.text),
    submittedWhileBusy: submittedWhileBusy === true,
    claimedBy: null,
    claimedAt: null,
    submitStartedAt: null,
    submitResolvedAt: null,
    startObservedAt: null,
    lastError: null,
    unknownReason: null,
    evidence: [],
    createdAt: at,
  };
}

function recordEvidence(attempt, entry) {
  attempt.evidence.push({ at: entry.at || Date.now(), kind: entry.kind, detail: entry.detail ?? null });
  if (attempt.evidence.length > 20) attempt.evidence.shift();
}

/**
 * A short, per-task event history so the UI and `status --json` can explain
 * why a task is where it is without opening the state file. Capped; the full
 * per-attempt detail lives in `attempt.evidence` and `attemptLog`.
 */
function recordHistory(task, kind, detail = null) {
  task.history = task.history || [];
  task.history.push({ at: Date.now(), kind, detail });
  if (task.history.length > 30) task.history.shift();
}

function endAttempt(task, { at, outcome, error = null, reason = null } = {}) {
  if (!task.attempt) return;
  const ended = { ...task.attempt, outcome, endedAt: at };
  if (error !== null) ended.lastError = String(error).slice(0, 300);
  if (reason !== null) ended.unknownReason = String(reason).slice(0, 200);
  task.attemptLog = task.attemptLog || [];
  task.attemptLog.push(ended);
  if (task.attemptLog.length > 5) task.attemptLog.shift();
  task.attempt = null;
}

// ---------------------------------------------------------------------------
// User-driven edits
// ---------------------------------------------------------------------------

function addTask(state, { text, source = 'manual', at = Date.now(), front = false, label = null, intent = 'deferred' } = {}) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return { ok: false, reason: 'empty_text' };

  state.seq = (Number.isFinite(state.seq) ? state.seq : 0) + 1;
  const task = {
    id: newId('t'),
    seq: state.seq,
    text: trimmed,
    label: label || trimmed.split('\n')[0].slice(0, 80),
    status: 'pending',
    intent: intent === 'immediate' ? 'immediate' : 'deferred',
    source,
    createdAt: at,
    startedAt: null,
    finishedAt: null,
    attempts: 0,
    attempt: null,
    attemptLog: [],
    history: [],
    lastError: null,
  };
  recordHistory(task, 'enqueued', task.intent);

  if (front) {
    // In front of the other pending tasks, but never in front of an active one.
    const firstPending = state.tasks.findIndex((t) => t.status === 'pending');
    if (firstPending === -1) state.tasks.push(task);
    else state.tasks.splice(firstPending, 0, task);
  } else {
    state.tasks.push(task);
  }
  pruneHistory(state);
  return { ok: true, task, pending: pendingTasks(state).length };
}

function removeTask(state, id, { at = Date.now() } = {}) {
  const task = findTask(state, id);
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.status === 'pending') {
    task.status = 'cancelled';
    task.finishedAt = at;
    recordHistory(task, 'cancelled', 'removed');
    return { ok: true, task };
  }
  if (ACTIVE.has(task.status) && task.status !== 'running') {
    // Cancelling something waiting to start only unhooks it from the queue.
    // A running turn is the user's call to interrupt, not ours -- the queue
    // does not touch the agent.
    task.status = 'cancelled';
    task.finishedAt = at;
    if (task.attempt) endAttempt(task, { at, outcome: 'cancelled' });
    recordHistory(task, 'cancelled', 'removed');
    if (state.dispatch && state.dispatch.taskId === id) state.dispatch = null;
    return { ok: true, task, wasActive: true };
  }
  if (task.status === 'running') {
    // Same as v1: cancel unhooks the task from the queue; the live turn keeps
    // running and its Stop will simply find no matching task.
    task.status = 'cancelled';
    task.finishedAt = at;
    if (task.attempt) endAttempt(task, { at, outcome: 'cancelled' });
    recordHistory(task, 'cancelled', 'removed while running');
    return { ok: true, task, wasActive: true };
  }
  return { ok: false, reason: 'already_finished', task };
}

/** Move a pending task by `delta` places among the pending tasks only. */
function moveTask(state, id, delta) {
  const order = pendingTasks(state).map((t) => t.id);
  const from = order.indexOf(id);
  if (from === -1) return { ok: false, reason: 'not_pending' };
  const to = Math.max(0, Math.min(order.length - 1, from + delta));
  if (to === from) return { ok: false, reason: 'no_move' };

  order.splice(to, 0, order.splice(from, 1)[0]);
  // Rewrite the pending slots in the new order, leaving everything else put.
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  let cursor = 0;
  state.tasks = state.tasks.map((t) => (t.status === 'pending' ? byId.get(order[cursor++]) : t));
  return { ok: true, from, to };
}

function clearPending(state, { at = Date.now() } = {}) {
  let n = 0;
  for (const t of state.tasks) {
    if (t.status === 'pending' || t.status === 'dispatching' || t.status === 'awaiting_start') {
      t.status = 'cancelled';
      t.finishedAt = at;
      if (t.attempt) endAttempt(t, { at, outcome: 'cancelled' });
      recordHistory(t, 'cancelled', 'cleared');
      n += 1;
    }
    // delivery_unknown is left alone: it needs an explicit user decision.
  }
  if (state.dispatch) {
    const target = findTask(state, state.dispatch.taskId);
    if (target && (target.status === 'dispatching' || target.status === 'awaiting_start')) {
      target.status = 'cancelled';
      target.finishedAt = at;
      if (target.attempt) endAttempt(target, { at, outcome: 'cancelled' });
      recordHistory(target, 'cancelled', 'cleared');
      n += 1;
    }
    state.dispatch = null;
  }
  return { ok: true, cancelled: n };
}

function setPaused(state, paused) {
  state.paused = paused === true;
  if (state.paused && state.dispatch) {
    // Pausing revokes a hand-off that has not happened yet.
    const target = findTask(state, state.dispatch.taskId);
    if (target && target.status === 'dispatching') {
      target.status = 'pending';
      endAttempt(target, { at: Date.now(), outcome: 'released' });
      recordHistory(target, 'released', 'paused');
    }
    state.dispatch = null;
  }
  return { ok: true, paused: state.paused };
}

// ---------------------------------------------------------------------------
// Dispatch: promote, claim, submit, resolve, fail
// ---------------------------------------------------------------------------

/**
 * Put the next pending task into the hand-off slot with a fresh attempt.
 *
 * Refuses while paused, while something is already active, or while a hand-off
 * is outstanding, so a double-fired hook cannot dispatch twice.
 */
function promoteNext(state, { at = Date.now(), sessionId = null, force = false, workspaceRoot = null } = {}) {
  if (state.paused && !force) return { ok: false, reason: 'paused' };
  if (state.dispatch) return { ok: false, reason: 'dispatch_in_flight' };
  const active = inflightTask(state);
  if (active) return { ok: false, reason: 'task_active', task: active };

  const next = pendingTasks(state)[0];
  if (!next) return { ok: false, reason: 'queue_empty' };

  next.status = 'dispatching';
  next.attempts = (next.attempts || 0) + 1;
  next.attempt = newAttempt(next, {
    at,
    intent: next.intent,
    sessionId: sessionId || state.agent.sessionId || null,
    submittedWhileBusy: state.agent.busy === true,
    workspaceRoot: workspaceRoot || state.workspaceRoot || null,
  });
  recordHistory(next, 'promoted', next.attempt.id);
  state.dispatch = {
    taskId: next.id,
    attemptId: next.attempt.id,
    text: next.text,
    requestedAt: at,
    sessionId: next.attempt.sessionId,
    intent: next.attempt.intent,
    claimedBy: null,
    claimedAt: null,
  };
  return { ok: true, task: next, dispatch: state.dispatch };
}

/**
 * Take ownership of the hand-off slot before touching the chat.
 *
 * Two Kiro windows open on the same folder watch the same state file, so both
 * would otherwise see the same `dispatch` and submit it twice. The claim is
 * written under the store lock, so exactly one window wins.
 */
function claimDispatch(state, { owner, at = Date.now(), reclaimAfterMs = 30_000 } = {}) {
  if (!state.dispatch) return { ok: false, reason: 'no_dispatch' };
  const held = state.dispatch.claimedBy;
  if (held && held !== owner) {
    const age = at - (state.dispatch.claimedAt || 0);
    if (age < reclaimAfterMs) return { ok: false, reason: 'claimed_elsewhere', heldBy: held, age };
    // The winner died before confirming; let someone else try.
  }
  state.dispatch.claimedBy = owner;
  state.dispatch.claimedAt = at;
  const task = findTask(state, state.dispatch.taskId);
  if (task && task.attempt) {
    task.attempt.claimedBy = owner;
    task.attempt.claimedAt = at;
    recordHistory(task, 'claimed', owner);
  }
  return { ok: true, dispatch: state.dispatch };
}

/**
 * Persist "we are about to call Kiro" before actually calling it. If the
 * extension dies after this write, the restart can see the submit was started
 * and treat the delivery as unknown instead of guessing.
 */
function recordSubmitStarted(state, { taskId, attemptId, at = Date.now() } = {}) {
  const task = findTask(state, taskId);
  if (!task || !task.attempt) return { ok: false, reason: 'not_found' };
  if (attemptId && task.attempt.id !== attemptId) return { ok: false, reason: 'attempt_mismatch' };
  if (task.status !== 'dispatching') return { ok: false, reason: 'not_dispatching', task };
  if (!task.attempt.submitStartedAt) {
    task.attempt.submitStartedAt = at;
    recordHistory(task, 'submit_started');
  }
  return { ok: true, task };
}

/**
 * The submit command resolved. The prompt is in Kiro's hands; from here on the
 * task waits for its own UserPromptSubmit before it counts as running. The
 * hand-off slot is cleared so no other window can submit it again.
 */
function recordSubmitResolved(state, { taskId, attemptId, at = Date.now() } = {}) {
  const task = findTask(state, taskId);
  if (!task || !task.attempt) return { ok: false, reason: 'not_found' };
  if (attemptId && task.attempt.id !== attemptId) return { ok: false, reason: 'attempt_mismatch' };
  if (task.status !== 'dispatching') return { ok: false, reason: 'not_dispatching', task };
  task.status = 'awaiting_start';
  task.attempt.submitResolvedAt = at;
  recordHistory(task, 'submitted', task.attempt.sessionId || null);
  if (state.dispatch && state.dispatch.taskId === taskId) state.dispatch = null;
  return { ok: true, task };
}

/**
 * The submit command threw. An explicit failure before delivery is safe to
 * retry: the command was never confirmed as accepted. `retry: false` marks the
 * task failed for good.
 */
function failSubmit(state, { taskId, attemptId, error = null, at = Date.now(), retry = true } = {}) {
  const task = findTask(state, taskId);
  if (!task || !task.attempt) return { ok: false, reason: 'not_found' };
  if (attemptId && task.attempt.id !== attemptId) return { ok: false, reason: 'attempt_mismatch' };
  if (task.status !== 'dispatching') return { ok: false, reason: 'not_dispatching', task };
  if (state.dispatch && state.dispatch.taskId === taskId) state.dispatch = null;
  endAttempt(task, { at, outcome: retry ? 'failed_retryable' : 'failed', error });
  task.status = retry ? 'pending' : 'failed';
  task.lastError = error ? String(error).slice(0, 300) : null;
  recordHistory(task, retry ? 'failed_retryable' : 'failed', task.lastError);
  if (!retry) task.finishedAt = at;
  return { ok: true, task, retried: retry };
}

/**
 * Recover a hand-off the extension never acted on (window closed mid-flight).
 * Returns the task to pending so the next Stop, or the next poll, re-promotes.
 */
function reapStaleDispatch(state, { at = Date.now(), staleMs = 120_000 } = {}) {
  if (!state.dispatch) return { ok: false, reason: 'no_dispatch' };
  const age = at - (state.dispatch.requestedAt || 0);
  if (age < staleMs) return { ok: false, reason: 'fresh', age };
  const task = findTask(state, state.dispatch.taskId);
  if (task && task.status === 'dispatching') {
    task.status = 'pending';
    endAttempt(task, { at, outcome: 'reaped_unclaimed' });
    recordHistory(task, 'reaped_unclaimed');
  }
  state.dispatch = null;
  return { ok: true, age, task };
}

/**
 * A task waited for its own prompt start but none was observed in time. The
 * submit may have been lost, the hook may have been missed, or Kiro never
 * accepted the prompt. Never auto-retried.
 */
function reapAwaitingStart(state, { at = Date.now(), timeoutMs = 120_000 } = {}) {
  const reaped = [];
  for (const t of state.tasks) {
    if (t.status !== 'awaiting_start') continue;
    const resolvedAt = t.attempt && t.attempt.submitResolvedAt;
    if (!resolvedAt || at - resolvedAt < timeoutMs) continue;
    t.status = 'delivery_unknown';
    t.attempt.unknownReason = `start_not_observed_within_${Math.round(timeoutMs / 1000)}s`;
    recordEvidence(t.attempt, { at, kind: 'awaiting_start_timeout', detail: t.attempt.unknownReason });
    recordHistory(t, 'delivery_unknown', t.attempt.unknownReason);
    reaped.push(t);
  }
  return { ok: reaped.length > 0, reaped };
}

/**
 * The submit command may have been delivered but its outcome cannot be known
 * (e.g. the extension process died between recordSubmitStarted and resolve).
 * delivery_unknown is the only honest state; nothing here re-sends it.
 */
function markSubmitUnknown(state, { taskId, attemptId, at = Date.now(), reason = null } = {}) {
  const task = findTask(state, taskId);
  if (!task || !task.attempt) return { ok: false, reason: 'not_found' };
  if (attemptId && task.attempt.id !== attemptId) return { ok: false, reason: 'attempt_mismatch' };
  if (task.status !== 'dispatching') return { ok: false, reason: 'not_dispatching', task };
  if (state.dispatch && state.dispatch.taskId === taskId) state.dispatch = null;
  task.status = 'delivery_unknown';
  task.attempt.unknownReason = reason ? String(reason).slice(0, 200) : 'delivery_outcome_unknown';
  recordEvidence(task.attempt, { at, kind: 'submit_outcome_unknown', detail: task.attempt.unknownReason });
  recordHistory(task, 'delivery_unknown', task.attempt.unknownReason);
  return { ok: true, task };
}

/**
 * Recover a submit that was started but never resolved -- the window that
 * owned the claim died after the command was dispatched. The command may or
 * may not have reached Kiro, so the task goes to delivery_unknown, never back
 * to pending (which would silently resend it).
 */
function recoverOrphanedSubmits(state, { at = Date.now(), staleMs = 120_000 } = {}) {
  const recovered = [];
  for (const t of state.tasks) {
    if (t.status !== 'dispatching' || !t.attempt || !t.attempt.submitStartedAt) continue;
    if (at - t.attempt.submitStartedAt < staleMs) continue;
    t.status = 'delivery_unknown';
    t.attempt.unknownReason = 'submit_started_but_unresolved';
    recordEvidence(t.attempt, { at, kind: 'orphaned_submit' });
    recordHistory(t, 'delivery_unknown', t.attempt.unknownReason);
    if (state.dispatch && state.dispatch.taskId === t.id) state.dispatch = null;
    recovered.push(t);
  }
  return { ok: recovered.length > 0, recovered };
}

// ---------------------------------------------------------------------------
// Agent lifecycle, driven by Kiro's hooks
// ---------------------------------------------------------------------------

/**
 * UserPromptSubmit: a turn is starting with a prompt.
 *
 * Marks the agent busy, and -- if an attempt is waiting for its own prompt
 * start -- turns it running when session and prompt fingerprint both match.
 * Anything else leaves waiting attempts alone: an unrelated prompt in the same
 * session is the user talking over the queue, and the task may still start.
 */
function markPromptSubmitted(state, { sessionId = null, prompt = null, at = Date.now() } = {}) {
  state.agent.busy = true;
  state.agent.lastPromptAt = at;
  if (sessionId) state.agent.sessionId = sessionId;
  if (typeof prompt === 'string') state.agent.lastPromptPreview = prompt.slice(0, 120);

  const started = [];
  const unmatched = [];
  for (const t of state.tasks) {
    if (t.status !== 'awaiting_start' || !t.attempt) continue;
    if (!sessionMatches(t.attempt, sessionId)) {
      recordEvidence(t.attempt, { at, kind: 'prompt_other_session', detail: 'ignored' });
      continue;
    }
    const how = promptMatches(t.attempt, prompt);
    if (how) {
      t.status = 'running';
      t.startedAt = at;
      t.attempt.startObservedAt = at;
      recordEvidence(t.attempt, { at, kind: 'prompt_start_observed', detail: how });
      recordHistory(t, 'prompt_start_observed', how);
      started.push(t);
    } else {
      recordEvidence(t.attempt, { at, kind: 'prompt_fingerprint_mismatch', detail: 'waiting' });
      unmatched.push(t);
    }
  }
  return { ok: true, busy: true, started, unmatched };
}

/**
 * Stop: a turn ended.
 *
 * v2 attribution rules (see the header):
 *   - a running task completes only when this Stop's session matches its
 *     attempt; without a session on record it goes to delivery_unknown rather
 *     than guessing;
 *   - a dispatching hand-off the extension never confirmed goes back to
 *     pending;
 *   - an awaiting_start task is either waiting out the expected interrupt of
 *     the turn that was busy at submit time (ignored, with evidence) or is in
 *     an unattributable state (delivery_unknown);
 *   - then the next task is promoted.
 */
function markTurnEnded(state, { sessionId = null, at = Date.now(), userDecision = null } = {}) {
  state.agent.busy = false;
  state.agent.lastStopAt = at;
  if (sessionId) state.agent.sessionId = sessionId;
  if (userDecision !== null && userDecision !== undefined) state.agent.lastUserDecision = userDecision;

  const completed = [];
  const recovered = [];
  const unknown = [];
  for (const t of state.tasks) {
    if (t.status === 'running') {
      if (t.attempt && sessionMatches(t.attempt, sessionId)) {
        t.status = 'done';
        t.finishedAt = at;
        endAttempt(t, { at, outcome: 'done' });
        recordHistory(t, 'completed', sessionId || null);
        completed.push(t);
      } else if (!t.attempt || !t.attempt.sessionId) {
        // No session was ever recorded for this attempt, so no Stop can be
        // attributed to it. Conservative: never guess it finished.
        t.status = 'delivery_unknown';
        t.attempt = t.attempt || null;
        if (t.attempt) {
          t.attempt.unknownReason = 'running_without_session_to_match';
          recordEvidence(t.attempt, { at, kind: 'stop_unattributable' });
          recordHistory(t, 'delivery_unknown', t.attempt.unknownReason);
        }
        unknown.push(t);
      }
      // A Stop for another session simply does not touch this running task.
    } else if (t.status === 'dispatching') {
      // Never confirmed by the extension, so it never actually ran.
      t.status = 'pending';
      endAttempt(t, { at, outcome: 'recovered_unsubmitted' });
      recordHistory(t, 'recovered_unsubmitted');
      recovered.push(t);
    } else if (t.status === 'awaiting_start') {
      const a = t.attempt;
      if (a && a.submittedWhileBusy && sessionMatches(a, sessionId)) {
        // Expected: the interrupt of the turn that was busy when we submitted.
        recordEvidence(a, { at, kind: 'stop_old_turn_ignored' });
      } else if (a && sessionMatches(a, sessionId)) {
        // A Stop for our session before our prompt ever started: either the
        // turn ran with a lost prompt-start hook, or something else ended it.
        t.status = 'delivery_unknown';
        a.unknownReason = 'stop_before_start_observed';
        recordEvidence(a, { at, kind: 'stop_before_start_observed' });
        recordHistory(t, 'delivery_unknown', a.unknownReason);
        unknown.push(t);
      }
      // A Stop for another session is irrelevant.
    }
  }
  if (state.dispatch) {
    const target = findTask(state, state.dispatch.taskId);
    if (!target || target.status !== 'dispatching') state.dispatch = null;
    else state.dispatch = null; // re-promoted below, with a fresh attempt
  }

  pruneHistory(state);
  const promotion = promoteNext(state, { at, sessionId });
  return { ok: true, completed, recovered, unknown, promotion };
}

// ---------------------------------------------------------------------------
// delivery_unknown: explicit user decisions only
// ---------------------------------------------------------------------------

/** The user explicitly asked to try the delivery again. A fresh attempt will
 *  be minted at the next promotion. */
function retryDeliveryUnknown(state, { taskId, at = Date.now() } = {}) {
  const task = findTask(state, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.status !== 'delivery_unknown') return { ok: false, reason: 'not_unknown', task };
  endAttempt(task, { at, outcome: 'user_retry' });
  task.status = 'pending';
  task.lastError = null;
  recordHistory(task, 'retried');
  return { ok: true, task };
}

/** The user dismissed the unknown delivery; it is cancelled for good. */
function dismissDeliveryUnknown(state, { taskId, at = Date.now() } = {}) {
  const task = findTask(state, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.status !== 'delivery_unknown') return { ok: false, reason: 'not_unknown', task };
  endAttempt(task, { at, outcome: 'dismissed' });
  task.status = 'cancelled';
  task.finishedAt = at;
  recordHistory(task, 'dismissed');
  return { ok: true, task };
}

// ---------------------------------------------------------------------------
// v1 -> v2 migration
// ---------------------------------------------------------------------------

/**
 * Upgrade a version-1 state file in place.
 *
 * The old states cannot be guessed into success:
 *   - dispatching tasks were never confirmed by the extension -> back to
 *     pending, safe to re-promote;
 *   - running tasks may or may not have actually run -> delivery_unknown with
 *     a synthetic attempt, so the user can see, retry or dismiss them.
 * Pending order, history, pause and claim behaviour are preserved.
 */
function migrateV1ToV2(state) {
  let changed = 0;
  for (const t of state.tasks) {
    if (!t.attempt && t.status === 'running') {
      t.attempt = {
        id: `att_migrated_v1_${t.id}`,
        intent: 'deferred',
        taskId: t.id,
        workspaceRoot: state.workspaceRoot || null,
        sessionId: null,
        promptFingerprint: fingerprint(t.text),
        submittedWhileBusy: false,
        claimedBy: null,
        claimedAt: null,
        submitStartedAt: null,
        submitResolvedAt: null,
        startObservedAt: null,
        lastError: null,
        unknownReason: 'migrated_from_v1_running',
        evidence: [{ at: Date.now(), kind: 'migrated_from_v1_running' }],
        createdAt: Date.now(),
      };
      t.attemptLog = t.attemptLog || [];
      t.status = 'delivery_unknown';
      recordHistory(t, 'delivery_unknown', 'migrated from v1 running');
      changed += 1;
    } else if (t.status === 'dispatching') {
      t.status = 'pending';
      endAttempt(t, { at: Date.now(), outcome: 'migrated_v1_dispatching' });
      recordHistory(t, 'recovered_unsubmitted', 'migrated from v1');
      changed += 1;
    }
    t.attemptLog = t.attemptLog || [];
    t.history = t.history || [];
    t.intent = t.intent === 'immediate' ? 'immediate' : 'deferred';
    t.attempts = Number.isFinite(t.attempts) ? t.attempts : 0;
  }
  // A v1 hand-off slot either points at a task we just released, or is stale.
  if (state.dispatch) {
    const target = findTask(state, state.dispatch.taskId);
    if (!target || target.status !== 'dispatching') state.dispatch = null;
  }
  return changed;
}

function stats(state) {
  const counts = { pending: 0, dispatching: 0, awaiting_start: 0, running: 0, done: 0, cancelled: 0, failed: 0, delivery_unknown: 0 };
  for (const t of state.tasks) {
    if (counts[t.status] === undefined) counts[t.status] = 0;
    counts[t.status] += 1;
  }
  return {
    counts,
    pending: counts.pending,
    paused: state.paused === true,
    busy: state.agent.busy === true,
    hasDispatch: Boolean(state.dispatch),
    active: activeTask(state),
  };
}

module.exports = {
  ACTIVE,
  FINISHED,
  newId,
  pendingTasks,
  activeTask,
  inflightTask,
  findTask,
  pruneHistory,
  fingerprint,
  promptMatches,
  sessionMatches,
  addTask,
  removeTask,
  moveTask,
  clearPending,
  setPaused,
  promoteNext,
  claimDispatch,
  recordSubmitStarted,
  recordSubmitResolved,
  failSubmit,
  markSubmitUnknown,
  recoverOrphanedSubmits,
  reapStaleDispatch,
  reapAwaitingStart,
  markPromptSubmitted,
  markTurnEnded,
  retryDeliveryUnknown,
  dismissDeliveryUnknown,
  migrateV1ToV2,
  stats,
};
