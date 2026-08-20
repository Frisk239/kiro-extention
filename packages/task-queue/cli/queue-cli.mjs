#!/usr/bin/env node
/**
 * The hook side of the task queue.
 *
 * Kiro's command hooks are plain child processes, so they cannot call VS Code
 * commands and therefore cannot submit a prompt. What they *can* do is observe
 * turn boundaries with perfect timing. So the division of labour is:
 *
 *   this CLI          watches turn boundaries, decides which task goes next,
 *                     and parks it in `state.dispatch`
 *   the extension     sees `state.dispatch` appear and does the actual submit
 *
 * Usage (hooks):
 *   queue-cli.mjs on-prompt-submit     < UserPromptSubmit payload on stdin
 *   queue-cli.mjs on-stop              < Stop payload on stdin
 *   queue-cli.mjs on-session-start     < SessionStart payload on stdin
 *   Add --trace <file> to any hook command to append the raw payload (prompt
 *   truncated) as JSONL -- used by the compatibility work to record what a real
 *   Kiro really sends.
 *
 * Usage (humans):
 *   queue-cli.mjs add "fix the flaky test"   [--front]
 *   queue-cli.mjs list [--json]
 *   queue-cli.mjs status [--brief] [--json]
 *   queue-cli.mjs doctor                     diagnose why the queue is stuck
 *   queue-cli.mjs retry <taskId>             resend a delivery_unknown task
 *   queue-cli.mjs dismiss <taskId>           cancel a delivery_unknown task
 *   queue-cli.mjs remove <taskId>
 *   queue-cli.mjs clear | pause | resume | next
 *   queue-cli.mjs where
 *   queue-cli.mjs --selftest
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const store = require('../core/store.js');
const queue = require('../core/queue.js');

const argv = process.argv.slice(2);
const command = argv.find((a) => !a.startsWith('-')) || 'status';
const has = (flag) => argv.includes(flag);
const optValue = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1] ?? null;
};

/**
 * TQ-0 observation aid: `--trace <file>` makes a hook command append one JSONL
 * line about the raw payload Kiro delivered, so the payload shape and the event
 * order can be recorded from a real Kiro without changing any queue behaviour.
 * The prompt is truncated: the shape is the point, and prompts can be private.
 * A trace write must never break the hook, so all failures are swallowed.
 */
function appendTrace(traceFile, entry) {
  try {
    fs.appendFileSync(traceFile, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    /* observation must never fail a hook */
  }
}

/** Read a hook payload from stdin. Never hangs: no stdin means no payload. */
function readStdin(timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => { clearTimeout(timer); done(); });
    process.stdin.on('error', () => { clearTimeout(timer); done(); });
  });
}

function parsePayload(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function targetFor(payload = {}) {
  return store.resolveTarget({
    workspaceRoot: optValue('--workspace') || undefined,
    cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
    stateFile: optValue('--state-file') || undefined,
  });
}

function short(id) {
  return String(id || '').slice(-6);
}

function renderStatus(state, { brief = false } = {}) {
  const s = queue.stats(state);
  const pending = queue.pendingTasks(state);
  const lines = [];
  const flags = [s.paused ? 'paused' : 'active', s.busy ? 'agent busy' : 'agent idle'];
  lines.push(`Task queue: ${pending.length} pending (${flags.join(', ')})`);
  if (s.active) lines.push(`  now: [${s.active.status}] ${s.active.label}`);
  if (brief) {
    if (pending.length) lines.push(`  next: ${pending[0].label}`);
    return lines.join('\n');
  }
  pending.forEach((t, i) => {
    lines.push(`  ${String(i + 1).padStart(2)}. ${short(t.id)}  ${t.label}`);
  });
  const finished = state.tasks.filter((t) => ['done', 'cancelled', 'failed'].includes(t.status)).slice(-5);
  if (finished.length) {
    lines.push('  recent:');
    for (const t of finished) lines.push(`    [${t.status}] ${t.label}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------

async function main() {
  if (has('--selftest')) return selftest();

  const needsStdin = ['on-prompt-submit', 'on-stop', 'on-session-start'].includes(command);
  const payload = needsStdin ? parsePayload(await readStdin()) : {};
  const target = targetFor(payload);
  const now = Date.now();

  if (needsStdin) {
    const traceFile = optValue('--trace');
    if (traceFile) {
      appendTrace(traceFile, {
        at: new Date(now).toISOString(),
        command,
        session_id: payload.session_id ?? null,
        hook_event_name: payload.hook_event_name ?? null,
        cwd: payload.cwd ?? null,
        user_decision: payload.user_decision ?? null,
        has_prompt: typeof payload.prompt === 'string',
        prompt_preview:
          typeof payload.prompt === 'string' ? payload.prompt.slice(0, 200) : null,
        raw_keys: Object.keys(payload).sort(),
      });
    }
  }

  switch (command) {
    case 'where': {
      console.log(`workspaceRoot : ${target.workspaceRoot}`);
      console.log(`stateFile     : ${target.statePath}`);
      console.log(`cwd           : ${process.cwd()}`);
      return 0;
    }

    case 'on-prompt-submit': {
      // Stdout of a UserPromptSubmit hook is injected into the agent's context,
      // so this branch stays completely silent.
      store.update(target, (state) =>
        queue.markPromptSubmitted(state, {
          sessionId: payload.session_id || null,
          prompt: typeof payload.prompt === 'string' ? payload.prompt : null,
          at: now,
        }),
      );
      return 0;
    }

    case 'on-stop': {
      const { state, result } = store.update(target, (s) => {
        queue.reapStaleDispatch(s, { at: now, staleMs: 120_000 });
        queue.reapAwaitingStart(s, { at: now, timeoutMs: 120_000 });
        return queue.markTurnEnded(s, {
          sessionId: payload.session_id || null,
          userDecision: payload.user_decision,
          at: now,
        });
      });
      if (has('--json')) {
        console.log(JSON.stringify({
          completed: result.completed?.map((t) => t.id) ?? [],
          recovered: result.recovered?.map((t) => t.id) ?? [],
          unknown: result.unknown?.map((t) => t.id) ?? [],
          promoted: result.promotion?.ok ? result.promotion.task.id : null,
          promotionReason: result.promotion?.ok ? 'promoted' : result.promotion?.reason,
          pending: queue.pendingTasks(state).length,
        }));
      } else if (result.promotion?.ok) {
        console.log(`task-queue: next up -> ${result.promotion.task.label}`);
      }
      return 0;
    }

    case 'on-session-start': {
      // Stdout here *does* reach the agent, which is the point: a fresh session
      // should know work is waiting.
      const state = store.readState(target.statePath, target.workspaceRoot);
      const pending = queue.pendingTasks(state);
      if (pending.length) console.log(renderStatus(state, { brief: true }));
      return 0;
    }

    case 'add': {
      const positional = argv.filter((a) => !a.startsWith('-'));
      const text = positional.slice(1).join(' ') || optValue('--text') || '';
      if (!text.trim()) {
        console.error('add: nothing to queue. Pass the prompt as arguments or --text "...".');
        return 1;
      }
      const { state, result } = store.update(target, (s) =>
        queue.addTask(s, { text, source: 'cli', front: has('--front'), at: now }),
      );
      if (!result.ok) {
        console.error(`add: refused (${result.reason})`);
        return 1;
      }
      console.log(`queued #${result.task.seq} ${short(result.task.id)} — ${queue.pendingTasks(state).length} pending`);
      return 0;
    }

    case 'remove': {
      const positional = argv.filter((a) => !a.startsWith('-'));
      const wanted = positional[1];
      if (!wanted) {
        console.error('remove: pass a task id (full or the short suffix shown by `list`).');
        return 1;
      }
      const { result } = store.update(target, (s) => {
        const match = s.tasks.find((t) => t.id === wanted || t.id.endsWith(wanted));
        if (!match) return { ok: false, reason: 'not_found', skipWrite: true };
        return queue.removeTask(s, match.id, { at: now });
      });
      if (!result.ok) {
        console.error(`remove: ${result.reason}`);
        return 1;
      }
      console.log(`removed ${short(result.task.id)}`);
      return 0;
    }

    case 'clear': {
      const { result } = store.update(target, (s) => queue.clearPending(s, { at: now }));
      console.log(`cleared ${result.cancelled} task(s)`);
      return 0;
    }

    case 'pause':
    case 'resume': {
      const { result } = store.update(target, (s) => queue.setPaused(s, command === 'pause'));
      console.log(result.paused ? 'queue paused' : 'queue resumed');
      return 0;
    }

    case 'next': {
      const { state, result } = store.update(target, (s) => queue.promoteNext(s, { at: now, force: has('--force') }));
      if (!result.ok) {
        console.log(`nothing promoted (${result.reason})`);
        return 0;
      }
      console.log(`promoted ${short(result.task.id)} — ${result.task.label}`);
      if (has('--json')) console.log(JSON.stringify(state.dispatch));
      return 0;
    }

    case 'list':
    case 'status': {
      const state = store.readState(target.statePath, target.workspaceRoot);
      if (has('--json')) {
        const s = queue.stats(state);
        const awaiting = state.tasks.filter((t) => t.status === 'awaiting_start');
        const unknown = state.tasks.filter((t) => t.status === 'delivery_unknown');
        console.log(JSON.stringify({
          version: state.version,
          // v1-compatible top-level fields (counts.pending etc. below).
          pending: s.pending,
          paused: s.paused,
          busy: s.busy,
          hasDispatch: s.hasDispatch,
          active: s.active
            ? {
                id: s.active.id,
                status: s.active.status,
                label: s.active.label,
                intent: s.active.attempt?.intent ?? null,
                attemptId: s.active.attempt?.id ?? null,
                sessionId: s.active.attempt?.sessionId ?? null,
                submittedWhileBusy: s.active.attempt?.submittedWhileBusy ?? null,
                submittedAt: s.active.attempt?.submitResolvedAt ?? null,
                startObservedAt: s.active.attempt?.startObservedAt ?? null,
                lastError: s.active.attempt?.lastError ?? null,
              }
            : null,
          scope: {
            workspaceRoot: target.workspaceRoot,
            statePath: target.statePath,
            shared: true,
            note: 'one queue per workspace, shared by every chat tab',
          },
          agent: {
            busy: s.busy,
            sessionId: state.agent.sessionId,
            lastPromptAt: state.agent.lastPromptAt,
            lastStopAt: state.agent.lastStopAt,
          },
          counts: s.counts,
          dispatch: state.dispatch
            ? {
                taskId: state.dispatch.taskId,
                attemptId: state.dispatch.attemptId,
                claimedBy: state.dispatch.claimedBy,
                claimedAt: state.dispatch.claimedAt,
                requestedAt: state.dispatch.requestedAt,
              }
            : null,
          awaiting_start: awaiting.map((t) => ({
            id: t.id,
            label: t.label,
            submittedAt: t.attempt?.submitResolvedAt ?? null,
          })),
          delivery_unknown: unknown.map((t) => ({
            id: t.id,
            label: t.label,
            reason: t.attempt?.unknownReason ?? null,
            suggested: [`retry ${t.id}`, `dismiss ${t.id}`],
          })),
          tasks: state.tasks,
        }, null, 2));
      } else {
        console.log(renderStatus(state, { brief: has('--brief') }));
      }
      return 0;
    }

    case 'doctor': {
      const problems = [];
      const notes = [];
      notes.push(`scope      : ${target.workspaceRoot}`);
      notes.push(`state file : ${target.statePath}`);
      if (fs.existsSync(target.statePath)) {
        try {
          JSON.parse(fs.readFileSync(target.statePath, 'utf8'));
          notes.push('state file : readable');
        } catch {
          problems.push('state file exists but is not readable JSON. The queue will start over empty; the file was NOT deleted.');
        }
      } else {
        notes.push('state file : none yet (nothing has queued here)');
      }

      const state = store.readState(target.statePath, target.workspaceRoot);
      notes.push(`state v${state.version}, ${state.tasks.length} task(s) on record`);

      const s = queue.stats(state);
      if (s.busy && !s.active) {
        problems.push(
          'agent is marked busy but no queue task is active — a Stop hook probably never fired (Kiro was killed mid-turn?).\n' +
          '  Fix: run the "Kiro Queue: Force Agent State to Idle" command, or just wait for the next turn to end.',
        );
      }
      const unknown = state.tasks.filter((t) => t.status === 'delivery_unknown');
      for (const t of unknown) {
        problems.push(`delivery outcome unknown for "${t.label}" (${t.attempt?.unknownReason ?? 'no reason'}).\n  It is never resent automatically. Retry it:  queue-cli.mjs retry ${t.id}   or dismiss it:  queue-cli.mjs dismiss ${t.id}`);
      }
      const awaiting = state.tasks.filter((t) => t.status === 'awaiting_start');
      if (awaiting.length) {
        notes.push(`${awaiting.length} task(s) submitted and waiting for their prompt to start; they move to "needs attention" after ${Math.round((Number(process.env.KIRO_QUEUE_AWAIT_MS) || 120000) / 1000)}s.`);
      }
      const staleLock = `${target.statePath}.lock`;
      if (fs.existsSync(staleLock)) {
        notes.push(`lock dir present: ${staleLock} (auto-broken after ${store.LOCK_STALE_MS}ms if stale)`);
      }

      // Are the turn-boundary hooks wired for this workspace?
      const hookFile = path.join(target.workspaceRoot, '.kiro', 'hooks', 'task-queue.json');
      let hooks = new Set();
      try {
        const parsed = JSON.parse(fs.readFileSync(hookFile, 'utf8'));
        hooks = new Set((parsed.hooks || []).filter((h) => h.enabled !== false).map((h) => h.trigger));
      } catch {
        hooks = new Set();
      }
      if (hooks.has('Stop') && hooks.has('UserPromptSubmit')) {
        notes.push(`hooks      : wired (${hookFile})`);
      } else if (hooks.size === 0) {
        problems.push(`no task-queue hooks in this workspace (${hookFile}).\n  Without UserPromptSubmit+Stop hooks the queue can never advance. Fix: node install.mjs --hook "${target.workspaceRoot}"`);
      } else {
        problems.push(`hooks are partially wired (missing ${['Stop', 'UserPromptSubmit'].filter((t) => !hooks.has(t)).join(', ')}). Re-run: node install.mjs --hook "${target.workspaceRoot}"`);
      }

      console.log(notes.join('\n'));
      if (problems.length) {
        console.log(`\n${problems.length} problem(s):\n`);
        problems.forEach((p, i) => console.log(`  ${i + 1}. ${p}\n`));
        return 1;
      }
      console.log('\nNo problems found.');
      return 0;
    }

    case 'retry': {
      const positional = argv.filter((a) => !a.startsWith('-'));
      const wanted = positional[1];
      if (!wanted) {
        console.error('retry: pass a task id.');
        return 1;
      }
      const { result } = store.update(target, (s) => {
        const match = s.tasks.find((t) => t.id === wanted || t.id.endsWith(wanted));
        if (!match) return { ok: false, reason: 'not_found', skipWrite: true };
        return queue.retryDeliveryUnknown(s, { taskId: match.id, at: now });
      });
      if (!result.ok) {
        console.error(`retry: ${result.reason}`);
        return 1;
      }
      console.log(`retried ${short(result.task.id)} — it goes next time the queue advances`);
      return 0;
    }

    case 'dismiss': {
      const positional = argv.filter((a) => !a.startsWith('-'));
      const wanted = positional[1];
      if (!wanted) {
        console.error('dismiss: pass a task id.');
        return 1;
      }
      const { result } = store.update(target, (s) => {
        const match = s.tasks.find((t) => t.id === wanted || t.id.endsWith(wanted));
        if (!match) return { ok: false, reason: 'not_found', skipWrite: true };
        return queue.dismissDeliveryUnknown(s, { taskId: match.id, at: now });
      });
      if (!result.ok) {
        console.error(`dismiss: ${result.reason}`);
        return 1;
      }
      console.log(`dismissed ${short(result.task.id)}`);
      return 0;
    }

    default: {
      console.error(`Unknown command: ${command}`);
      console.error('Try: add | list | status | doctor | retry | dismiss | remove | clear | pause | resume | next | where');
      return 1;
    }
  }
}

// ---------------------------------------------------------------------------

function selftest() {
  const assert = (cond, label) => {
    if (!cond) throw new Error(`selftest failed: ${label}`);
    console.log(`  ok  ${label}`);
  };
  const state = store.emptyState('/tmp/ws');
  queue.addTask(state, { text: 'first' });
  queue.addTask(state, { text: 'second' });
  assert(queue.pendingTasks(state).length === 2, 'two tasks queued');

  queue.markPromptSubmitted(state, { sessionId: 's1', prompt: 'manual work' });
  assert(state.agent.busy === true, 'prompt submit marks agent busy');

  const ended = queue.markTurnEnded(state, { sessionId: 's1' });
  assert(state.agent.busy === false, 'turn end marks agent idle');
  assert(ended.promotion.ok && ended.promotion.task.text === 'first', 'turn end promotes the head of the queue');
  assert(state.dispatch && state.dispatch.text === 'first', 'hand-off slot carries the text');

  queue.recordSubmitResolved(state, { taskId: state.dispatch.taskId });
  assert(state.dispatch === null, 'resolving clears the hand-off slot');
  assert(queue.activeTask(state).status === 'awaiting_start', 'resolved task waits for its own prompt');

  queue.markPromptSubmitted(state, { sessionId: 's1', prompt: 'first' });
  assert(queue.activeTask(state).status === 'running', 'the matching prompt start makes it running');

  const ended2 = queue.markTurnEnded(state, { sessionId: 's1' });
  assert(ended2.completed.length === 1, 'the running task completes on the next turn end');
  assert(ended2.promotion.ok && ended2.promotion.task.text === 'second', 'and the next task is promoted');

  console.log('\nselftest passed');
  return 0;
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((err) => {
    // A broken hook must never wedge the IDE, so report and exit clean unless
    // this was an interactive command.
    console.error(`task-queue cli error: ${err?.stack || err}`);
    const isHook = ['on-prompt-submit', 'on-stop', 'on-session-start'].includes(command);
    process.exit(isHook ? 0 : 1);
  });
