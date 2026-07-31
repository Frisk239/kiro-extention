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
 *
 * Usage (humans):
 *   queue-cli.mjs add "fix the flaky test"   [--front]
 *   queue-cli.mjs list [--json]
 *   queue-cli.mjs status [--brief] [--json]
 *   queue-cli.mjs remove <taskId>
 *   queue-cli.mjs clear | pause | resume | next
 *   queue-cli.mjs where
 *   queue-cli.mjs --selftest
 */

import { createRequire } from 'node:module';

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
        console.log(JSON.stringify({ ...queue.stats(state), statePath: target.statePath, tasks: state.tasks }, null, 2));
      } else {
        console.log(renderStatus(state, { brief: has('--brief') }));
      }
      return 0;
    }

    default: {
      console.error(`Unknown command: ${command}`);
      console.error('Try: add | list | status | remove | clear | pause | resume | next | where');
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

  queue.confirmDispatch(state, { taskId: state.dispatch.taskId });
  assert(state.dispatch === null, 'confirming clears the hand-off slot');
  assert(queue.activeTask(state).status === 'running', 'confirmed task is running');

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
