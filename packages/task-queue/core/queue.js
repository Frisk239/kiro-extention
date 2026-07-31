'use strict';
/**
 * Queue transitions. Every function here mutates the state object in place and
 * returns a small result; nothing does I/O. That keeps the interesting logic
 * testable without a filesystem and without VS Code.
 *
 * Task lifecycle
 * --------------
 *   pending      queued, nobody has touched it
 *   dispatching  the CLI promoted it and parked it in `state.dispatch`; the
 *                extension has not confirmed handing it to the chat yet
 *   running      the extension confirmed the hand-off; a turn is in flight
 *   done         the turn that carried it ended
 *   cancelled    removed by the user before it ran
 *
 * The only transition the extension owns is dispatching -> running. That is
 * what makes the "turn ended while still dispatching" case unambiguous: it
 * means the extension never picked the task up (Kiro was closed, the queue was
 * disabled), so the task goes back to pending instead of being silently
 * swallowed.
 */

const ACTIVE = new Set(['dispatching', 'running']);

function newId() {
  // Not security-sensitive; just needs to be unique inside one queue.
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function pendingTasks(state) {
  return state.tasks.filter((t) => t.status === 'pending');
}

function activeTask(state) {
  return state.tasks.find((t) => ACTIVE.has(t.status)) || null;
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
// User-driven edits
// ---------------------------------------------------------------------------

function addTask(state, { text, source = 'manual', at = Date.now(), front = false, label = null } = {}) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return { ok: false, reason: 'empty_text' };

  state.seq = (Number.isFinite(state.seq) ? state.seq : 0) + 1;
  const task = {
    id: newId(),
    seq: state.seq,
    text: trimmed,
    label: label || trimmed.split('\n')[0].slice(0, 80),
    status: 'pending',
    source,
    createdAt: at,
    startedAt: null,
    finishedAt: null,
    attempts: 0,
  };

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
    return { ok: true, task };
  }
  if (ACTIVE.has(task.status)) {
    // Cancelling something in flight only unhooks it from the queue; it does
    // not touch the agent. Interrupting a live turn is the user's call, not
    // ours.
    task.status = 'cancelled';
    task.finishedAt = at;
    if (state.dispatch && state.dispatch.taskId === id) state.dispatch = null;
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
    if (t.status === 'pending') {
      t.status = 'cancelled';
      t.finishedAt = at;
      n += 1;
    }
  }
  if (state.dispatch) {
    const target = findTask(state, state.dispatch.taskId);
    if (target && target.status === 'dispatching') {
      target.status = 'cancelled';
      target.finishedAt = at;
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
    if (target && target.status === 'dispatching') target.status = 'pending';
    state.dispatch = null;
  }
  return { ok: true, paused: state.paused };
}

// ---------------------------------------------------------------------------
// Agent lifecycle, driven by Kiro's hooks
// ---------------------------------------------------------------------------

/** UserPromptSubmit: a turn is starting. */
function markPromptSubmitted(state, { sessionId = null, prompt = null, at = Date.now() } = {}) {
  state.agent.busy = true;
  state.agent.lastPromptAt = at;
  if (sessionId) state.agent.sessionId = sessionId;
  if (typeof prompt === 'string') state.agent.lastPromptPreview = prompt.slice(0, 120);
  return { ok: true, busy: true };
}

/**
 * Put the next pending task into the hand-off slot.
 *
 * Refuses while paused, while something is already active, or while a hand-off
 * is outstanding, so a double-fired hook cannot dispatch twice.
 */
function promoteNext(state, { at = Date.now(), sessionId = null, force = false } = {}) {
  if (state.paused && !force) return { ok: false, reason: 'paused' };
  if (state.dispatch) return { ok: false, reason: 'dispatch_in_flight' };
  const active = activeTask(state);
  if (active) return { ok: false, reason: 'task_active', task: active };

  const next = pendingTasks(state)[0];
  if (!next) return { ok: false, reason: 'queue_empty' };

  next.status = 'dispatching';
  next.attempts = (next.attempts || 0) + 1;
  state.dispatch = {
    taskId: next.id,
    text: next.text,
    requestedAt: at,
    sessionId: sessionId || state.agent.sessionId || null,
  };
  return { ok: true, task: next, dispatch: state.dispatch };
}

/**
 * Stop: the turn ended (normally, or because the user aborted it).
 *
 * Completes whatever was running, recovers anything the extension never picked
 * up, then promotes the next task.
 */
function markTurnEnded(state, { sessionId = null, at = Date.now(), userDecision = null } = {}) {
  state.agent.busy = false;
  state.agent.lastStopAt = at;
  if (sessionId) state.agent.sessionId = sessionId;
  if (userDecision !== null && userDecision !== undefined) state.agent.lastUserDecision = userDecision;

  const completed = [];
  const recovered = [];
  for (const t of state.tasks) {
    if (t.status === 'running') {
      t.status = 'done';
      t.finishedAt = at;
      completed.push(t);
    } else if (t.status === 'dispatching') {
      // Never confirmed by the extension, so it never actually ran.
      t.status = 'pending';
      recovered.push(t);
    }
  }
  if (state.dispatch) {
    const target = findTask(state, state.dispatch.taskId);
    if (!target || target.status !== 'dispatching') state.dispatch = null;
    else state.dispatch = null; // re-promoted below, with a fresh timestamp
  }

  pruneHistory(state);
  const promotion = promoteNext(state, { at, sessionId });
  return { ok: true, completed, recovered, promotion };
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
  return { ok: true, dispatch: state.dispatch };
}

/** The extension handed the prompt to the chat. */
function confirmDispatch(state, { taskId, at = Date.now() } = {}) {
  const task = findTask(state, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.status !== 'dispatching') return { ok: false, reason: 'not_dispatching', task };
  task.status = 'running';
  task.startedAt = at;
  state.dispatch = null;
  state.agent.busy = true; // optimistic; the UserPromptSubmit hook agrees shortly
  return { ok: true, task };
}

/** The extension could not hand it over. Put it back at the head of the queue. */
function failDispatch(state, { taskId, error = null, at = Date.now(), retry = true } = {}) {
  const task = findTask(state, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (state.dispatch && state.dispatch.taskId === taskId) state.dispatch = null;
  task.status = retry ? 'pending' : 'failed';
  task.lastError = error ? String(error).slice(0, 300) : null;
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
  if (task && task.status === 'dispatching') task.status = 'pending';
  state.dispatch = null;
  return { ok: true, age, task };
}

function stats(state) {
  const counts = { pending: 0, dispatching: 0, running: 0, done: 0, cancelled: 0, failed: 0 };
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
  newId,
  pendingTasks,
  activeTask,
  findTask,
  pruneHistory,
  addTask,
  removeTask,
  moveTask,
  clearPending,
  setPaused,
  markPromptSubmitted,
  promoteNext,
  markTurnEnded,
  claimDispatch,
  confirmDispatch,
  failDispatch,
  reapStaleDispatch,
  stats,
};
