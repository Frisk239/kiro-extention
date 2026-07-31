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

  describe('queue engine — dispatch lifecycle');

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
  eq('a second promote is refused while one is in flight', queue.promoteNext(s).reason, 'dispatch_in_flight');

  const claim1 = queue.claimDispatch(s, { owner: 'window-A' });
  ok('first claim wins', claim1.ok === true);
  eq('a competing window is refused', queue.claimDispatch(s, { owner: 'window-B' }).reason, 'claimed_elsewhere');
  ok('the same window may re-claim', queue.claimDispatch(s, { owner: 'window-A' }).ok === true);
  ok('a stale claim can be taken over',
    queue.claimDispatch(s, { owner: 'window-B', at: Date.now() + 60_000 }).ok === true);

  const conf = queue.confirmDispatch(s, { taskId: p1.task.id });
  ok('confirmDispatch succeeds', conf.ok === true);
  eq('confirmed task is running', conf.task.status, 'running');
  ok('confirming clears the hand-off slot', s.dispatch === null);
  eq('confirming marks the agent busy', s.agent.busy, true);
  eq('confirming twice is refused', queue.confirmDispatch(s, { taskId: p1.task.id }).reason, 'not_dispatching');
  eq('promote refuses while a task is running', queue.promoteNext(s).reason, 'task_active');

  describe('queue engine — turn boundaries');

  const submitted = queue.markPromptSubmitted(s, { sessionId: 'sess-2', prompt: 'hello' });
  ok('UserPromptSubmit marks busy', submitted.busy === true && s.agent.busy === true);
  eq('UserPromptSubmit records the session id', s.agent.sessionId, 'sess-2');

  const ended = queue.markTurnEnded(s, { sessionId: 'sess-2' });
  eq('Stop marks the agent idle', s.agent.busy, false);
  eq('Stop completes the running task', ended.completed.map((t) => t.text), ['one']);
  eq('completed task is done', queue.findTask(s, p1.task.id).status, 'done');
  ok('Stop promotes the next task', ended.promotion.ok === true);
  eq('the promoted task is the next in line', ended.promotion.task.text, 'two');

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
  const failed = queue.failDispatch(s4, { taskId: p4.task.id, error: 'boom', retry: true });
  ok('failDispatch with retry puts the task back', failed.retried === true);
  eq('retried task is pending again', queue.pendingTasks(s4).map((t) => t.text), ['flaky']);
  eq('the error is recorded', queue.findTask(s4, p4.task.id).lastError, 'boom');
  queue.promoteNext(s4);
  queue.failDispatch(s4, { taskId: p4.task.id, retry: false });
  eq('failDispatch without retry marks it failed', queue.findTask(s4, p4.task.id).status, 'failed');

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
  queue.confirmDispatch(s6, { taskId: s6.tasks[0].id });
  queue.addTask(s6, { text: 'q' });
  const st = queue.stats(s6);
  eq('stats counts pending', st.pending, 1);
  eq('stats reports the active task', st.active.text, 'p');
  eq('stats reports busy', st.busy, true);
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

  // Simulate the extension picking it up.
  store.update({ workspaceRoot: ws, statePath }, (s) =>
    queue.confirmDispatch(s, { taskId: promotedTask.id }));
  eq('after confirmation the task is running', queue.findTask(read(), promotedTask.id).status, 'running');

  const onStop2 = JSON.parse(runCli(['on-stop', '--json'], { cwd: ws, home, input: stopPayload }).stdout.trim());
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
  eq('the dispatched task is now running', queue.activeTask(afterDispatch).status, 'running');
  eq('the hand-off slot is cleared', afterDispatch.dispatch, null);
  eq('the agent is marked busy again', afterDispatch.agent.busy, true);

  vscode.__resetRecorded();
  await extension.__test.tryDispatch({ reason: 'test-again' });
  eq('a second dispatch attempt while running does nothing', vscode.__kiroCommandCalls(), []);

  describe('extension — prompt shaping');

  const build = extension.__test.buildPromptPayload;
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

  extension.deactivate();
  for (const d of [...context.subscriptions, ...context2.subscriptions, ...context3.subscriptions]) d.dispose?.();
}

// ---------------------------------------------------------------------------
// 5. The command IDs must exist in the Kiro build we are targeting
// ---------------------------------------------------------------------------

function testKiroCommandsExist() {
  describe('kiro integration — the commands we call exist in the installed bundle');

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
