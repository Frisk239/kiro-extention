/**
 * Zero-dependency test suite for the goal-mode MCP server.
 *
 *   node mcp/test/run-tests.mjs
 *
 * Uses a throwaway state directory so it never touches a real goal.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-mode-test-'));
process.env.KIRO_GOAL_STORE_DIR = path.join(tmpRoot, 'store');
process.env.KIRO_GOAL_WORKSPACE = path.join(tmpRoot, 'workspace');
fs.mkdirSync(process.env.KIRO_GOAL_WORKSPACE, { recursive: true });

const {
  GoalStore,
  resolveWorkspace,
  looksLikeKiroInstallDir,
  resolveSlot,
  sanitiseSlot,
  workspaceStateDir,
  flatStatePath,
  WORKSPACE_SLOT,
} = await import('../lib/store.mjs');
const { TOOLS_BY_NAME } = await import('../lib/tools.mjs');
const { STATUS, VERDICT, DEFAULT_MAX_ITERATIONS, advance, accountTime, markTurnEnd } = await import('../lib/goal.mjs');

const WS = process.env.KIRO_GOAL_WORKSPACE;
let store = new GoalStore({ workspaceRoot: WS });

/** Mirrors the ctx the server builds: resolve per call, one store per (workspace, slot). */
const ctx = () => ({
  resolveWorkspace,
  storeFor: (root, slot = WORKSPACE_SLOT) =>
    root === store.workspaceRoot && slot === WORKSPACE_SLOT ? store : new GoalStore({ workspaceRoot: root, slot }),
  listSlots: (root) => {
    try {
      return fs
        .readdirSync(workspaceStateDir(root))
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  },
});

function call(name, args = {}) {
  const tool = TOOLS_BY_NAME.get(name);
  assert.ok(tool, `tool ${name} should exist`);
  return tool.handler(args, ctx());
}

function reset() {
  // Clear every slot, not just the workspace one: a leftover session slot from
  // an earlier test would change what the collision warning sees.
  try {
    fs.rmSync(workspaceStateDir(WS), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(flatStatePath(WS), { force: true });
  } catch {
    /* ignore */
  }
  store = new GoalStore({ workspaceRoot: WS });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------------------

test('goal_set creates an active goal with the default iteration cap', () => {
  const res = call('goal_set', {
    objective: 'Make the checkout suite green',
    acceptanceCriteria: [{ text: 'checkout tests pass', verify: 'npm test -- checkout' }],
    constraints: ['no public API changes'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'created');
  assert.equal(res.goal.status, STATUS.ACTIVE);
  assert.equal(res.goal.maxIterations, DEFAULT_MAX_ITERATIONS);
  assert.equal(res.goal.contract.acceptanceCriteria[0].id, 'AC1');
  assert.equal(res.weakContract, false);
});

test('a goal with no acceptance criteria is flagged weak, not rejected', () => {
  reset();
  const res = call('goal_set', { objective: 'Make it faster' });
  assert.equal(res.ok, true);
  assert.equal(res.weakContract, true);
  assert.equal(res.goal.contract.acceptanceCriteria.length, 1);
  assert.match(res.statusCard, /WARNING/);
});

test('same objective updates and preserves usage; a new objective replaces and resets it', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_next');
  const before = call('goal_get').goal;
  assert.equal(before.iterations, 1);

  const updated = call('goal_set', { objective: 'A', maxIterations: 9 });
  assert.equal(updated.action, 'updated');
  assert.equal(updated.goal.iterations, 1, 'usage preserved on update');
  assert.equal(updated.goal.maxIterations, 9);

  const replaced = call('goal_set', { objective: 'B', acceptanceCriteria: [{ text: 'y' }] });
  assert.equal(replaced.action, 'replaced');
  assert.equal(replaced.goal.iterations, 0, 'usage reset on replace');
  assert.notEqual(replaced.goal.goalId, before.goalId);

  const state = store.read();
  assert.equal(state.history.at(-1).objective, 'A', 'replaced goal is archived');
});

test('goal_next returns continue and counts iterations', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x', verify: 'npm test' }] });
  const first = call('goal_next', { note: 'read the code' });
  assert.equal(first.verdict, VERDICT.CONTINUE);
  assert.equal(first.mustContinue, true);
  assert.equal(first.goal.iterations, 1);
  assert.match(first.directive, /iteration 1 of 5/);
  assert.match(first.directive, /AC1/);
  assert.match(first.directive, /npm test/);
});

test('goal_complete is refused while a criterion lacks confirmed evidence', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }, { text: 'y' }] });
  call('goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 'exit 0' });
  const res = call('goal_complete', { report: 'done I think' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'evidence_missing');
  assert.deepEqual(res.unmet.map((c) => c.id), ['AC2']);
  assert.equal(call('goal_get').goal.status, STATUS.ACTIVE);
});

test('weaker evidence does not retire a criterion', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_record_evidence', { criterionId: 'AC1', status: 'approximate', surface: 'close enough' });
  const res = call('goal_complete', { report: 'r' });
  assert.equal(res.ok, false, 'approximate evidence must not satisfy completion');
});

test('goal_complete succeeds with full confirmed coverage and reports the budget', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }, { text: 'y' }] });
  call('goal_next');
  call('goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 'npm test -> exit 0' });
  call('goal_record_evidence', { criterionId: 'AC2', status: 'confirmed', surface: 'bench 118ms' });
  const ready = call('goal_next');
  assert.equal(ready.verdict, VERDICT.READY_TO_COMPLETE);
  const res = call('goal_complete', { report: 'both criteria proven' });
  assert.equal(res.ok, true);
  assert.equal(res.goal.status, STATUS.COMPLETE);
  assert.match(res.completionBudgetReport, /iterations used: 2 of 5/);
});

test('unknown criterion ids are rejected with the known list', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  const res = call('goal_record_evidence', { criterionId: 'AC7', status: 'confirmed', surface: 's' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'unknown_criterion');
  assert.deepEqual(res.known, ['AC1']);
});

test('the iteration cap turns the goal budget_limited and refuses completion', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 2 });
  // Record evidence each round so the no-progress guard does not fire first.
  for (let i = 0; i < 2; i += 1) {
    const r = call('goal_next');
    assert.equal(r.verdict, VERDICT.CONTINUE, `iteration ${i + 1} should continue`);
    call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: `attempt ${i + 1} failed` });
  }
  const stopped = call('goal_next');
  assert.equal(stopped.verdict, VERDICT.STOP_BUDGET);
  assert.equal(stopped.mustContinue, false);
  assert.match(stopped.directive, /NOT completion/);
  assert.equal(call('goal_get').goal.status, STATUS.BUDGET_LIMITED);
});

test('full coverage on the last budget tick is ready_to_complete, not stop_budget', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 1 });
  assert.equal(call('goal_next').verdict, VERDICT.CONTINUE);
  call('goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 'npm test -> exit 0' });
  const ready = call('goal_next');
  assert.equal(ready.verdict, VERDICT.READY_TO_COMPLETE);
  assert.equal(call('goal_get').goal.status, STATUS.ACTIVE);
  const done = call('goal_complete', { report: 'proven on the last tick' });
  assert.equal(done.ok, true);
  assert.equal(done.goal.status, STATUS.COMPLETE);
});

test('the no-progress guard stops a loop that records no evidence', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 50 });
  assert.equal(call('goal_next').verdict, VERDICT.CONTINUE);
  assert.equal(call('goal_next').verdict, VERDICT.CONTINUE);
  const third = call('goal_next');
  assert.equal(third.verdict, VERDICT.STOP_NO_PROGRESS);
  assert.equal(call('goal_get').goal.status, STATUS.ACTIVE, 'no-progress is recoverable, not terminal');
});

test('recording evidence clears the no-progress counter', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 50 });
  call('goal_next');
  call('goal_next');
  call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: 'still red' });
  assert.equal(call('goal_next').verdict, VERDICT.CONTINUE);
});

test('pause stops the clock, resume restarts it without charging paused time', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], timeBudgetMinutes: 10 });

  // Simulate 30s of active work by backdating the last tick.
  const active = store.read();
  active.active.lastTickMs = Date.now() - 30_000;
  store.write(active);

  const paused = call('goal_pause');
  assert.equal(paused.goal.status, STATUS.PAUSED);
  assert.ok(paused.goal.timeUsedSeconds >= 29, `expected ~30s charged, got ${paused.goal.timeUsedSeconds}`);

  // Simulate 60s of paused time, then resume.
  const s = store.read();
  s.active.lastTickMs = Date.now() - 60_000;
  store.write(s);
  const resumed = call('goal_resume');
  assert.equal(resumed.goal.status, STATUS.ACTIVE);
  assert.ok(resumed.goal.timeUsedSeconds < 40, `paused time must not be charged, got ${resumed.goal.timeUsedSeconds}`);
});

test('goal_next on a paused goal refuses to work', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_pause');
  const res = call('goal_next');
  assert.equal(res.verdict, VERDICT.STOP_PAUSED);
  assert.equal(res.goal.iterations, 0, 'a paused goal must not burn an iteration');
});

test('resume refuses while a budget-limited goal is still over budget, and works with extraIterations', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 1 });
  call('goal_next');
  call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: 'red' });
  assert.equal(call('goal_next').verdict, VERDICT.STOP_BUDGET);

  const refused = call('goal_resume');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'budget_still_exhausted');

  const ok = call('goal_resume', { extraIterations: 3 });
  assert.equal(ok.ok, true);
  assert.equal(ok.goal.status, STATUS.ACTIVE);
  assert.equal(ok.goal.maxIterations, 4);
});

test('a stale goalId cannot mutate the current goal', () => {
  reset();
  const first = call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_set', { objective: 'B', acceptanceCriteria: [{ text: 'y' }] });
  const res = call('goal_record_evidence', {
    goalId: first.goal.goalId,
    criterionId: 'AC1',
    status: 'confirmed',
    surface: 's',
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'stale_goal');
  assert.equal(call('goal_get').goal.evidence.length, 0);
});

test('goal_block records the blocker and is terminal', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  const res = call('goal_block', {
    attemptedPaths: ['patched the cache', 'raised the pool size'],
    blocker: 'the benchmark fixture is missing',
    neededInput: 'a copy of the production trace',
  });
  assert.equal(res.ok, true);
  assert.equal(res.goal.status, STATUS.BLOCKED);
  assert.match(res.statusCard, /benchmark fixture is missing/);
  assert.equal(call('goal_next').verdict, VERDICT.STOP_TERMINAL);
});

test('goal_clear archives the goal and leaves the slot empty', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  const res = call('goal_clear');
  assert.equal(res.cleared, true);
  assert.equal(call('goal_get').goal, null);
  assert.equal(store.read().history.at(-1).archivedReason, 'cleared');
});

test('a partial update merges the contract instead of dropping criteria', () => {
  reset();
  call('goal_set', {
    objective: 'A',
    acceptanceCriteria: [{ text: 'tests pass', verify: 'npm test' }, { text: 'p95 under 120ms', verify: 'npm run bench' }],
  });
  call('goal_record_evidence', { criterionId: 'AC2', status: 'confirmed', surface: 'bench 118ms' });

  const res = call('goal_set', { objective: 'A', constraints: ['no public API changes'] });
  assert.equal(res.action, 'updated');
  assert.equal(res.goal.contract.acceptanceCriteria.length, 2, 'criteria must survive a constraints-only update');
  assert.equal(res.goal.contract.acceptanceCriteria[1].verify, 'npm run bench');
  assert.deepEqual(res.goal.contract.constraints, ['no public API changes']);
  assert.equal(res.goal.contract.weak, false);
  assert.equal(
    res.goal.coverage.find((c) => c.id === 'AC2').satisfied,
    true,
    'evidence recorded against AC2 must still count after the merge',
  );
});

test('strongestEvidence reports the strongest entry, not the latest', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_record_evidence', { criterionId: 'AC1', status: 'approximate', surface: 'close' });
  call('goal_record_evidence', { criterionId: 'AC1', status: 'blocked', surface: 'could not rerun' });
  const cov = call('goal_get').goal.coverage[0];
  assert.equal(cov.strongestEvidence, 'approximate');
  assert.equal(cov.satisfied, false);
  assert.equal(cov.evidenceCount, 2);
});

test('goal_next with no goal tells the model to stand down', () => {
  reset();
  const res = call('goal_next');
  assert.equal(res.verdict, VERDICT.NO_GOAL);
  assert.match(res.directive, /No goal is active/);
});

test('a corrupt state file is quarantined instead of wedging the loop', () => {
  reset();
  fs.mkdirSync(path.dirname(store.statePath), { recursive: true });
  fs.writeFileSync(store.statePath, '{not json', 'utf8');
  const fresh = new GoalStore({ workspaceRoot: WS });
  const state = fresh.read();
  assert.equal(state.active, null);
  const quarantined = fs.readdirSync(path.dirname(store.statePath)).filter((f) => f.includes('.corrupt-'));
  assert.ok(quarantined.length >= 1, 'the bad file should be renamed aside');
});

test('state survives a round trip through disk', () => {
  reset();
  call('goal_set', { objective: 'Persisted objective', acceptanceCriteria: [{ text: 'x', verify: 'cmd' }] });
  call('goal_record_evidence', { criterionId: 'AC1', status: 'support_only', surface: 'partial' });
  const reopened = new GoalStore({ workspaceRoot: WS }).read();
  assert.equal(reopened.active.objective, 'Persisted objective');
  assert.equal(reopened.active.evidence.length, 1);
});

// --- interruption and idle time --------------------------------------------

test('an idle gap is capped instead of charged in full', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], timeBudgetMinutes: 10 });

  // Simulate the abort case: killed the turn, came back an hour later.
  const s = store.read();
  s.active.lastTickMs = Date.now() - 3600_000;
  store.write(s);

  const res = call('goal_next');
  const goal = call('goal_get').goal;
  assert.equal(res.verdict, VERDICT.CONTINUE, 'an hour of idling must not blow the budget');
  assert.ok(goal.timeUsedSeconds <= 300, `charged ${goal.timeUsedSeconds}s, expected <= 300`);
  assert.ok(store.read().active.idleSecondsNotCharged >= 3000, 'the uncharged remainder is recorded');
});

test('markTurnEnd freezes the clock so the gap after a turn is free', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], timeBudgetMinutes: 10 });
  call('goal_next');

  // Turn ends now; hook fires.
  const s1 = store.read();
  markTurnEnd(s1.active);
  const charged = s1.active.timeUsedSeconds;
  assert.ok(s1.active.lastTurnEndedAtMs > 0);
  // Ten minutes pass with nobody working.
  s1.active.lastTickMs = Date.now() - 600_000;
  store.write(s1);
  markTurnEnd(store.read().active); // second freeze charges the cap at most

  const s2 = store.read();
  s2.active.lastTickMs = Date.now();
  store.write(s2);
  call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: 'still red' });
  assert.equal(call('goal_next').verdict, VERDICT.CONTINUE);
  assert.ok(call('goal_get').goal.timeUsedSeconds < charged + 600, 'idle time between turns is not billed in full');
});

test('an aborted run keeps its state and resume is idempotent on an active goal', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_next');
  call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: 'attempt 1' });
  // A killed turn writes nothing: state is whatever the last tool call left.
  const before = call('goal_get').goal;
  assert.equal(before.status, STATUS.ACTIVE);
  assert.equal(before.iterations, 1);

  const resumed = call('goal_resume');
  assert.equal(resumed.ok, true, 'resume must work on a goal that was never paused');
  assert.equal(resumed.goal.status, STATUS.ACTIVE);
  assert.equal(resumed.goal.iterations, 1, 'resume does not reset progress');
  assert.equal(resumed.goal.evidence.length, 1, 'evidence survives');
});

test('concurrent updates do not lose each other', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  // Two stores on the same file, interleaved the way two windows would be.
  const s1 = new GoalStore({ workspaceRoot: WS });
  const s2 = new GoalStore({ workspaceRoot: WS });
  s1.update((st) => st.active.evidence.push({ seq: 1, criterionId: 'AC1', status: 'failed', surface: 'from s1' }));
  s2.update((st) => st.active.evidence.push({ seq: 2, criterionId: 'AC1', status: 'failed', surface: 'from s2' }));
  const evidence = store.read().active.evidence;
  assert.equal(evidence.length, 2, 'both writes survived');
  assert.deepEqual(evidence.map((e) => e.surface), ['from s1', 'from s2']);
});

test('a stale lock is taken over rather than blocking forever', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  const lock = `${store.statePath}.lock`;
  fs.writeFileSync(lock, 'dead process\n');
  fs.utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  const started = Date.now();
  const res = call('goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 'went through' });
  assert.equal(res.ok, true);
  assert.ok(Date.now() - started < 4000, 'must not wait out the full timeout on a stale lock');
  assert.equal(fs.existsSync(lock), false, 'lock released afterwards');
});

// --- workspace attribution -------------------------------------------------
// Regression tests for the real bug found on install: Kiro spawns MCP servers
// with no cwd, so every window inherited the Kiro install dir and shared one
// goal slot across projects.

test('every spelling of the same folder maps to one state file', () => {
  const base = path.join(tmpRoot, 'ws-spelling');
  const variants = [
    base,
    `${base}${path.sep}`,
    base.replace(/\\/g, '/'),
    base.toUpperCase(),
    path.join(base, 'sub', '..'),
  ];
  const files = new Set(variants.map((v) => new GoalStore({ workspaceRoot: v }).statePath));
  assert.equal(files.size, 1, `expected one file, got: ${[...files].join(' | ')}`);
});

test('different folders, including a subfolder, get different state files', () => {
  const a = new GoalStore({ workspaceRoot: path.join(tmpRoot, 'proj') }).statePath;
  const sub = new GoalStore({ workspaceRoot: path.join(tmpRoot, 'proj', 'app') }).statePath;
  const b = new GoalStore({ workspaceRoot: path.join(tmpRoot, 'other') }).statePath;
  assert.equal(new Set([a, sub, b]).size, 3, 'a subfolder is its own workspace');
});

test('advance records the verdict so the Stop hook can tell an interrupted loop apart', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 1 });
  call('goal_next');
  assert.equal(store.read().active.lastVerdict, 'continue', 'mid-loop');
  call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: 'red' });
  call('goal_next');
  assert.equal(store.read().active.lastVerdict, 'stop_budget', 'finished, not interrupted');
});

test('the auto-resume budget is spent, then earned back by progress or by the user', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 50 });
  call('goal_next');

  const s = store.read();
  s.active.autoContinuations = 3;
  store.write(s);
  assert.equal(store.read().active.autoContinuations, 3);

  call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: 'attempt' });
  assert.equal(store.read().active.autoContinuations, 0, 'evidence earns the allowance back');

  const s2 = store.read();
  s2.active.autoContinuations = 3;
  s2.active.status = STATUS.PAUSED;
  store.write(s2);
  call('goal_resume');
  assert.equal(store.read().active.autoContinuations, 0, 'an explicit resume starts fresh');
});

// --- /goal change ----------------------------------------------------------

test('goal_amend keeps the iteration count, the ledger and the goal id', () => {
  reset();
  const created = call('goal_set', { objective: 'Old target', acceptanceCriteria: [{ text: 'x', verify: 'npm test' }] });
  call('goal_next');
  call('goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 'exit 0' });

  const res = call('goal_amend', { reason: 'scope moved to the checkout path', objective: 'New target' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.changed, ['objective']);
  assert.equal(res.goal.goalId, created.goal.goalId, 'same goal');
  assert.equal(res.goal.objective, 'New target');
  assert.equal(res.goal.iterations, 1, 'iteration count survives');
  assert.equal(res.goal.evidence.length, 1, 'ledger survives');
  assert.equal(res.goal.coverage[0].satisfied, true, 'criteria untouched, so evidence still counts');
  assert.equal(res.orphanedEvidence, 0);
  assert.equal(res.goal.amendments.length, 1);
  assert.equal(res.goal.amendments[0].previousObjective, 'Old target');
  assert.equal(res.goal.amendments[0].atIteration, 1);
});

test('replacing the criteria orphans evidence instead of silently reusing it', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'old thing' }] });
  call('goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 'proved the old thing' });
  assert.equal(call('goal_get').goal.coverage[0].satisfied, true);

  const res = call('goal_amend', {
    reason: 'the old criterion was wrong',
    acceptanceCriteria: [{ text: 'brand new thing A' }, { text: 'brand new thing B' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.goal.coverage.length, 2);
  assert.equal(
    res.goal.coverage.filter((c) => c.satisfied).length,
    0,
    'old evidence must not launder into the new criteria',
  );
  // AC1 still exists as an id, so that entry is not orphaned -- but it no longer
  // proves the new AC1, which is why coverage went back to zero.
  assert.equal(res.goal.evidence.length, 1, 'the entry is kept for the record');

  const refused = call('goal_complete', { report: 'surely done' });
  assert.equal(refused.ok, false, 'completion must be refused again after the target moved');
});

test('evidence pointing at a criterion that no longer exists is flagged orphaned', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'one' }, { text: 'two' }] });
  call('goal_record_evidence', { criterionId: 'AC2', status: 'confirmed', surface: 'proved two' });

  const res = call('goal_amend', { reason: 'dropped the second criterion', acceptanceCriteria: [{ text: 'one only' }] });
  assert.equal(res.orphanedEvidence, 1, 'AC2 is gone, so its evidence is orphaned');
  assert.equal(res.goal.coverage.length, 1);
  assert.match(res.note, /no longer match/);
});

test('goal_amend needs a reason and at least one changed field', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  const res = call('goal_amend', { reason: 'just because' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'nothing_to_change');
});

test('raising the cap by amendment revives a budget-limited goal', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }], maxIterations: 1 });
  call('goal_next');
  call('goal_record_evidence', { criterionId: 'AC1', status: 'failed', surface: 'red' });
  assert.equal(call('goal_next').verdict, VERDICT.STOP_BUDGET);
  assert.equal(call('goal_get').goal.status, STATUS.BUDGET_LIMITED);

  const res = call('goal_amend', { reason: 'needs more room', maxIterations: 10 });
  assert.equal(res.goal.status, STATUS.ACTIVE);
  assert.equal(res.goal.iterations, 2, 'progress is not reset');
});

test('a completed goal cannot be amended', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 's' });
  call('goal_complete', { report: 'done' });
  const res = call('goal_amend', { reason: 'one more thing', objective: 'B' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'already_terminal');
});

test('a Kiro install dir is recognised and refused as a workspace', () => {
  const fake = path.join(tmpRoot, 'fake-kiro-install');
  fs.mkdirSync(path.join(fake, 'resources', 'app', 'extensions', 'kiro.kiro-agent'), { recursive: true });
  assert.equal(looksLikeKiroInstallDir(fake), true);
  assert.equal(looksLikeKiroInstallDir(path.join(tmpRoot, 'workspace')), false);
});

test('resolveWorkspace prefers env, then the declared root, then cwd', () => {
  const saved = process.env.KIRO_GOAL_WORKSPACE;
  assert.equal(resolveWorkspace().source, 'env');
  assert.equal(resolveWorkspace().root, path.resolve(saved));

  delete process.env.KIRO_GOAL_WORKSPACE;
  try {
    const declared = resolveWorkspace('D:\\code\\some-project');
    assert.equal(declared.source, 'declared');
    assert.equal(declared.root, path.resolve('D:\\code\\some-project'));
    assert.equal(resolveWorkspace().source, 'cwd', 'a normal cwd is still usable');
  } finally {
    process.env.KIRO_GOAL_WORKSPACE = saved;
  }
});

test('tools refuse to guess when the workspace cannot be resolved', () => {
  const saved = process.env.KIRO_GOAL_WORKSPACE;
  delete process.env.KIRO_GOAL_WORKSPACE;
  const savedCwd = process.cwd();
  const fake = path.join(tmpRoot, 'fake-kiro-install');
  fs.mkdirSync(path.join(fake, 'resources', 'app', 'extensions', 'kiro.kiro-agent'), { recursive: true });
  process.chdir(fake);
  try {
    const res = call('goal_get');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'workspace_unresolved');
    assert.equal(res.retryWith, 'workspaceRoot');
    assert.match(res.message, /Kiro installation/);

    const set = call('goal_set', { objective: 'should not be created', acceptanceCriteria: [{ text: 'x' }] });
    assert.equal(set.ok, false, 'a goal must never be created into an ambiguous slot');
    assert.equal(set.error, 'workspace_unresolved');
  } finally {
    process.chdir(savedCwd);
    process.env.KIRO_GOAL_WORKSPACE = saved;
  }
});

test('goal_set stamps the goal with its workspace, and goal_get reports the source', () => {
  reset();
  const res = call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  assert.equal(res.goal.workspaceRoot, path.resolve(WS));
  const got = call('goal_get');
  assert.equal(got.workspace.root, path.resolve(WS));
  assert.equal(got.workspace.resolvedFrom, 'env');
  assert.equal(got.workspaceMismatch, undefined);
});

test("a goal from another workspace is reported, never acted on, and never mutated", () => {
  reset();
  call('goal_set', { objective: 'Belongs to project A', acceptanceCriteria: [{ text: 'x' }] });

  // Hand-edit the stored attribution to simulate the shared-file situation:
  // this store now holds a goal that another project created.
  const s = store.read();
  s.active.workspaceRoot = 'D:\\code\\other-project';
  store.write(s);
  const iterationsBefore = s.active.iterations;

  const got = call('goal_get');
  assert.ok(got.workspaceMismatch, 'goal_get must warn');
  assert.match(got.workspaceMismatch, /other-project/);

  const next = call('goal_next');
  assert.equal(next.ok, false);
  assert.equal(next.error, 'workspace_mismatch');
  assert.equal(next.verdict, VERDICT.NO_GOAL);
  assert.equal(next.mustContinue, false);
  assert.equal(store.read().active.iterations, iterationsBefore, 'must not burn the other project\'s budget');

  for (const [tool, args] of [
    ['goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 's' }],
    ['goal_complete', { report: 'r' }],
    ['goal_block', { attemptedPaths: ['p'], blocker: 'b', neededInput: 'n' }],
    ['goal_pause', {}],
    ['goal_resume', {}],
    ['goal_clear', {}],
  ]) {
    const res = call(tool, args);
    assert.equal(res.ok, false, `${tool} must refuse`);
    assert.equal(res.error, 'workspace_mismatch', `${tool} wrong error: ${res.error}`);
  }
  assert.equal(store.read().active.evidence.length, 0, 'nothing was written');
  assert.equal(store.read().active.status, STATUS.ACTIVE, 'status untouched');
});

test('a goal with no workspace attribution is refused, not trusted', () => {
  reset();
  call('goal_set', { objective: 'Written by an old server', acceptanceCriteria: [{ text: 'x' }] });

  // Reproduce what a pre-fix server left behind: no workspaceRoot on the goal.
  const s = store.read();
  delete s.active.workspaceRoot;
  store.write(s);

  const got = call('goal_get');
  assert.ok(got.workspaceMismatch, 'goal_get must warn');
  assert.match(got.workspaceMismatch, /no workspace attribution/);

  const next = call('goal_next');
  assert.equal(next.ok, false, 'an unattributed goal must not drive the loop');
  assert.equal(next.error, 'workspace_mismatch');
  assert.equal(store.read().active.iterations, 0, 'and must not burn its budget');

  for (const [tool, args] of [
    ['goal_record_evidence', { criterionId: 'AC1', status: 'confirmed', surface: 's' }],
    ['goal_complete', { report: 'r' }],
    ['goal_amend', { reason: 'r', objective: 'B' }],
  ]) {
    assert.equal(call(tool, args).error, 'workspace_mismatch', `${tool} must refuse`);
  }
});

test('state records which writer version last touched it', () => {
  reset();
  call('goal_set', { objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  assert.equal(store.read().writerVersion, 2, 'so doctor can spot a stale server writing here');
});

test('a pinned server refuses a call that declares a different workspace', () => {
  const res = call('goal_get', { workspaceRoot: path.join(tmpRoot, 'somewhere-else') });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'workspace_unresolved');
  assert.match(res.message, /pinned to/);
});

test('two workspaces get independent goals', () => {
  reset();
  // Mirrors the real global-mcp.json deployment: no pin, so the agent's
  // declared workspaceRoot is what separates the projects.
  const saved = process.env.KIRO_GOAL_WORKSPACE;
  delete process.env.KIRO_GOAL_WORKSPACE;
  try {
    twoWorkspaceBody();
  } finally {
    process.env.KIRO_GOAL_WORKSPACE = saved;
  }
});

function twoWorkspaceBody() {
  const a = path.join(tmpRoot, 'ws-a');
  const b = path.join(tmpRoot, 'ws-b');
  call('goal_set', { workspaceRoot: a, objective: 'Goal A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_set', { workspaceRoot: b, objective: 'Goal B', acceptanceCriteria: [{ text: 'y' }] });

  assert.equal(call('goal_get', { workspaceRoot: a }).goal.objective, 'Goal A');
  assert.equal(call('goal_get', { workspaceRoot: b }).goal.objective, 'Goal B');

  call('goal_record_evidence', { workspaceRoot: a, criterionId: 'AC1', status: 'confirmed', surface: 'only A' });
  assert.equal(call('goal_get', { workspaceRoot: a }).goal.evidence.length, 1);
  assert.equal(call('goal_get', { workspaceRoot: b }).goal.evidence.length, 0, 'B must be untouched');
}

// --- slots: one goal per chat session -------------------------------------
// The bug these close: every chat tab in a workspace shared one goal slot, so
// four projects' goals serially overwrote each other in a single file.

test('slot resolution prefers an explicit slot, then the session, then the shared slot', () => {
  assert.deepEqual(resolveSlot({ slot: 'Frontend', sessionId: 'sess_abc' }), { slot: 'frontend', source: 'explicit' });
  assert.deepEqual(resolveSlot({ sessionId: 'sess_ABC-123' }), { slot: 'sess_abc-123', source: 'session' });
  assert.deepEqual(resolveSlot({}), { slot: WORKSPACE_SLOT, source: 'fallback' });
  assert.deepEqual(resolveSlot(), { slot: WORKSPACE_SLOT, source: 'fallback' });
});

test('slot names are reduced to safe filenames', () => {
  assert.equal(sanitiseSlot('  My Goal!  '), 'my-goal');
  assert.equal(sanitiseSlot('../../etc/passwd'), 'etc-passwd', 'separators replaced, leading dots dropped');
  assert.equal(sanitiseSlot('..'), WORKSPACE_SLOT, 'a dots-only slot cannot escape anywhere');
  assert.equal(sanitiseSlot('.hidden'), 'hidden', 'no hidden files');
  assert.equal(sanitiseSlot('///'), WORKSPACE_SLOT, 'nothing usable falls back to the shared slot');
  assert.equal(sanitiseSlot(''), WORKSPACE_SLOT);
  assert.equal(sanitiseSlot('x'.repeat(200)).length, 64, 'capped');
});

test('two sessions in one workspace keep independent goals', () => {
  reset();
  const a = 'sess_11111111-1111-4111-8111-111111111111';
  const b = 'sess_22222222-2222-4222-8222-222222222222';

  call('goal_set', { sessionId: a, objective: 'Tab A goal', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_set', { sessionId: b, objective: 'Tab B goal', acceptanceCriteria: [{ text: 'y' }] });

  assert.equal(call('goal_get', { sessionId: a }).goal.objective, 'Tab A goal');
  assert.equal(call('goal_get', { sessionId: b }).goal.objective, 'Tab B goal');

  // The decisive check: A's work must not touch B.
  call('goal_next', { sessionId: a });
  call('goal_record_evidence', { sessionId: a, criterionId: 'AC1', status: 'confirmed', surface: 'only A' });

  const goalA = call('goal_get', { sessionId: a }).goal;
  const goalB = call('goal_get', { sessionId: b }).goal;
  assert.equal(goalA.iterations, 1);
  assert.equal(goalA.evidence.length, 1);
  assert.equal(goalB.iterations, 0, "B's budget untouched");
  assert.equal(goalB.evidence.length, 0, "B's ledger untouched");
  assert.notEqual(goalA.goalId, goalB.goalId);
});

test('each slot gets its own file and its own lock', () => {
  reset();
  const dir = workspaceStateDir(WS);
  call('goal_set', { sessionId: 'sess_aaaa', objective: 'A', acceptanceCriteria: [{ text: 'x' }] });
  call('goal_set', { slot: 'named', objective: 'B', acceptanceCriteria: [{ text: 'y' }] });
  call('goal_set', { objective: 'C', acceptanceCriteria: [{ text: 'z' }] });

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(files, ['named.json', 'sess_aaaa.json', 'workspace.json']);
});

test('an explicit slot lets another tab deliberately pick up the same goal', () => {
  reset();
  call('goal_set', { sessionId: 'sess_first', slot: 'shared-work', objective: 'Handover', acceptanceCriteria: [{ text: 'x' }] });
  // A different session, same explicit slot -> same goal.
  const seen = call('goal_get', { sessionId: 'sess_second', slot: 'shared-work' });
  assert.equal(seen.goal.objective, 'Handover');
  assert.equal(seen.slot.name, 'shared-work');
  assert.equal(seen.slot.resolvedFrom, 'explicit');
});

test('falling back to the shared slot warns once session slots exist', () => {
  reset();
  // No session slots yet: no warning, because sharing is not yet ambiguous.
  call('goal_set', { objective: 'Shared', acceptanceCriteria: [{ text: 'x' }] });
  assert.equal(call('goal_get').slotWarning, undefined);

  call('goal_set', { sessionId: 'sess_somebody', objective: 'Session goal', acceptanceCriteria: [{ text: 'y' }] });

  const res = call('goal_get');
  assert.ok(res.slotWarning, 'a bare call must now be flagged');
  assert.match(res.slotWarning, /sessionId/);
  assert.equal(res.slot.resolvedFrom, 'fallback');
  assert.equal(call('goal_get', { sessionId: 'sess_somebody' }).slotWarning, undefined, 'a scoped call is fine');
});

test('a pre-slot flat state file is carried into the workspace slot without being destroyed', () => {
  reset();
  const flat = flatStatePath(WS);
  const dir = workspaceStateDir(WS);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(flat), { recursive: true });
  fs.writeFileSync(
    flat,
    JSON.stringify({
      version: 1,
      workspaceRoot: WS,
      active: {
        goalId: 'legacy-goal',
        objective: 'Written before slots existed',
        workspaceRoot: WS,
        contract: { acceptanceCriteria: [{ id: 'AC1', text: 'x', verify: '' }], constraints: [], boundaries: [], iterationPolicy: 'p', blockedStopCondition: 'b' },
        status: 'active',
        maxIterations: 5,
        timeBudgetSeconds: null,
        iterations: 3,
        timeUsedSeconds: 10,
        lastTickMs: Date.now(),
        evidence: [{ seq: 1, criterionId: 'AC1', status: 'failed', surface: 'old attempt' }],
        iterationLog: [],
        consecutiveNoProgress: 0,
        evidenceCountAtLastNext: 1,
        terminal: null,
      },
      history: [],
    }),
    'utf8',
  );

  const adopted = new GoalStore({ workspaceRoot: WS, slot: WORKSPACE_SLOT });
  assert.equal(adopted.adoptedFromFlatFile, flat, 'the adoption is reported');
  assert.equal(adopted.read().active.objective, 'Written before slots existed');
  assert.equal(adopted.read().active.iterations, 3, 'progress carried over');
  assert.ok(fs.existsSync(flat), 'the old file is left alone, not moved');
  assert.ok(fs.existsSync(path.join(dir, 'workspace.json')), 'and now lives in the slot');

  // Idempotent: a second store does not re-copy over newer content.
  const again = new GoalStore({ workspaceRoot: WS, slot: WORKSPACE_SLOT });
  assert.equal(again.adoptedFromFlatFile, undefined);
});

test('advance() is pure enough to drive without the store', () => {
  const goal = {
    goalId: 'g',
    objective: 'o',
    contract: { acceptanceCriteria: [{ id: 'AC1', text: 't', verify: '' }], constraints: [], boundaries: [], iterationPolicy: 'p', blockedStopCondition: 'b' },
    status: STATUS.ACTIVE,
    maxIterations: 1,
    timeBudgetSeconds: null,
    iterations: 0,
    timeUsedSeconds: 0,
    lastTickMs: Date.now(),
    evidence: [],
    iterationLog: [],
    consecutiveNoProgress: 0,
    evidenceCountAtLastNext: 0,
    terminal: null,
  };
  assert.equal(advance(goal).verdict, VERDICT.CONTINUE);
  accountTime(goal);
  assert.equal(goal.iterations, 1);
});

// ---------------------------------------------------------------------------

let passed = 0;
const failures = [];
for (const { name, fn } of tests) {
  try {
    fn();
    passed += 1;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n       ${err.message.split('\n')[0]}\n`);
  }
}

fs.rmSync(tmpRoot, { recursive: true, force: true });

process.stdout.write(`\n${passed}/${tests.length} passed\n`);
if (failures.length) {
  process.stdout.write(`\nFailures:\n`);
  for (const f of failures) process.stdout.write(`\n--- ${f.name}\n${f.err.stack}\n`);
  process.exit(1);
}
