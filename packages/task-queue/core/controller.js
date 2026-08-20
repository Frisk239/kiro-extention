'use strict';
/**
 * Dispatch Controller -- "who may dispatch, who holds the claim, how the
 * outcome is written back", in one place.
 *
 * Extracted from the extension so the dispatch decision can be tested against
 * a fake Prompt Dispatcher Adapter without VS Code: every branch (success,
 * explicit failure, unknown outcome, claim contention, restart recovery) is
 * exercised headlessly.
 *
 * Responsibilities, all through the Queue Lifecycle Module and the State Store
 * Module:
 *
 *   - promote the next task when the agent is idle and autoStart is on;
 *   - reap stale hand-offs and awaiting_start tasks past their window;
 *   - recover submits that were started but never resolved (the owning window
 *     died mid-call) into delivery_unknown -- never silently resend;
 *   - claim the hand-off under the store lock (one window wins);
 *   - persist "about to call Kiro" before calling the dispatcher;
 *   - write back the outcome: resolved -> awaiting_start, typed failure ->
 *     pending (retryable), unknown -> delivery_unknown.
 *
 * It has no UI: notifications and repaints belong to the presenter, which
 * reads the returned action. It has no idea what a Tree View or a status bar
 * is.
 */

function createDispatchController({ store, queue, dispatcher, owner, config = {} }) {
  const cfg = {
    enabled: config.enabled !== false,
    autoStart: config.autoStart !== false,
    staleDispatchSeconds: Number(config.staleDispatchSeconds) || 120,
    awaitingStartSeconds: Number(config.awaitingStartSeconds) || 120,
    dispatchMode: config.dispatchMode || 'chatInput',
    multilineMode: config.multilineMode || 'nodes',
    stateFile: config.stateFile || '',
  };

  let inFlight = false;

  function targetFor(workspaceRoot) {
    return store.resolveTarget({
      workspaceRoot,
      stateFile: cfg.stateFile.trim() || undefined,
    });
  }

  /**
   * One dispatch pass. Returns an action the presenter can react to; never
   * throws (a broken dispatcher is an outcome, not an exception).
   */
  async function tryDispatch({ reason = 'poll', target } = {}) {
    if (inFlight) return { action: 'busy' };
    if (!cfg.enabled) return { action: 'disabled' };
    if (!target) return { action: 'no_workspace' };

    let state = store.readState(target.statePath, target.workspaceRoot);
    if (state.paused) return { action: 'paused' };
    if (state.agent.busy) return { action: 'agent_busy' };

    // Recovery pass, on every poll -- not only when a hand-off is parked, or
    // an awaiting_start task would never time out into delivery_unknown.
    store.update(target, (s) => {
      const a = queue.reapStaleDispatch(s, { at: Date.now(), staleMs: cfg.staleDispatchSeconds * 1000 });
      const b = queue.reapAwaitingStart(s, { at: Date.now(), timeoutMs: cfg.awaitingStartSeconds * 1000 });
      const c = queue.recoverOrphanedSubmits(s, { at: Date.now(), staleMs: cfg.staleDispatchSeconds * 1000 });
      if (!a.ok && !b.ok && !c.ok) return { ok: false, skipWrite: true };
      return { ok: true };
    });
    state = store.readState(target.statePath, target.workspaceRoot);
    if (state.agent.busy) return { action: 'agent_busy' };

    // Nothing parked? Promote here, so "queue something while idle" starts it
    // without waiting for a turn to end. delivery_unknown tasks do not block:
    // they are "needs attention", not in flight.
    if (!state.dispatch) {
      if (!cfg.autoStart) return { action: 'no_dispatch' };
      if (!queue.pendingTasks(state).length) return { action: 'empty' };
      if (queue.inflightTask(state)) return { action: 'active' };
      const promoted = store.update(target, (s) =>
        queue.promoteNext(s, { at: Date.now(), workspaceRoot: target.workspaceRoot }));
      state = promoted.state;
      if (!promoted.result.ok) return { action: 'promote_refused', reason: promoted.result.reason };
    }

    const claim = store.update(target, (s) => {
      if (!s.dispatch) return { ok: false, reason: 'no_dispatch' };
      return queue.claimDispatch(s, { owner });
    });
    if (!claim.result.ok) {
      return {
        action: 'claim_refused',
        reason: claim.result.reason,
        heldBy: claim.result.heldBy || null,
      };
    }

    const { taskId, attemptId, text, sessionId } = claim.result.dispatch;
    inFlight = true;
    try {
      // Delivery semantics: persist "about to call Kiro" BEFORE the call, so a
      // crash between here and the resolve leaves the attempt identifiable as
      // started-but-unresolved rather than unsubmitted.
      store.update(target, (s) => queue.recordSubmitStarted(s, { taskId, attemptId }));
      const receipt = await dispatcher.submit({
        text,
        sessionId,
        mode: cfg.dispatchMode,
        multilineMode: cfg.multilineMode,
      });
      store.update(target, (s) => queue.recordSubmitResolved(s, { taskId, attemptId }));
      return { action: 'dispatched', taskId, via: receipt.via };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (err && (err.unknown === true || err.code === 'unknown_delivery')) {
        // The command may have been delivered; never resend automatically.
        store.update(target, (s) => queue.markSubmitUnknown(s, { taskId, attemptId, reason: message }));
        return { action: 'delivery_unknown', taskId, error: message };
      }
      store.update(target, (s) => queue.failSubmit(s, { taskId, attemptId, error: message, retry: true }));
      return { action: 'failed', taskId, error: message, code: err.code || null };
    } finally {
      inFlight = false;
    }
  }

  return {
    tryDispatch,
    get inFlight() {
      return inFlight;
    },
    targetFor,
  };
}

module.exports = { createDispatchController };
