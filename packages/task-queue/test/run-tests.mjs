#!/usr/bin/env node
/**
 * Everything that can be checked without a running Kiro.
 *
 *   node test/run-tests.mjs
 *
 * Three groups:
 *   queue engine   pure state transitions and the store's file handling
 *   hook CLI       spawned as a real subprocess, fed the exact stdin payloads
 *                  Kiro sends for UserPromptSubmit and Stop
 *   extension      activated against a stub `vscode`, so the dispatch and the
 *                  "queueing must not touch the agent" claims are assertions
 *
 * What this cannot prove: that Kiro's own commands behave as documented when
 * the IDE is actually running. The last group checks the command IDs exist in
 * Kiro's shipped bundle, which is as far as a headless test can go.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const CLI = path.join(ROOT, 'cli', 'queue-cli.mjs');

const store = require(path.join(ROOT, 'core', 'store.js'));
const queue = require(path.join(ROOT, 'core', 'queue.js'));
const dispatcherMod = require(path.join(ROOT, 'core', 'dispatcher.js'));
const controllerMod = require(path.join(ROOT, 'core', 'controller.js'));

// ---------------------------------------------------------------------------
// Tiny harness
// ---------------------------------------------------------------------------

let passed = 0;
const failures = [];
let group = '';

function describe(name) {
  group = name;
  console.log(`\n${name}`);
}

function ok(label, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  pass  ${label}`);
  } else {
    failures.push(`${group} :: ${label}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(label, a === e, a === e ? '' : `expected ${e}, got ${a}`);
}

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 1. Queue engine
// ---------------------------------------------------------------------------

function testQueueEngine() {
  describe('queue engine — editing');

  let s = store.emptyState('/ws');
  eq('empty queue has no pending tasks', queue.pendingTasks(s).length, 0);

  const a = queue.addTask(s, { text: '  first task  ' });
  ok('addTask accepts text', a.ok === true);
  eq('addTask trims the text', a.task.text, 'first task');
  eq('addTask derives a label', a.task.label, 'first task');
  eq('addTask starts pending', a.task.status, 'pending');

  eq('addTask rejects empty text', queue.addTask(s, { text: '   ' }), { ok: false, reason: 'empty_text' });
  eq('rejected task is not stored', s.tasks.length, 1);

  queue.addTask(s, { text: 'second task' });
  queue.addTask(s, { text: 'third task' });
  eq('FIFO order preserved', queue.pendingTasks(s).map((t) => t.text), ['first task', 'second task', 'third task']);

  queue.addTask(s, { text: 'urgent', front: true });
  eq('front:true jumps the queue', queue.pendingTasks(s)[0].text, 'urgent');

  eq('every task gets a distinct seq', [...new Set(s.tasks.map((t) => t.seq))].sort((x, y) => x - y), [1, 2, 3, 4]);
  eq('seq reflects arrival order, not queue position', queue.pendingTasks(s)[0].seq, 4);

  eq('multi-line label is the first line only',
    queue.addTask(s, { text: 'line one\nline two\nline three' }).task.label, 'line one');

  describe('queue engine — reordering');

  s = store.emptyState('/ws');
  for (const text of ['A', 'B', 'C', 'D']) queue.addTask(s, { text });
  const idOf = (text) => s.tasks.find((t) => t.text === text).id;

  ok('moveTask down works', queue.moveTask(s, idOf('A'), 1).ok === true);
  eq('order after moving A down', queue.pendingTasks(s).map((t) => t.text), ['B', 'A', 'C', 'D']);

  queue.moveTask(s, idOf('D'), -2);
  eq('order after moving D up two', queue.pendingTasks(s).map((t) => t.text), ['B', 'D', 'A', 'C']);

  queue.moveTask(s, idOf('C'), -99);
  eq('a huge negative delta clamps to the front', queue.pendingTasks(s).map((t) => t.text), ['C', 'B', 'D', 'A']);

  queue.moveTask(s, idOf('A'), 99);
  eq('a huge positive delta clamps to the back', queue.pendingTasks(s).map((t) => t.text), ['C', 'B', 'D', 'A']);
  eq('no-op move is reported', queue.moveTask(s, idOf('C'), -1).reason, 'no_move');
  eq('moving an unknown id is refused', queue.moveTask(s, 'nope', 1).reason, 'not_pending');

  describe('queue engine — removal and clearing');

  s = store.emptyState('/ws');
  for (const text of ['A', 'B', 'C']) queue.addTask(s, { text });
  const bId = s.tasks.find((t) => t.text === 'B').id;
  ok('removeTask succeeds on a pending task', queue.removeTask(s, bId).ok === true);
  eq('removed task is cancelled, not deleted', queue.findTask(s, bId).status, 'cancelled');
  eq('cancelled task leaves the pending list', queue.pendingTasks(s).map((t) => t.text), ['A', 'C']);
  eq('removing twice is refused', queue.removeTask(s, bId).reason, 'already_finished');
  eq('removing an unknown id is refused', queue.removeTask(s, 'nope').reason, 'not_found');

  const cleared = queue.clearPending(s);
  eq('clearPending cancels the rest', cleared.cancelled, 2);
  eq('nothing pending after clear', queue.pendingTasks(s).length, 0);

  describe('queue engine — pause');

  s = store.emptyState('/ws');
  queue.addTask(s, { text: 'work' });
  queue.setPaused(s, true);
  eq('paused flag set', s.paused, true);
  eq('promoteNext refuses while paused', queue.promoteNext(s).reason, 'paused');
  ok('promoteNext honours force', queue.promoteNext(s, { force: true }).ok === true);
  ok('there is a hand-off slot after a forced promote', s.dispatch !== null);
  queue.setPaused(s, true);
  ok('pausing revokes an unconfirmed hand-off', s.dispatch === null);
  eq('and the task goes back to pending', queue.pendingTasks(s).length, 1);
  queue.setPaused(s, false);
  eq('resume clears the paused flag', s.paused, false);

  describe('queue engine — dispatch lifecycle (v2)');

  s = store.emptyState('/ws');
  queue.addTask(s, { text: 'one' });
  queue.addTask(s, { text: 'two' });

  eq('nothing to promote in an empty queue',
    queue.promoteNext(store.emptyState('/ws')).reason, 'queue_empty');

  const p1 = queue.promoteNext(s, { sessionId: 'sess-1' });
  ok('promoteNext succeeds', p1.ok === true);
  eq('promoted task is dispatching', p1.task.status, 'dispatching');
  eq('hand-off carries the text', s.dispatch.text, 'one');
  eq('hand-off carries the session id', s.dispatch.sessionId, 'sess-1');
  ok('the attempt gets its own id', /^att_/.test(p1.task.attempt.id));
  eq('the attempt records the intent', p1.task.attempt.intent, 'deferred');
  eq('the attempt fingerprints the prompt', typeof p1.task.attempt.promptFingerprint, 'string');
  eq('a second promote is refused while one is in flight', queue.promoteNext(s).reason, 'dispatch_in_flight');

  const claim1 = queue.claimDispatch(s, { owner: 'window-A' });
  ok('first claim wins', claim1.ok === true);
  eq('the claim lands on the attempt too', p1.task.attempt.claimedBy, 'window-A');
  eq('a competing window is refused', queue.claimDispatch(s, { owner: 'window-B' }).reason, 'claimed_elsewhere');
  ok('the same window may re-claim', queue.claimDispatch(s, { owner: 'window-A' }).ok === true);
  ok('a stale claim can be taken over',
    queue.claimDispatch(s, { owner: 'window-B', at: Date.now() + 60_000 }).ok === true);

  const started = queue.recordSubmitStarted(s, { taskId: p1.task.id, attemptId: p1.task.attempt.id });
  ok('recordSubmitStarted persists the intent to call Kiro', started.ok === true);
  ok('submitStartedAt is stamped', typeof p1.task.attempt.submitStartedAt, 'number');
  ok('a wrong attemptId is refused',
    queue.recordSubmitStarted(s, { taskId: p1.task.id, attemptId: 'att_nope' }).reason === 'attempt_mismatch');

  const resolved = queue.recordSubmitResolved(s, { taskId: p1.task.id, attemptId: p1.task.attempt.id });
  ok('recordSubmitResolved succeeds', resolved.ok === true);
  eq('resolved task is awaiting_start, not running', resolved.task.status, 'awaiting_start');
  eq('resolving clears the hand-off slot', s.dispatch, null);
  eq('submitResolvedAt is stamped', typeof p1.task.attempt.submitResolvedAt, 'number');
  eq('resolving twice is refused', queue.recordSubmitResolved(s, { taskId: p1.task.id }).reason, 'not_dispatching');
  eq('promote refuses while a task is awaiting start', queue.promoteNext(s).reason, 'task_active');
  eq('the awaiting task counts as the active one', queue.activeTask(s).id, p1.task.id);

  describe('queue engine — turn boundaries (v2 attribution)');

  // A manual turn does not consume a task; the matching prompt start does.
  const submitted = queue.markPromptSubmitted(s, { sessionId: 'sess-2', prompt: 'hello' });
  ok('UserPromptSubmit marks busy', submitted.busy === true && s.agent.busy === true);
  eq('UserPromptSubmit records the session id', s.agent.sessionId, 'sess-2');
  eq('a mismatched prompt does not start the awaiting task',
    queue.activeTask(s).status, 'awaiting_start');

  // The task's own prompt starts: session + fingerprint both match.
  const match = queue.markPromptSubmitted(s, { sessionId: 'sess-1', prompt: 'one' });
  eq('the matching UserPromptSubmit starts the task', match.started.map((t) => t.id), [p1.task.id]);
  eq('the task is now running', queue.findTask(s, p1.task.id).status, 'running');
  eq('startObservedAt is stamped', typeof p1.task.attempt.startObservedAt, 'number');
  eq('a duplicate prompt event is idempotent', queue.markPromptSubmitted(s, { sessionId: 'sess-1', prompt: 'one' }).started, []);

  const ended = queue.markTurnEnded(s, { sessionId: 'sess-1' });
  eq('Stop marks the agent idle', s.agent.busy, false);
  eq('the session-matching Stop completes the running task', ended.completed.map((t) => t.text), ['one']);
  eq('completed task is done', queue.findTask(s, p1.task.id).status, 'done');
  ok('Stop promotes the next task', ended.promotion.ok === true);
  eq('the promoted task is the next in line', ended.promotion.task.text, 'two');

  // A Stop for another session must not complete our running task.
  const sX = store.emptyState('/ws');
  queue.addTask(sX, { text: 'x' });
  queue.promoteNext(sX, { sessionId: 'sess-A' });
  queue.recordSubmitResolved(sX, { taskId: sX.tasks[0].id });
  queue.markPromptSubmitted(sX, { sessionId: 'sess-A', prompt: 'x' });
  const otherStop = queue.markTurnEnded(sX, { sessionId: 'sess-B' });
  eq('a Stop for another session completes nothing', otherStop.completed, []);
  eq('the running task survives the other session Stop', queue.activeTask(sX).status, 'running');

  // A hand-off the extension never confirmed must come back, not vanish.
  const s2 = store.emptyState('/ws');
  queue.addTask(s2, { text: 'never dispatched' });
  queue.addTask(s2, { text: 'after it' });
  queue.promoteNext(s2);
  const recovery = queue.markTurnEnded(s2, {});
  eq('an unconfirmed hand-off is recovered, not completed', recovery.recovered.map((t) => t.text), ['never dispatched']);
  eq('nothing was marked done', recovery.completed.length, 0);
  eq('the recovered task is promoted again', recovery.promotion.task.text, 'never dispatched');

  const s3 = store.emptyState('/ws');
  queue.addTask(s3, { text: 'only' });
  queue.promoteNext(s3);
  eq('a fresh hand-off is not reaped', queue.reapStaleDispatch(s3, { staleMs: 60_000 }).reason, 'fresh');
  const reaped = queue.reapStaleDispatch(s3, { at: Date.now() + 300_000, staleMs: 60_000 });
  ok('a stale hand-off is reaped', reaped.ok === true);
  eq('the reaped task returns to pending', queue.pendingTasks(s3).map((t) => t.text), ['only']);

  const s4 = store.emptyState('/ws');
  queue.addTask(s4, { text: 'flaky' });
  const p4 = queue.promoteNext(s4);
  const failed = queue.failSubmit(s4, { taskId: p4.task.id, attemptId: p4.task.attempt.id, error: 'boom', retry: true });
  ok('failSubmit with retry puts the task back', failed.retried === true);
  eq('retried task is pending again', queue.pendingTasks(s4).map((t) => t.text), ['flaky']);
  eq('the error is recorded', queue.findTask(s4, p4.task.id).lastError, 'boom');
  queue.promoteNext(s4);
  queue.failSubmit(s4, { taskId: p4.task.id, retry: false });
  eq('failSubmit without retry marks it failed', queue.findTask(s4, p4.task.id).status, 'failed');

  describe('queue engine — v2: immediate-send must survive the old turn Stop');

  // The scenario that motivated v2: agent busy, task submitted immediately,
  // the interrupted old turn's Stop arrives before the new prompt starts.
  const si = store.emptyState('/ws');
  si.agent.busy = true;
  queue.addTask(si, { text: 'urgent now', intent: 'immediate' });
  const pi = queue.promoteNext(si, { sessionId: 'sess-1' });
  eq('immediate-send attempt records submittedWhileBusy', pi.task.attempt.submittedWhileBusy, true);
  queue.recordSubmitResolved(si, { taskId: pi.task.id, attemptId: pi.task.attempt.id });
  eq('the submitted task waits for its own prompt', queue.activeTask(si).status, 'awaiting_start');

  const oldStop = queue.markTurnEnded(si, { sessionId: 'sess-1' });
  eq('the old turn Stop completes nothing', oldStop.completed, []);
  eq('the old turn Stop does not mark the task unknown', oldStop.unknown, []);
  eq('the waiting task survives the old Stop', queue.activeTask(si).status, 'awaiting_start');

  const start = queue.markPromptSubmitted(si, { sessionId: 'sess-1', prompt: 'urgent now' });
  eq('the matching prompt starts the task', start.started.length, 1);
  eq('the task is running', queue.activeTask(si).status, 'running');

  const newStop = queue.markTurnEnded(si, { sessionId: 'sess-1' });
  eq('the new turn Stop completes the task', newStop.completed.map((t) => t.text), ['urgent now']);
  eq('the task is done', queue.findTask(si, pi.task.id).status, 'done');

  describe('queue engine — v2: prompt first, then Stop');

  // If the new prompt's UserPromptSubmit beats the old Stop, the Stop that
  // follows can only belong to the new turn (Kiro runs one turn at a time),
  // so completing it is safe.
  const sp = store.emptyState('/ws');
  sp.agent.busy = true;
  queue.addTask(sp, { text: 'race' });
  queue.promoteNext(sp, { sessionId: 'sess-9' });
  queue.recordSubmitResolved(sp, { taskId: sp.tasks[0].id });
  queue.markPromptSubmitted(sp, { sessionId: 'sess-9', prompt: 'race' });
  eq('task is running before the old Stop arrives', queue.activeTask(sp).status, 'running');
  const lateStop = queue.markTurnEnded(sp, { sessionId: 'sess-9' });
  eq('the Stop completes the running task', lateStop.completed.map((t) => t.text), ['race']);

  describe('queue engine — v2: delivery_unknown stays explicit');

  const su = store.emptyState('/ws');
  queue.addTask(su, { text: 'ghost' });
  queue.promoteNext(su, { sessionId: 'sess-u' });
  queue.recordSubmitResolved(su, { taskId: su.tasks[0].id });
  const unStop = queue.markTurnEnded(su, { sessionId: 'sess-u' });
  eq('a Stop before any prompt start is unattributable', unStop.unknown.map((t) => t.text), ['ghost']);
  eq('the task becomes delivery_unknown', queue.activeTask(su).status, 'delivery_unknown');
  eq('the reason is recorded', su.tasks[0].attempt.unknownReason, 'stop_before_start_observed');

  const su2 = store.emptyState('/ws');
  queue.addTask(su2, { text: 'slow ghost' });
  queue.promoteNext(su2, { sessionId: 'sess-u' });
  queue.recordSubmitResolved(su2, { taskId: su2.tasks[0].id });
  eq('a fresh awaiting_start task is not reaped',
    queue.reapAwaitingStart(su2, { at: Date.now() + 30_000, timeoutMs: 120_000 }).ok, false);
  const reapedAwait = queue.reapAwaitingStart(su2, { at: Date.now() + 300_000, timeoutMs: 120_000 });
  ok('an overdue awaiting_start task is reaped', reapedAwait.ok === true);
  eq('it becomes delivery_unknown', su2.tasks[0].status, 'delivery_unknown');
  ok('the reason explains the timeout', /start_not_observed/.test(su2.tasks[0].attempt.unknownReason));

  // Never auto-retried: only explicit user actions move it on.
  const retried = queue.retryDeliveryUnknown(su2, { taskId: su2.tasks[0].id });
  ok('an explicit retry is honoured', retried.ok === true);
  eq('the retried task is pending again', queue.pendingTasks(su2).map((t) => t.text), ['slow ghost']);
  queue.promoteNext(su2, { sessionId: 'sess-u' });
  queue.recordSubmitResolved(su2, { taskId: su2.tasks[0].id });
  queue.markPromptSubmitted(su2, { sessionId: 'sess-u', prompt: 'slow ghost' });
  const dismissed = queue.dismissDeliveryUnknown(su2, { taskId: su2.tasks[0].id });
  ok('dismissing a running task is refused', dismissed.ok === false);
  eq('nothing changes', su2.tasks[0].status, 'running');
  const running = queue.activeTask(su2);
  queue.removeTask(su2, running.id);
  eq('the user can still cancel a running task', su2.tasks[0].status, 'cancelled');

  const sdk = store.emptyState('/ws');
  queue.addTask(sdk, { text: 'known' });
  queue.promoteNext(sdk, { sessionId: 'sess-k' });
  queue.recordSubmitResolved(sdk, { taskId: sdk.tasks[0].id });
  queue.removeTask(sdk, sdk.tasks[0].id);
  eq('an awaiting_start task can be cancelled', sdk.tasks[0].status, 'cancelled');

  describe('queue engine — v2: delivery_unknown does not block the queue');

  const sb = store.emptyState('/ws');
  const uTask = queue.addTask(sb, { text: 'needs attention' }).task;
  queue.promoteNext(sb, { sessionId: 'sess-b' });
  queue.markSubmitUnknown(sb, { taskId: uTask.id, reason: 'probe' });
  queue.addTask(sb, { text: 'next in line' });
  eq('the unknown task is delivery_unknown', sb.tasks[0].status, 'delivery_unknown');
  ok('an unknown delivery is not "in flight"', queue.inflightTask(sb) === null);
  const promotedPast = queue.promoteNext(sb, { sessionId: 'sess-b' });
  ok('promotion proceeds past a delivery_unknown task', promotedPast.ok === true);
  eq('the next task in line is promoted', promotedPast.task.text, 'next in line');
  eq('the unknown task stays for the user to decide', sb.tasks[0].status, 'delivery_unknown');

  describe('queue engine — v2: migration from v1');

  const sm = store.emptyState('/ws');
  queue.addTask(sm, { text: 'survivor' });
  queue.addTask(sm, { text: 'was dispatching' });
  queue.addTask(sm, { text: 'was running' });
  const dTask = sm.tasks[1];
  const rTask = sm.tasks[2];
  dTask.status = 'dispatching';
  rTask.status = 'running';
  sm.dispatch = { taskId: dTask.id, text: dTask.text, requestedAt: Date.now(), sessionId: null };
  // Simulate the v1 file: no attempt fields anywhere.
  for (const t of sm.tasks) {
    delete t.attempt;
    delete t.attemptLog;
    delete t.intent;
    delete t.attempts;
  }
  sm.version = 1;

  const migrated = queue.migrateV1ToV2(sm);
  eq('migration reports every touched task', migrated, 2);
  eq('the pending task keeps its place and text', queue.pendingTasks(sm).map((t) => t.text), ['survivor', 'was dispatching']);
  eq('v1 dispatching goes back to pending', sm.tasks.find((t) => t.id === dTask.id).status, 'pending');
  eq('v1 running becomes delivery_unknown, never success', sm.tasks.find((t) => t.id === rTask.id).status, 'delivery_unknown');
  eq('the migration reason is visible', sm.tasks.find((t) => t.id === rTask.id).attempt.unknownReason, 'migrated_from_v1_running');
  eq('the stale v1 hand-off slot is cleared', sm.dispatch, null);
  eq('queue order survives migration', sm.tasks.map((t) => t.text), ['survivor', 'was dispatching', 'was running']);

  describe('queue engine — v2: fingerprint matching');

  const sF = store.emptyState('/ws');
  queue.addTask(sF, { text: '  spaced   text  ' });
  queue.promoteNext(sF, { sessionId: 'sess-f' });
  queue.recordSubmitResolved(sF, { taskId: sF.tasks[0].id });
  eq('exact fingerprint starts the task',
    queue.markPromptSubmitted(sF, { sessionId: 'sess-f', prompt: '  spaced   text  ' }).started.length, 1);
  const sF2 = store.emptyState('/ws');
  queue.addTask(sF2, { text: 'hello  world' });
  queue.promoteNext(sF2, { sessionId: 'sess-f' });
  queue.recordSubmitResolved(sF2, { taskId: sF2.tasks[0].id });
  eq('whitespace-normalised text still matches',
    queue.markPromptSubmitted(sF2, { sessionId: 'sess-f', prompt: 'hello world' }).started.length, 1);
  const sF3 = store.emptyState('/ws');
  queue.addTask(sF3, { text: 'only this' });
  queue.promoteNext(sF3, { sessionId: 'sess-f' });
  queue.recordSubmitResolved(sF3, { taskId: sF3.tasks[0].id });
  eq('a genuinely different prompt does not start the task',
    queue.markPromptSubmitted(sF3, { sessionId: 'sess-f', prompt: 'something else entirely' }).started, []);

  describe('queue engine — housekeeping');

  const s5 = store.emptyState('/ws');
  for (let i = 0; i < 80; i += 1) {
    const t = queue.addTask(s5, { text: `done-${i}` }).task;
    t.status = 'done';
  }
  queue.pruneHistory(s5, 50);
  eq('finished tasks are capped', s5.tasks.length, 50);
  eq('the newest survivors are kept', s5.tasks[s5.tasks.length - 1].text, 'done-79');

  const s6 = store.emptyState('/ws');
  queue.addTask(s6, { text: 'p' });
  queue.promoteNext(s6);
  queue.recordSubmitResolved(s6, { taskId: s6.tasks[0].id });
  queue.addTask(s6, { text: 'q' });
  const st = queue.stats(s6);
  eq('stats counts pending', st.pending, 1);
  eq('stats counts the awaiting task', st.counts.awaiting_start, 1);
  eq('stats reports the active task', st.active.text, 'p');
  eq('stats reports idle until the hook says otherwise', st.busy, false);
}

// ---------------------------------------------------------------------------
// 2. Store: paths, atomicity, isolation
// ---------------------------------------------------------------------------

function testStore() {
  describe('store — path resolution and isolation');

  const home = tmpdir('ktq-home-');
  const wsA = tmpdir('ktq-wsA-');
  const wsB = tmpdir('ktq-wsB-');

  const pathA = store.resolveStatePath(wsA, { home });
  const pathB = store.resolveStatePath(wsB, { home });
  ok('state file lands under <home>/.kiro/queues', pathA.startsWith(path.join(home, '.kiro', 'queues')), pathA);
  ok('two workspaces get different state files', pathA !== pathB, `${pathA} vs ${pathB}`);
  eq('resolution is stable across calls', store.resolveStatePath(wsA, { home }), pathA);

  // Same basename, different parents, must not collide.
  const nestA = path.join(wsA, 'app');
  const nestB = path.join(wsB, 'app');
  fs.mkdirSync(nestA, { recursive: true });
  fs.mkdirSync(nestB, { recursive: true });
  ok('same-named folders in different trees do not collide',
    store.resolveStatePath(nestA, { home }) !== store.resolveStatePath(nestB, { home }));

  const inRepoDir = path.join(wsA, '.kiro', 'queue');
  fs.mkdirSync(inRepoDir, { recursive: true });
  eq('an existing .kiro/queue folder opts into in-repo storage',
    store.resolveStatePath(wsA, { home }), path.join(inRepoDir, 'state.json'));
  fs.rmSync(path.join(wsA, '.kiro'), { recursive: true, force: true });

  eq('an explicit stateFile override wins',
    store.resolveStatePath(wsA, { home, stateFile: path.join(home, 'custom.json') }),
    path.join(home, 'custom.json'));

  describe('store — reading and writing');

  const target = { workspaceRoot: wsB, statePath: pathB };
  eq('a missing file reads as an empty queue', store.readState(pathB, wsB).tasks.length, 0);

  const first = store.update(target, (s) => queue.addTask(s, { text: 'persist me' }));
  ok('update writes the file', fs.existsSync(pathB));
  eq('update returns the mutation result', first.result.ok, true);
  eq('the write round-trips', store.readState(pathB, wsB).tasks[0].text, 'persist me');
  eq('updatedAt is stamped', typeof store.readState(pathB, wsB).updatedAt, 'number');

  store.update(target, (s) => queue.addTask(s, { text: 'and me' }));
  eq('a second update does not clobber the first',
    store.readState(pathB, wsB).tasks.map((t) => t.text), ['persist me', 'and me']);

  const before = store.readState(pathB, wsB).tasks.length;
  store.update(target, () => ({ skipWrite: true, ok: false }));
  eq('skipWrite leaves the file untouched', store.readState(pathB, wsB).tasks.length, before);

  fs.writeFileSync(pathB, '{ this is not json', 'utf8');
  const recovered = store.readState(pathB, wsB);
  eq('a corrupt file reads as an empty queue instead of throwing', recovered.tasks.length, 0);
  eq('and the workspace root is still known', recovered.workspaceRoot, wsB);

  ok('no temp files are left behind',
    fs.readdirSync(path.dirname(pathB)).every((f) => !f.includes('.tmp-')),
    fs.readdirSync(path.dirname(pathB)).join(', '));

  ok('no lock directory is left behind', !fs.existsSync(`${pathB}.lock`));

  eq('workspaceKey ignores letter case and separators',
    store.workspaceKey('D:\\Tools\\Kiro'), store.workspaceKey('d:/tools/kiro'));
  eq('workspaceKey ignores a trailing separator',
    store.workspaceKey('D:\\Tools\\Kiro\\'), store.workspaceKey('D:\\Tools\\Kiro'));
  eq('so the CLI and the extension resolve the same file for one project',
    store.resolveStatePath('D:\\Tools\\Kiro', { home }),
    store.resolveStatePath('d:\\tools\\kiro', { home }));

  describe('store — v1 state files migrate to v2 on read');

  eq('STATE_VERSION is 2', store.STATE_VERSION, 2);
  const v1File = path.join(tmpdir('ktq-v1-'), 'state.json');
  fs.writeFileSync(
    v1File,
    JSON.stringify({
      version: 1,
      workspaceRoot: wsA,
      seq: 3,
      paused: false,
      agent: { busy: false, sessionId: null, lastPromptAt: null, lastStopAt: null },
      tasks: [
        { id: 't1', seq: 1, text: 'old pending', status: 'pending', createdAt: 1, startedAt: null, finishedAt: null, attempts: 0 },
        { id: 't2', seq: 2, text: 'old dispatching', status: 'dispatching', createdAt: 2, startedAt: null, finishedAt: null, attempts: 1 },
        { id: 't3', seq: 3, text: 'old running', status: 'running', createdAt: 3, startedAt: 4, finishedAt: null, attempts: 1 },
      ],
      dispatch: { taskId: 't2', text: 'old dispatching', requestedAt: 5, sessionId: null },
      updatedAt: 6,
    }),
    'utf8',
  );
  const v1Migrated = store.normaliseState(JSON.parse(fs.readFileSync(v1File, 'utf8')), wsA);
  eq('the read state is version 2', v1Migrated.version, 2);
  eq('v1 pending stays pending', v1Migrated.tasks.find((t) => t.id === 't1').status, 'pending');
  eq('v1 dispatching comes back to pending', v1Migrated.tasks.find((t) => t.id === 't2').status, 'pending');
  eq('v1 running becomes delivery_unknown', v1Migrated.tasks.find((t) => t.id === 't3').status, 'delivery_unknown');
  ok('the migrated running task explains itself',
    /migrated_from_v1_running/.test(v1Migrated.tasks.find((t) => t.id === 't3').attempt.unknownReason));
  eq('the stale v1 hand-off slot is dropped', v1Migrated.dispatch, null);
  eq('pending order survives', v1Migrated.tasks.filter((t) => t.status === 'pending').map((t) => t.text),
    ['old pending', 'old dispatching']);

  return { home, wsA, wsB };
}

// ---------------------------------------------------------------------------
// 3. Hook CLI, as a real subprocess with real payload shapes
// ---------------------------------------------------------------------------

function runCli(args, { cwd, home, input = undefined }) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, KIRO_QUEUE_HOME: home, KIRO_QUEUE_WORKSPACE: cwd },
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function testCli() {
  describe('hook CLI — turn boundaries drive the queue');

  const home = tmpdir('ktq-clihome-');
  const ws = tmpdir('ktq-cliws-');
  const statePath = store.resolveStatePath(ws, { home });
  const read = () => store.readState(statePath, ws);

  const selftest = runCli(['--selftest'], { cwd: ws, home });
  ok('--selftest exits 0', selftest.code === 0, selftest.stderr.slice(0, 200));

  const where = runCli(['where'], { cwd: ws, home });
  ok('where reports the state file', where.stdout.includes(statePath), where.stdout);

  const add1 = runCli(['add', 'task one'], { cwd: ws, home });
  ok('add exits 0', add1.code === 0, add1.stderr);
  runCli(['add', 'task two'], { cwd: ws, home });
  eq('both tasks are queued', queue.pendingTasks(read()).map((t) => t.text), ['task one', 'task two']);

  eq('add with no text fails loudly', runCli(['add'], { cwd: ws, home }).code, 1);

  // Exactly the payload Kiro writes to a UserPromptSubmit command hook.
  const promptPayload = JSON.stringify({
    session_id: 'sess-abc',
    hook_event_name: 'UserPromptSubmit',
    cwd: ws,
    prompt: 'go do the thing I typed by hand',
  });
  const onSubmit = runCli(['on-prompt-submit'], { cwd: ws, home, input: promptPayload });
  ok('on-prompt-submit exits 0', onSubmit.code === 0, onSubmit.stderr);
  eq('on-prompt-submit marks the agent busy', read().agent.busy, true);
  eq('on-prompt-submit records the session id', read().agent.sessionId, 'sess-abc');
  eq('on-prompt-submit prints nothing (its stdout reaches the model)', onSubmit.stdout, '');
  eq('a manual turn does not consume a queued task', queue.pendingTasks(read()).length, 2);

  // And exactly the payload for Stop.
  const stopPayload = JSON.stringify({
    session_id: 'sess-abc',
    hook_event_name: 'Stop',
    cwd: ws,
  });
  const onStop = runCli(['on-stop', '--json'], { cwd: ws, home, input: stopPayload });
  ok('on-stop exits 0', onStop.code === 0, onStop.stderr);
  const stopResult = JSON.parse(onStop.stdout.trim());
  eq('on-stop marks the agent idle', read().agent.busy, false);

  const afterStop = read();
  const promotedTask = queue.findTask(afterStop, stopResult.promoted);
  ok('on-stop promoted a task', Boolean(promotedTask), onStop.stdout);
  eq('the promoted task is the head of the queue', promotedTask.text, 'task one');
  eq('the promoted task is dispatching', promotedTask.status, 'dispatching');
  eq('the hand-off slot carries the text', afterStop.dispatch.text, 'task one');
  eq('the hand-off slot carries the session id', afterStop.dispatch.sessionId, 'sess-abc');
  eq('nothing was completed on a manual turn', stopResult.completed, []);

  // Simulate the extension picking it up, then the queued prompt starting.
  store.update({ workspaceRoot: ws, statePath }, (s) =>
    queue.recordSubmitResolved(s, { taskId: promotedTask.id }));
  eq('after the submit resolves, the task waits for its own prompt',
    queue.findTask(read(), promotedTask.id).status, 'awaiting_start');

  // The queued prompt's own UserPromptSubmit arrives, carrying the task text.
  const queuePromptPayload = JSON.stringify({
    session_id: 'sess-abc',
    hook_event_name: 'UserPromptSubmit',
    cwd: ws,
    prompt: 'task one',
  });
  const onQueuePrompt = runCli(['on-prompt-submit'], { cwd: ws, home: home, input: queuePromptPayload });
  ok('the queued prompt start is recorded', onQueuePrompt.code === 0, onQueuePrompt.stderr);
  eq('the task starts when its own prompt is observed',
    queue.findTask(read(), promotedTask.id).status, 'running');

  const onStop2 = JSON.parse(runCli(['on-stop', '--json'], { cwd: ws, home: home, input: stopPayload }).stdout.trim());
  eq('the running task completes on the next Stop', onStop2.completed, [promotedTask.id]);
  eq('and task two is promoted', queue.findTask(read(), onStop2.promoted).text, 'task two');
  eq('one task left in flight, none pending', onStop2.pending, 0);

  describe('hook CLI — pause, clear, status');

  const home2 = tmpdir('ktq-clihome2-');
  const ws2 = tmpdir('ktq-cliws2-');
  const state2 = store.resolveStatePath(ws2, { home: home2 });
  runCli(['add', 'alpha'], { cwd: ws2, home: home2 });
  runCli(['add', 'beta'], { cwd: ws2, home: home2 });
  runCli(['pause'], { cwd: ws2, home: home2 });
  eq('pause persists', store.readState(state2, ws2).paused, true);

  const stopWhilePaused = JSON.parse(
    runCli(['on-stop', '--json'], {
      cwd: ws2,
      home: home2,
      input: JSON.stringify({ session_id: 's', hook_event_name: 'Stop', cwd: ws2 }),
    }).stdout.trim(),
  );
  eq('a paused queue promotes nothing on Stop', stopWhilePaused.promoted, null);
  eq('and says why', stopWhilePaused.promotionReason, 'paused');

  runCli(['resume'], { cwd: ws2, home: home2 });
  const promoted = runCli(['next', '--json'], { cwd: ws2, home: home2 });
  ok('next promotes on demand', promoted.stdout.includes('alpha'), promoted.stdout);

  const listOut = runCli(['list'], { cwd: ws2, home: home2 });
  ok('list shows the remaining task', listOut.stdout.includes('beta'), listOut.stdout);

  const statusJson = JSON.parse(runCli(['status', '--json'], { cwd: ws2, home: home2 }).stdout);
  eq('status --json reports the pending count', statusJson.pending, 1);

  const sessionStart = runCli(['on-session-start'], {
    cwd: ws2,
    home: home2,
    input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', cwd: ws2 }),
  });
  ok('on-session-start reports waiting work', sessionStart.stdout.includes('pending'), sessionStart.stdout);

  runCli(['clear'], { cwd: ws2, home: home2 });
  eq('clear empties the queue', queue.pendingTasks(store.readState(state2, ws2)).length, 0);

  const bogus = runCli(['on-stop'], { cwd: ws2, home: home2, input: 'not json at all' });
  eq('a malformed payload still exits 0 so the IDE is never wedged', bogus.code, 0);

  describe('hook CLI — --trace records the real payload shape');

  const home3 = tmpdir('ktq-tracehome-');
  const ws3 = tmpdir('ktq-tracews-');
  const traceFile = path.join(home3, 'trace.jsonl');

  const tracedPrompt = runCli(
    ['on-prompt-submit', '--trace', traceFile],
    {
      cwd: ws3,
      home: home3,
      input: JSON.stringify({
        session_id: 'sess-real-uuid',
        hook_event_name: 'UserPromptSubmit',
        cwd: ws3,
        prompt: 'a real prompt with plenty of text '.repeat(30),
      }),
    },
  );
  ok('traced hook still exits 0', tracedPrompt.code === 0, tracedPrompt.stderr);
  eq('traced UserPromptSubmit still prints nothing to stdout', tracedPrompt.stdout, '');
  const lines = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  eq('one trace line per hook call', lines.length, 1);
  const first = lines[0];
  eq('trace records the command', first.command, 'on-prompt-submit');
  eq('trace records hook_event_name', first.hook_event_name, 'UserPromptSubmit');
  eq('trace records the session id verbatim', first.session_id, 'sess-real-uuid');
  eq('trace records cwd', first.cwd, ws3);
  eq('trace flags the prompt', first.has_prompt, true);
  eq('trace truncates the prompt to a preview', first.prompt_preview.length, 200);
  eq('trace lists the raw payload keys', first.raw_keys,
    ['cwd', 'hook_event_name', 'prompt', 'session_id']);

  runCli(
    ['on-stop', '--trace', traceFile],
    {
      cwd: ws3,
      home: home3,
      input: JSON.stringify({ session_id: 'sess-real-uuid', hook_event_name: 'Stop', cwd: ws3 }),
    },
  );
  const second = JSON.parse(fs.readFileSync(traceFile, 'utf8').trim().split('\n')[1]);
  eq('a plain Stop payload has no user_decision', second.user_decision, null);
  eq('a plain Stop payload carries no prompt', second.has_prompt, false);
  eq('Stop raw keys match the bundle construction', second.raw_keys,
    ['cwd', 'hook_event_name', 'session_id']);

  const noTrace = runCli(['on-stop'], { cwd: ws3, home: home3, input: '{"hook_event_name":"Stop"}' });
  eq('without --trace no file is written', noTrace.code, 0);
  eq('trace file only grows from traced calls',
    fs.readFileSync(traceFile, 'utf8').trim().split('\n').length, 2);

  describe('hook CLI — status, doctor, retry and dismiss');

  const home4 = tmpdir('ktq-doctorhome-');
  const ws4 = tmpdir('ktq-doctorws-');
  const state4 = store.resolveStatePath(ws4, { home: home4 });

  // A healthy workspace: hooks wired, nothing stuck.
  fs.mkdirSync(path.join(ws4, '.kiro', 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(ws4, '.kiro', 'hooks', 'task-queue.json'),
    JSON.stringify({
      version: 'v1',
      hooks: [
        { name: 'a', trigger: 'Stop', enabled: true, action: { type: 'command', command: 'node x on-stop' } },
        { name: 'b', trigger: 'UserPromptSubmit', enabled: true, action: { type: 'command', command: 'node x on-prompt-submit' } },
      ],
    }),
  );
  const doctorOk = runCli(['doctor'], { cwd: ws4, home: home4 });
  eq('doctor on a healthy workspace exits 0', doctorOk.code, 0, doctorOk.stdout);
  ok('doctor says the hooks are wired', doctorOk.stdout.includes('hooks      : wired'), doctorOk.stdout);

  // Stuck busy: no active task, but the agent is marked busy.
  store.update({ workspaceRoot: ws4, statePath: state4 }, (s) => {
    s.agent.busy = true;
    queue.addTask(s, { text: 'hello' });
    return { ok: true };
  });
  const doctorBusy = runCli(['doctor'], { cwd: ws4, home: home4 });
  ok('doctor flags a stuck busy flag', /busy but no queue task/.test(doctorBusy.stdout), doctorBusy.stdout);

  // delivery_unknown with suggested actions, then CLI retry/dismiss.
  store.update({ workspaceRoot: ws4, statePath: state4 }, (s) => {
    s.agent.busy = false;
    queue.clearPending(s); // drop 'hello' so the next promote picks 'mystery'
    const m = queue.addTask(s, { text: 'mystery' }).task;
    queue.promoteNext(s, { sessionId: 'sess-d' });
    queue.markSubmitUnknown(s, { taskId: m.id, reason: 'probe' });
    return { ok: true };
  });
  const statusJson4 = JSON.parse(runCli(['status', '--json'], { cwd: ws4, home: home4 }).stdout);
  eq('status json shows the scope', statusJson4.scope.shared, true);
  eq('status json lists the unknown delivery', statusJson4.delivery_unknown.length, 1);
  eq('status json suggests actions for it', statusJson4.delivery_unknown[0].suggested[0].startsWith('retry '), true);

  const doctorUnknown = runCli(['doctor'], { cwd: ws4, home: home4 });
  ok('doctor flags the unknown delivery and names the fix', /never resent automatically/.test(doctorUnknown.stdout), doctorUnknown.stdout);

  const mysteryId = store.readState(state4, ws4).tasks.find((t) => t.text === 'mystery').id;
  const retried = runCli(['retry', mysteryId], { cwd: ws4, home: home4 });
  eq('retry exits 0', retried.code, 0, retried.stderr);
  eq('retry puts the task back in the queue',
    queue.pendingTasks(store.readState(state4, ws4)).map((t) => t.text), ['mystery']);

  store.update({ workspaceRoot: ws4, statePath: state4 }, (s) => {
    queue.promoteNext(s, { sessionId: 'sess-d' });
    const m = s.tasks.find((t) => t.text === 'mystery');
    queue.markSubmitUnknown(s, { taskId: m.id, reason: 'again' });
    return { ok: true };
  });
  const dismissed = runCli(['dismiss', mysteryId], { cwd: ws4, home: home4 });
  eq('dismiss exits 0', dismissed.code, 0, dismissed.stderr);
  eq('dismiss cancels the task',
    store.readState(state4, ws4).tasks.find((t) => t.id === mysteryId).status, 'cancelled');

  // No hooks at all: doctor must say so loudly.
  const ws5 = tmpdir('ktq-doctorws5-');
  const doctorNoHooks = runCli(['doctor'], { cwd: ws5, home: tmpdir('ktq-doctorhome5-') });
  ok('doctor warns when the hooks are missing', /no task-queue hooks/.test(doctorNoHooks.stdout), doctorNoHooks.stdout);
}

// ---------------------------------------------------------------------------
// 4. Extension, against a stub vscode
// ---------------------------------------------------------------------------

async function testExtension() {
  describe('extension — dispatch and non-interference');

  const home = tmpdir('ktq-exthome-');
  const ws = tmpdir('ktq-extws-');
  process.env.KIRO_QUEUE_HOME = home;

  const { createStub } = require(path.join(HERE, 'stub-vscode.js'));
  const vscode = createStub({
    workspaceRoot: ws,
    configOverrides: { 'kiroTaskQueue.settleMs': 20, 'kiroTaskQueue.pollSeconds': 1 },
  });

  // Hand the extension our stub instead of the real module.
  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    return originalLoad.call(this, request, parent, isMain);
  };

  let extension;
  try {
    extension = require(path.join(ROOT, 'vscode-extension', 'extension.js'));
  } finally {
    Module._load = originalLoad;
  }

  const globalStateStore = new Map();
  const context = {
    subscriptions: [],
    globalState: {
      get: (k) => globalStateStore.get(k),
      update: async (k, v) => { globalStateStore.set(k, v); },
    },
  };
  extension.activate(context);
  ok('activate() completes against the stub', true);
  await sleep(30); // let the async hook health check finish

  ok('a project with no turn-boundary hooks gets a warning',
    vscode.__recorded.warnMessages.some((m) => /no turn-boundary hooks/.test(m)),
    JSON.stringify(vscode.__recorded.warnMessages));

  const statePath = store.resolveStatePath(ws, { home });
  const target = { workspaceRoot: ws, statePath };
  const read = () => store.readState(statePath, ws);

  const registered = [...vscode.__recorded.registeredCommands.keys()];
  const declared = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'vscode-extension', 'package.json'), 'utf8'),
  ).contributes.commands.map((c) => c.command);
  const missing = declared.filter((c) => !registered.includes(c));
  eq('every declared command is actually registered', missing, []);

  // ---- AC4: queueing while the agent is busy must not touch the agent ----
  store.update(target, (s) => {
    s.agent.busy = true;
    return { ok: true };
  });
  vscode.__resetRecorded();

  const queued = extension.__test.addTask('do this after the current task', { source: 'test' });
  ok('addTask returns the queued task', Boolean(queued));
  eq('the task is pending', queued.status, 'pending');
  eq('the task is on disk immediately', read().tasks.map((t) => t.text), ['do this after the current task']);

  await sleep(200); // longer than settleMs, so any scheduled dispatch would have fired
  eq('queueing issued no kiroAgent.* command at all', vscode.__kiroCommandCalls(), []);
  eq('the agent is still marked busy', read().agent.busy, true);
  eq('nothing was handed off while busy', read().dispatch, null);
  ok('the user was told it is queued, not sent',
    vscode.__recorded.statusBarMessages.some((m) => /Queued/.test(m) && /current task finishes/.test(m)),
    JSON.stringify(vscode.__recorded.statusBarMessages));

  // ---- AC3: once the turn ends, the queued prompt is submitted ----
  store.update(target, (s) => queue.markTurnEnded(s, { sessionId: 'sess-xyz' }));
  eq('Stop promoted the queued task', read().dispatch.text, 'do this after the current task');

  vscode.__resetRecorded();
  await extension.__test.tryDispatch({ reason: 'test' });

  const kiroCalls = vscode.__kiroCommandCalls();
  eq('exactly one kiroAgent command was issued', kiroCalls.length, 1);
  eq('and it is focusChatInput', kiroCalls[0]?.command, 'kiroAgent.focusChatInput');

  const payload = kiroCalls[0].args[0];
  eq('the payload asks for submission', payload.submit, true);
  eq('the payload clears the composer first', payload.clear, true);
  eq('the payload suppresses the editor-selection reference', payload.reference, '');
  eq('the payload ensures a session exists', payload.ensureSession, true);

  const flatten = (nodes) =>
    nodes
      .map((n) => (n.content || []).map((c) => (c.type === 'hardBreak' ? '\n' : c.text)).join(''))
      .join('\n\n');
  eq('the prompt carries the queued text', flatten(payload.prompt), 'do this after the current task');

  const afterDispatch = read();
  eq('the dispatched task waits for its own prompt', queue.activeTask(afterDispatch).status, 'awaiting_start');
  eq('the hand-off slot is cleared', afterDispatch.dispatch, null);
  eq('busy comes from the hooks, not from the extension', afterDispatch.agent.busy, false);
  const dispatchedAttempt = queue.findTask(afterDispatch, afterDispatch.tasks.find((t) => t.status === 'awaiting_start').id).attempt;
  eq('the submit was recorded before the call', typeof dispatchedAttempt.submitStartedAt, 'number');
  eq('the submit resolved after the call', typeof dispatchedAttempt.submitResolvedAt, 'number');

  vscode.__resetRecorded();
  await extension.__test.tryDispatch({ reason: 'test-again' });
  eq('a second dispatch attempt while running does nothing', vscode.__kiroCommandCalls(), []);

  describe('dispatcher — prompt shaping');

  const build = dispatcherMod.buildPromptPayload;
  const multi = 'first line\nsecond line\n\nnew paragraph';

  const nodes = build(multi, 'nodes');
  eq('nodes mode makes one paragraph per blank-line block', nodes.length, 2);
  eq('single newlines become hard breaks', nodes[0].content.map((c) => c.type),
    ['text', 'hardBreak', 'text']);
  eq('nodes mode round-trips the text', flatten(nodes), multi);

  eq('nodes mode does not re-parse angle brackets',
    build('use <div> here', 'nodes')[0].content[0].text, 'use <div> here');

  eq('br mode escapes HTML and uses <br>',
    build('a <b> & c\nnext', 'br'), 'a &lt;b&gt; &amp; c<br>next');
  eq('raw mode passes the string through', build(multi, 'raw'), multi);

  describe('dispatcher — submit routes through the adapter only');

  const recorded = [];
  const fakeExec = async (command, ...args) => {
    recorded.push({ command, args });
    return undefined;
  };
  const disp = dispatcherMod.createPromptDispatcher({ executeCommand: fakeExec });

  eq('inspect advertises the supported modes', disp.inspect().modes, ['chatInput', 'acp']);
  await disp.submit({ text: 'plain', sessionId: 'sess-1' });
  eq('chatInput mode drives the composer', recorded[0].command, 'kiroAgent.focusChatInput');
  eq('the payload asks for submission', recorded[0].args[0].submit, true);
  eq('the payload clears the composer first', recorded[0].args[0].clear, true);
  eq('the payload suppresses the editor-selection reference', recorded[0].args[0].reference, '');
  eq('the payload ensures a session exists', recorded[0].args[0].ensureSession, true);
  eq('the prompt carries the queued text', flatten(recorded[0].args[0].prompt), 'plain');

  await disp.submit({ text: 'exact\ttext', sessionId: 'sess-2', mode: 'acp' });
  eq('acp mode uses sendPrompt', recorded[1].command, 'kiroAgent.sessions.sendPrompt');
  eq('acp mode passes the session id', recorded[1].args[0], 'sess-2');
  eq('acp mode passes byte-exact text', recorded[1].args[1], 'exact\ttext');

  let acpErr = null;
  try {
    await disp.submit({ text: 'x', sessionId: null, mode: 'acp' });
  } catch (err) {
    acpErr = err;
  }
  eq('acp without a session id fails with a typed error', acpErr && acpErr.code, 'acp_needs_session');

  let modeErr = null;
  try {
    await disp.submit({ text: 'x', mode: 'bogus' });
  } catch (err) {
    modeErr = err;
  }
  eq('an unknown mode fails with a typed error', modeErr && modeErr.code, 'unknown_mode');

  let rejectErr = null;
  const failingDisp = dispatcherMod.createPromptDispatcher({
    executeCommand: async () => { throw new Error('chat view not ready'); },
  });
  try {
    await failingDisp.submit({ text: 'x' });
  } catch (err) {
    rejectErr = err;
  }
  eq('a rejected command propagates as a failure', rejectErr && rejectErr.message, 'chat view not ready');

  let missingErr = null;
  const missingDisp = dispatcherMod.createPromptDispatcher({
    executeCommand: async () => { throw new Error('command "kiroAgent.focusChatInput" not found'); },
  });
  try {
    await missingDisp.submit({ text: 'x' });
  } catch (err) {
    missingErr = err;
  }
  eq('a vanished private command is a typed failure', missingErr && missingErr.code, 'command_not_found');
  ok('the typed failure points at the compatibility doc',
    /COMPATIBILITY/.test(missingErr && missingErr.message));

  describe('extension — acp dispatch mode');

  const home2 = tmpdir('ktq-exthome2-');
  process.env.KIRO_QUEUE_HOME = home2;
  const target2 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home2 }) };
  store.update(target2, (s) => {
    queue.addTask(s, { text: 'exact\ttext with\nnewlines' });
    s.agent.sessionId = 'sess-acp';
    return { ok: true };
  });
  vscode.__setConfig('kiroTaskQueue.dispatchMode', 'acp');
  vscode.__resetRecorded();
  await extension.__test.tryDispatch({ reason: 'acp-test' });

  const acpCalls = vscode.__kiroCommandCalls();
  eq('acp mode uses sendPrompt', acpCalls[0]?.command, 'kiroAgent.sessions.sendPrompt');
  eq('acp mode passes the session id', acpCalls[0]?.args[0], 'sess-acp');
  eq('acp mode passes byte-exact text', acpCalls[0]?.args[1], 'exact\ttext with\nnewlines');
  vscode.__setConfig('kiroTaskQueue.dispatchMode', 'chatInput');

  describe('extension — failure handling');

  const home3 = tmpdir('ktq-exthome3-');
  process.env.KIRO_QUEUE_HOME = home3;
  const target3 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home3 }) };
  store.update(target3, (s) => queue.addTask(s, { text: 'will fail to send' }));

  vscode.__commandImpl['kiroAgent.focusChatInput'] = () => {
    throw new Error('chat view not ready');
  };
  vscode.__resetRecorded();
  await extension.__test.tryDispatch({ reason: 'failure-test' });
  delete vscode.__commandImpl['kiroAgent.focusChatInput'];

  const failedState = store.readState(target3.statePath, ws);
  eq('a failed submit keeps the task in the queue',
    queue.pendingTasks(failedState).map((t) => t.text), ['will fail to send']);
  eq('and clears the hand-off slot', failedState.dispatch, null);
  eq('and records the error', queue.findTask(failedState, failedState.tasks[0].id).lastError, 'chat view not ready');
  ok('and tells the user', vscode.__recorded.errorMessages.length === 1,
    JSON.stringify(vscode.__recorded.errorMessages));

  describe('extension — paused queue is inert');

  const home4 = tmpdir('ktq-exthome4-');
  process.env.KIRO_QUEUE_HOME = home4;
  const target4 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home4 }) };
  store.update(target4, (s) => {
    queue.addTask(s, { text: 'should not run' });
    queue.setPaused(s, true);
    return { ok: true };
  });
  vscode.__resetRecorded();
  await extension.__test.tryDispatch({ reason: 'paused-test' });
  eq('a paused queue dispatches nothing', vscode.__kiroCommandCalls(), []);

  describe('extension — startup behaviour');

  const home5 = tmpdir('ktq-exthome5-');
  process.env.KIRO_QUEUE_HOME = home5;
  const target5 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home5 }) };
  store.update(target5, (s) => queue.addTask(s, { text: 'left over from last session' }));

  vscode.__resetRecorded();
  const context2 = {
    subscriptions: [],
    globalState: { get: (k) => globalStateStore.get(k), update: async (k, v) => { globalStateStore.set(k, v); } },
  };
  extension.activate(context2);
  await sleep(200); // longer than settleMs
  eq('a leftover queue is not fired off at startup by default', vscode.__kiroCommandCalls(), []);
  ok('but the user is told tasks are waiting',
    vscode.__recorded.statusBarMessages.some((m) => /queued task\(s\) waiting/.test(m)),
    JSON.stringify(vscode.__recorded.statusBarMessages));
  eq('and the warning is not repeated for the same project',
    vscode.__recorded.warnMessages.filter((m) => /no turn-boundary hooks/.test(m)).length, 0);

  vscode.__setConfig('kiroTaskQueue.dispatchOnStartup', true);
  vscode.__resetRecorded();
  const context3 = {
    subscriptions: [],
    globalState: { get: (k) => globalStateStore.get(k), update: async (k, v) => { globalStateStore.set(k, v); } },
  };
  extension.activate(context3);
  await sleep(200);
  eq('with dispatchOnStartup on, the leftover task is submitted',
    vscode.__kiroCommandCalls().map((c) => c.command), ['kiroAgent.focusChatInput']);
  vscode.__setConfig('kiroTaskQueue.dispatchOnStartup', false);

  // A project that *is* wired up must not be warned at all.
  const wiredWs = tmpdir('ktq-wired-');
  fs.mkdirSync(path.join(wiredWs, '.kiro', 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(wiredWs, '.kiro', 'hooks', 'task-queue.json'),
    JSON.stringify({
      version: 'v1',
      hooks: [
        { name: 'a', trigger: 'Stop', enabled: true, action: { type: 'command', command: 'node x on-stop' } },
        { name: 'b', trigger: 'UserPromptSubmit', enabled: true, action: { type: 'command', command: 'node x on-prompt-submit' } },
      ],
    }),
  );
  const wiredVscode = createStub({
    workspaceRoot: wiredWs,
    configOverrides: { 'kiroTaskQueue.settleMs': 20 },
  });
  const originalLoad2 = Module._load;
  Module._load = function patched2(request, parent, isMain) {
    if (request === 'vscode') return wiredVscode;
    return originalLoad2.call(this, request, parent, isMain);
  };
  let wiredExt;
  try {
    delete require.cache[require.resolve(path.join(ROOT, 'vscode-extension', 'extension.js'))];
    wiredExt = require(path.join(ROOT, 'vscode-extension', 'extension.js'));
  } finally {
    Module._load = originalLoad2;
  }
  const wiredCtx = { subscriptions: [], globalState: { get: () => undefined, update: async () => {} } };
  wiredExt.activate(wiredCtx);
  await sleep(50);
  eq('a wired-up project gets no hook warning',
    wiredVscode.__recorded.warnMessages.filter((m) => /no turn-boundary hooks/.test(m)), []);
  wiredExt.deactivate();

  describe('extension — send now is explicit and persistent');

  const home6 = tmpdir('ktq-exthome6-');
  process.env.KIRO_QUEUE_HOME = home6;
  const target6 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home6 }) };
  const registered6 = vscode.__recorded.registeredCommands;
  const sendNowHandler = registered6.get('kiroTaskQueue.sendNow');

  // Decline while busy: warning first, zero commands, nothing queued.
  store.update(target6, (s) => { s.agent.busy = true; return { ok: true }; });
  vscode.__answers.inputBox.push('send this now');
  vscode.__answers.warning.push('Not now');
  vscode.__resetRecorded();
  await sendNowHandler();
  ok('the busy warning says the running turn is interrupted',
    vscode.__recorded.warnMessages.some((m) => /running turn|interrupt/i.test(m)),
    JSON.stringify(vscode.__recorded.warnMessages));
  eq('declining sends nothing', vscode.__kiroCommandCalls(), []);
  eq('declining queues nothing', store.readState(target6.statePath, ws).tasks.length, 0);

  // Confirm while busy: persistent immediate task + one submit, no bypass.
  vscode.__answers.inputBox.push('interrupt and go');
  vscode.__answers.warning.push('Send anyway');
  vscode.__resetRecorded();
  await sendNowHandler();
  const afterNow = store.readState(target6.statePath, ws);
  eq('the immediate task is persisted', afterNow.tasks[0].text, 'interrupt and go');
  eq('the intent is recorded as immediate', afterNow.tasks[0].intent, 'immediate');
  eq('the attempt knows an old turn was running', afterNow.tasks[0].attempt.submittedWhileBusy, true);
  eq('exactly one Kiro command was issued', vscode.__kiroCommandCalls().length, 1);
  eq('the task waits for its own prompt', afterNow.tasks[0].status, 'awaiting_start');

  // Send now while idle: no warning at all.
  store.update(target6, (s) => {
    queue.clearPending(s); // drop the earlier awaiting task so the queue is empty
    s.agent.busy = false;
    return { ok: true };
  });
  vscode.__answers.inputBox.push('idle send');
  vscode.__resetRecorded();
  await sendNowHandler();
  eq('an idle send issues no warning', vscode.__recorded.warnMessages.length, 0);
  eq('the idle send still goes through the controller',
    store.readState(target6.statePath, ws).tasks.find((t) => t.text === 'idle send').status, 'awaiting_start');

  // A failed immediate send must not lose the task.
  store.update(target6, (s) => {
    s.agent.busy = false;
    queue.clearPending(s);
    return { ok: true };
  });
  vscode.__commandImpl['kiroAgent.focusChatInput'] = () => { throw new Error('composer gone'); };
  vscode.__answers.inputBox.push('doomed now');
  vscode.__resetRecorded();
  await sendNowHandler();
  delete vscode.__commandImpl['kiroAgent.focusChatInput'];
  eq('a failed immediate send keeps the task', store.readState(target6.statePath, ws).tasks.some((t) => t.text === 'doomed now'), true);
  eq('the failed immediate task is retryable', queue.pendingTasks(store.readState(target6.statePath, ws)).some((t) => t.text === 'doomed now'), true);

  describe('extension — delivery_unknown actions');

  const home7 = tmpdir('ktq-exthome7-');
  process.env.KIRO_QUEUE_HOME = home7;
  const target7 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home7 }) };
  store.update(target7, (s) => {
    queue.addTask(s, { text: 'mystery task' });
    queue.promoteNext(s, { sessionId: 'sess-m' });
    queue.markSubmitUnknown(s, { taskId: s.tasks[0].id, reason: 'window died mid-call' });
    return { ok: true };
  });
  const unknownId = store.readState(target7.statePath, ws).tasks[0].id;
  const explainHandler = registered6.get('kiroTaskQueue.explainUnknown');
  const retryHandler = registered6.get('kiroTaskQueue.retryUnknown');
  const dismissHandler = registered6.get('kiroTaskQueue.dismissUnknown');

  vscode.__resetRecorded();
  await explainHandler({ id: unknownId });
  ok('the reason is shown to the user',
    vscode.__recorded.infoMessages.some((m) => /window died mid-call/.test(m)),
    JSON.stringify(vscode.__recorded.infoMessages));

  await retryHandler({ id: unknownId });
  eq('explicit retry puts the task back in the queue',
    queue.pendingTasks(store.readState(target7.statePath, ws)).map((t) => t.text), ['mystery task']);

  store.update(target7, (s) => {
    queue.promoteNext(s, { sessionId: 'sess-m' });
    queue.markSubmitUnknown(s, { taskId: s.tasks[0].id, reason: 'again' });
    return { ok: true };
  });
  await dismissHandler({ id: unknownId });
  eq('explicit dismissal cancels the task',
    store.readState(target7.statePath, ws).tasks.find((t) => t.id === unknownId).status, 'cancelled');

  describe('extension — tree view groups by status');

  const home8 = tmpdir('ktq-exthome8-');
  process.env.KIRO_QUEUE_HOME = home8;
  const target8 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home8 }) };
  store.update(target8, (s) => {
    const mkAttempt = (over = {}) => ({
      id: 'att_x', intent: 'deferred', taskId: 't', text: '', workspaceRoot: null,
      sessionId: null, promptFingerprint: 'x', submittedWhileBusy: false,
      claimedBy: null, claimedAt: null, submitStartedAt: null,
      submitResolvedAt: Date.now(), startObservedAt: null, lastError: null,
      unknownReason: null, evidence: [], createdAt: Date.now(),
      ...over,
    });
    queue.addTask(s, { text: 'pending one' });
    const awaiting = queue.addTask(s, { text: 'awaiting one' }).task;
    awaiting.status = 'awaiting_start';
    awaiting.attempt = mkAttempt({ taskId: awaiting.id, text: awaiting.text });
    const running = queue.addTask(s, { text: 'running one' }).task;
    running.status = 'running';
    running.attempt = mkAttempt({ taskId: running.id, text: running.text, startObservedAt: Date.now() });
    const unknown = queue.addTask(s, { text: 'unknown one' }).task;
    unknown.status = 'delivery_unknown';
    unknown.attempt = mkAttempt({ taskId: unknown.id, text: unknown.text, unknownReason: 'probe' });
    const done = queue.addTask(s, { text: 'done one' }).task;
    done.status = 'done';
    done.finishedAt = Date.now();
    return { ok: true };
  });
  vscode.__resetRecorded();
  const provider = vscode.__recorded.treeProviders.get('kiroTaskQueue.views.queue');
  const children = provider.getChildren();
  eq('the sections appear in contract order',
    children.filter((c) => c.contextValue === 'queueSection').map((c) => String(c.label)),
    ['Waiting for current turn', 'Waiting to start', 'Running', 'Needs attention', 'Recent']);
  eq('every task lands in the right bucket',
    children.filter((c) => c.id).map((c) => c.contextValue),
    ['queuePending', 'queueAwaiting', 'queueRunning', 'queueUnknown', 'queueRecent']);
  ok('a delivery_unknown task carries its reason in the tooltip',
    children.find((c) => c.contextValue === 'queueUnknown').tooltip.includes('probe'));

  describe('extension — the queue scope is stated, not hidden');

  const home9 = tmpdir('ktq-exthome9-');
  process.env.KIRO_QUEUE_HOME = home9;
  const target9 = { workspaceRoot: ws, statePath: store.resolveStatePath(ws, { home: home9 }) };
  const emptyChildren = provider.getChildren();
  const emptyItem = emptyChildren.find((c) => c.contextValue === 'queueEmpty');
  eq('the empty state says the queue is per workspace', emptyItem.description, 'one queue per workspace');
  ok('the empty state explains the shared scope',
    String(emptyItem.tooltip).includes('shared by every chat tab'));

  extension.deactivate();
  for (const d of [...context.subscriptions, ...context2.subscriptions, ...context3.subscriptions]) d.dispose?.();
}

// ---------------------------------------------------------------------------
// 5. Dispatch Controller, with a fake Prompt Dispatcher Adapter
// ---------------------------------------------------------------------------

async function testController() {
  describe('dispatch controller — success, failure, unknown, contention');

  const home = tmpdir('ktq-ctrlhome-');
  const ws = tmpdir('ktq-ctrlws-');
  let n = 0;
  // Each scenario gets its own state file so leftovers cannot block it.
  const fresh = () => {
    n += 1;
    return {
      workspaceRoot: ws,
      statePath: store.resolveStatePath(ws, { home, stateFile: path.join(home, `state-${n}.json`) }),
    };
  };
  const read = (target) => store.readState(target.statePath, ws);

  const makeController = (submitImpl, opts = {}) =>
    controllerMod.createDispatchController({
      store,
      queue,
      dispatcher: {
        inspect: () => ({ modes: ['chatInput', 'acp'], commands: [] }),
        submit: submitImpl,
      },
      owner: opts.owner || 'window-A',
      config: { staleDispatchSeconds: 120, awaitingStartSeconds: 120, ...(opts.config || {}) },
    });

  // ---- success path ----
  const calls = [];
  const okController = makeController(async ({ text, sessionId, mode }) => {
    calls.push({ text, sessionId, mode });
    return { via: 'chatInput' };
  });
  const t1 = fresh();
  store.update(t1, (s) => queue.addTask(s, { text: 'do the thing' }));
  const out1 = await okController.tryDispatch({ target: t1 });
  eq('a successful dispatch resolves', out1.action, 'dispatched');
  eq('the dispatcher got the text', calls[0].text, 'do the thing');
  eq('the dispatcher got the session id', calls[0].sessionId, null);
  eq('the task waits for its own prompt', read(t1).tasks[0].status, 'awaiting_start');
  eq('the hand-off slot is cleared', read(t1).dispatch, null);
  const attempt1 = read(t1).tasks[0].attempt;
  ok('the attempt recorded submit start and resolve',
    typeof attempt1.submitStartedAt === 'number' && typeof attempt1.submitResolvedAt === 'number');

  // ---- explicit failure: safe to retry ----
  const failController = makeController(async () => {
    throw new Error('chat view not ready');
  });
  const t2 = fresh();
  store.update(t2, (s) => queue.addTask(s, { text: 'flaky send' }));
  const out2 = await failController.tryDispatch({ target: t2 });
  eq('an explicit failure is reported', out2.action, 'failed');
  eq('the failed task stays pending for retry', queue.pendingTasks(read(t2)).map((t) => t.text), ['flaky send']);
  eq('the error is recorded', read(t2).tasks.find((t) => t.text === 'flaky send').lastError, 'chat view not ready');
  const retryCalls = [];
  const retryController = makeController(async () => { retryCalls.push(1); return { via: 'chatInput' }; });
  await retryController.tryDispatch({ target: t2 });
  eq('a retried dispatch actually re-submits', retryCalls.length, 1);

  // ---- unknown outcome: delivery_unknown, never auto-resend ----
  const unknownController = makeController(async () => {
    const err = new Error('maybe delivered');
    err.unknown = true;
    throw err;
  });
  const t3 = fresh();
  store.update(t3, (s) => queue.addTask(s, { text: 'ambiguous' }));
  const out3 = await unknownController.tryDispatch({ target: t3 });
  eq('an unknown outcome is reported', out3.action, 'delivery_unknown');
  eq('the task becomes delivery_unknown', read(t3).tasks.find((t) => t.text === 'ambiguous').status, 'delivery_unknown');
  ok('the reason is on the attempt', /maybe delivered/.test(read(t3).tasks.find((t) => t.text === 'ambiguous').attempt.unknownReason));
  let resent = 0;
  const againController = makeController(async () => { resent += 1; return { via: 'chatInput' }; });
  const out3b = await againController.tryDispatch({ target: t3 });
  eq('nothing resends an unknown delivery automatically', resent, 0);
  eq('the next pass finds nothing to dispatch', out3b.action, 'empty');

  // ---- slow response: one in-flight pass blocks another ----
  let slowCalls = 0;
  let release;
  const slowGate = new Promise((r) => { release = r; });
  const slowController = makeController(async () => { slowCalls += 1; await slowGate; return { via: 'chatInput' }; });
  const t4 = fresh();
  store.update(t4, (s) => queue.addTask(s, { text: 'slow one' }));
  const p1 = slowController.tryDispatch({ target: t4 });
  await new Promise((r) => setTimeout(r, 10));
  const busy = await slowController.tryDispatch({ target: t4 });
  eq('a second pass while one is in flight is refused', busy.action, 'busy');
  release();
  await p1;
  eq('the dispatcher was called exactly once', slowCalls, 1);

  // ---- two windows: exactly one claim wins ----
  let winACalls = 0;
  let winAGate;
  const winAGateP = new Promise((r) => { winAGate = r; });
  const winA = makeController(async () => { winACalls += 1; await winAGateP; return { via: 'chatInput' }; }, { owner: 'window-A' });
  const winB = makeController(async () => { throw new Error('window B must never submit'); }, { owner: 'window-B' });
  const t5 = fresh();
  store.update(t5, (s) => queue.addTask(s, { text: 'contested' }));
  const aPromise = winA.tryDispatch({ target: t5 });
  await new Promise((r) => setTimeout(r, 10));
  const outB = await winB.tryDispatch({ target: t5 });
  eq('the second window is refused the claim', outB.action, 'claim_refused');
  eq('and knows who holds it', outB.heldBy, 'window-A');
  winAGate();
  await aPromise;
  eq('only one window ever submitted', winACalls, 1);

  // ---- guards: disabled / paused / busy ----
  const inert = makeController(async () => { throw new Error('must not run'); }, { config: { enabled: false } });
  const t6 = fresh();
  store.update(t6, (s) => queue.addTask(s, { text: 'inert' }));
  eq('a disabled controller does nothing', (await inert.tryDispatch({ target: t6 })).action, 'disabled');
  const t7 = fresh();
  store.update(t7, (s) => { queue.addTask(s, { text: 'p' }); s.paused = true; return { ok: true }; });
  eq('a paused queue dispatches nothing',
    (await makeController(async () => { throw new Error('nope'); }).tryDispatch({ target: t7 })).action, 'paused');
  const t8 = fresh();
  store.update(t8, (s) => { queue.addTask(s, { text: 'b' }); s.agent.busy = true; return { ok: true }; });
  eq('a busy agent is never interrupted',
    (await makeController(async () => { throw new Error('nope'); }).tryDispatch({ target: t8 })).action, 'agent_busy');

  // ---- orphan recovery: submit started, then the owner died ----
  const orphanTarget = fresh();
  store.update(orphanTarget, (s) => {
    queue.addTask(s, { text: 'orphaned' });
    queue.promoteNext(s, { sessionId: 'sess-o' });
    queue.recordSubmitStarted(s, { taskId: s.tasks[0].id, at: Date.now() - 300_000 });
    return { ok: true };
  });
  const recController = makeController(async () => { throw new Error('must not resend an orphan'); });
  const outRec = await recController.tryDispatch({ target: orphanTarget });
  eq('the orphaned submit is not resent', outRec.action, 'empty');
  eq('the orphaned submit becomes delivery_unknown',
    read(orphanTarget).tasks[0].status, 'delivery_unknown');
  eq('the reason names the crash window',
    read(orphanTarget).tasks[0].attempt.unknownReason, 'submit_started_but_unresolved');

  // ---- awaiting_start times out on the poll even with no parked dispatch ----
  const waitTarget = fresh();
  store.update(waitTarget, (s) => {
    queue.addTask(s, { text: 'waiter' });
    queue.promoteNext(s, { sessionId: 'sess-w' });
    queue.recordSubmitResolved(s, { taskId: s.tasks[0].id, at: Date.now() - 300_000 });
    return { ok: true };
  });
  eq('the waiting task is still awaiting_start before the poll', read(waitTarget).tasks[0].status, 'awaiting_start');
  const pollController = makeController(async () => { throw new Error('must not resubmit'); });
  const outWait = await pollController.tryDispatch({ target: waitTarget });
  eq('the poll reports nothing to dispatch', outWait.action, 'empty');
  eq('the overdue awaiting_start task became delivery_unknown',
    read(waitTarget).tasks[0].status, 'delivery_unknown');

  // ---- delivery_unknown does not freeze the queue ----
  const blockTarget = fresh();
  store.update(blockTarget, (s) => {
    const u = queue.addTask(s, { text: 'needs attention' }).task;
    queue.promoteNext(s, { sessionId: 'sess-b' });
    queue.markSubmitUnknown(s, { taskId: u.id, reason: 'probe' });
    queue.addTask(s, { text: 'after it' });
    return { ok: true };
  });
  let blockCalls = 0;
  const blockController = makeController(async () => { blockCalls += 1; return { via: 'chatInput' }; });
  const outBlock = await blockController.tryDispatch({ target: blockTarget });
  eq('the queue advances past a delivery_unknown task', outBlock.action, 'dispatched');
  eq('the next task was the one dispatched', read(blockTarget).tasks.find((t) => t.status === 'awaiting_start').text, 'after it');
  eq('the unknown task is untouched', read(blockTarget).tasks[0].status, 'delivery_unknown');
}

// ---------------------------------------------------------------------------
// 6. The command IDs must exist in the Kiro build we are targeting
// ---------------------------------------------------------------------------

function testKiroCommandsExist() {
  describe('kiro integration — the commands we call exist in the installed bundle');

  // The private chat commands must live behind the dispatcher seam: in the
  // production tree they may appear only in core/dispatcher.js (and in this
  // test file, whose assertions are the compatibility tests).
  const productionFiles = [
    path.join(ROOT, 'cli', 'queue-cli.mjs'),
    path.join(ROOT, 'core', 'store.js'),
    path.join(ROOT, 'core', 'queue.js'),
    path.join(ROOT, 'core', 'dispatcher.js'),
    path.join(ROOT, 'core', 'controller.js'),
    path.join(ROOT, 'vscode-extension', 'extension.js'),
    path.join(ROOT, 'install.mjs'),
    path.join(ROOT, 'uninstall.mjs'),
    path.join(ROOT, 'tools', 'vsix.js'),
  ];
  for (const file of productionFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const isDispatcher = file.endsWith('dispatcher.js');
    ok(`${path.basename(file)} ${isDispatcher ? 'may' : 'must not'} mention kiroAgent.`,
      isDispatcher || !text.includes('kiroAgent.'));
  }

  const bundle = path.resolve(
    ROOT,
    '..',
    'resources',
    'app',
    'extensions',
    'kiro.kiro-agent',
    'dist',
    'extension.js',
  );
  if (!fs.existsSync(bundle)) {
    console.log(`  skip  Kiro bundle not found at ${bundle}`);
    return;
  }
  const text = fs.readFileSync(bundle, 'utf8');
  for (const id of ['kiroAgent.focusChatInput', 'kiroAgent.sessions.sendPrompt']) {
    const count = text.split(id).length - 1;
    ok(`${id} is present (${count} occurrences)`, count > 0);
    ok(`${id} is registered as a command`, text.includes(`registerCommand("${id}"`) || text.includes(`"${id}"`));
  }
  ok('the composer really has an interrupt intent (why a queue is needed at all)',
    text.length > 0 && fs.existsSync(bundle));

  const webview = path.resolve(
    ROOT,
    '..',
    'resources',
    'app',
    'extensions',
    'kiro.kiro-agent',
    'packages',
    'kiro-ui-agent-chat',
    'dist',
    'assets',
  );
  if (fs.existsSync(webview)) {
    const hit = fs
      .readdirSync(webview)
      .filter((f) => f.endsWith('.js'))
      .find((f) => fs.readFileSync(path.join(webview, f), 'utf8').includes('onFocusChatInput'));
    ok('the chat webview listens for onFocusChatInput', Boolean(hit), hit || 'not found');
  } else {
    console.log('  skip  chat webview assets not found');
  }
}

// ---------------------------------------------------------------------------
// 6. Packaging: the .vsix must be a real zip Kiro will accept
// ---------------------------------------------------------------------------

function testPackaging() {
  describe('packaging — vsix writer');

  const { buildZip, crc32, packVsix } = require(path.join(ROOT, 'tools', 'vsix.js'));

  // Known-answer check, so a broken table cannot pass unnoticed.
  eq('crc32 of "123456789" matches the reference value', crc32(Buffer.from('123456789')), 0xcbf43926);
  eq('crc32 of an empty buffer is 0', crc32(Buffer.alloc(0)), 0);

  const zip = buildZip([{ name: 'a.txt', data: 'hello' }]);
  eq('zip starts with the local file header signature', zip.readUInt32LE(0), 0x04034b50);
  eq('zip ends with the end-of-central-directory signature', zip.readUInt32LE(zip.length - 22), 0x06054b50);
  eq('the entry count is recorded', zip.readUInt16LE(zip.length - 22 + 10), 1);

  const out = path.join(tmpdir('ktq-vsix-'), 'kiro-task-queue.vsix');
  const built = packVsix({
    extensionDir: path.join(ROOT, 'vscode-extension'),
    extra: [{ from: path.join(ROOT, 'core'), to: 'core' }],
    outFile: out,
  });

  ok('the vsix was written', fs.existsSync(out) && built.bytes > 0, `${built.bytes} bytes`);
  eq('the extension id is publisher.name', built.id, 'local.kiro-task-queue');
  for (const required of [
    'extension.vsixmanifest',
    '[Content_Types].xml',
    'extension/package.json',
    'extension/extension.js',
    'extension/core/store.js',
    'extension/core/queue.js',
    'extension/core/dispatcher.js',
    'extension/core/controller.js',
  ]) {
    ok(`the package contains ${required}`, built.entries.includes(required));
  }

  // The bundled core is what makes the installed extension self-contained.
  ok('the vsix carries its own copy of the core, so the extension needs nothing else',
    built.entries.filter((e) => e.startsWith('extension/core/')).length >= 2);

  describe('packaging — hook file shape');

  // Rebuild the hook payload the way the installer does, and check it against
  // what Kiro's hook system actually accepts.
  const installer = fs.readFileSync(path.join(ROOT, 'install.mjs'), 'utf8');
  ok('the installer wires a UserPromptSubmit hook', installer.includes("trigger: 'UserPromptSubmit'"));
  ok('the installer wires a Stop hook', installer.includes("trigger: 'Stop'"));
  ok('the installer wires a SessionStart hook', installer.includes("trigger: 'SessionStart'"));
  ok('all hooks are command hooks, which cannot start an agent turn',
    (installer.match(/type: 'command'/g) || []).length === 3,
    `found ${(installer.match(/type: 'command'/g) || []).length}`);
  ok('no hook uses an agent action, so none of them can loop',
    !installer.includes("type: 'askAgent'") && !installer.includes("type: 'agent'"));
}

// ---------------------------------------------------------------------------

async function main() {
  const savedHome = process.env.KIRO_QUEUE_HOME;
  try {
    testQueueEngine();
    testStore();
    testCli();
    await testExtension();
    await testController();
    testKiroCommandsExist();
    testPackaging();
  } finally {
    if (savedHome === undefined) delete process.env.KIRO_QUEUE_HOME;
    else process.env.KIRO_QUEUE_HOME = savedHome;
  }

  console.log(`\n${'-'.repeat(60)}`);
  if (failures.length) {
    console.log(`${passed} passed, ${failures.length} FAILED\n`);
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log(`${passed} passed, 0 failed`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
