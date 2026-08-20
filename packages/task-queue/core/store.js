'use strict';
/**
 * Where the queue lives, and how to touch it safely.
 *
 * Two independent processes write this file: the hook CLI (spawned by Kiro on
 * every turn boundary) and the VS Code extension (which does the dispatching).
 * So every mutation goes through `update()`, which takes a directory lock,
 * re-reads, mutates, and renames a temp file into place. A torn read is
 * therefore impossible; a lost update is therefore impossible.
 *
 * Plain CommonJS with zero dependencies on purpose: the extension `require`s
 * this file directly and there is no build step.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const STATE_VERSION = 2;
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------------------
// Path resolution. The CLI and the extension MUST agree on this, so it lives
// in one place and both call it.
// ---------------------------------------------------------------------------

function normaliseRoot(root) {
  return String(root).split(path.sep).join('/').replace(/\/+$/, '');
}

/**
 * Stable per-workspace filename: readable label + hash so two projects with the
 * same basename never collide.
 *
 * Both halves are lower-cased. The extension gets its root from
 * `workspaceFolders[0].uri.fsPath` and the hook CLI gets it from the payload's
 * `cwd`; on Windows those can disagree on letter case for the same folder, and
 * two different filenames for one project would silently split the queue in
 * half.
 */
function workspaceKey(root) {
  const normalised = normaliseRoot(root).toLowerCase();
  const hash = crypto.createHash('sha1').update(normalised).digest('hex').slice(0, 10);
  const label = (path.basename(normalised) || 'workspace')
    .replace(/[^a-z0-9._-]/g, '_')
    .slice(0, 40);
  return `${label}-${hash}`;
}

/**
 * Resolve which project this queue belongs to.
 *
 * Order: explicit argument > KIRO_QUEUE_WORKSPACE > the `cwd` field of a hook
 * payload > process.cwd(). Kiro spawns command hooks with cwd set to the
 * workspace folder, so the last two are usually right; the env var exists for
 * the cases where they are not.
 */
function resolveWorkspaceRoot(opts = {}) {
  const candidates = [
    opts.workspaceRoot,
    process.env.KIRO_QUEUE_WORKSPACE,
    opts.cwd,
    process.cwd(),
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return path.resolve(c.trim());
  }
  return process.cwd();
}

/**
 * Resolve the state file.
 *
 * Default is outside the repo (`~/.kiro/queues/<label>-<hash>.json`) so a queue
 * never lands in someone's commit. Opt into in-repo storage by creating
 * `<root>/.kiro/queue/` or setting KIRO_QUEUE_IN_REPO=1.
 */
function resolveStatePath(root, opts = {}) {
  const override = (opts.stateFile || process.env.KIRO_QUEUE_STATE_FILE || '').trim();
  if (override) return path.resolve(override);

  const home = opts.home || process.env.KIRO_QUEUE_HOME || os.homedir();
  const inRepoDir = path.join(root, '.kiro', 'queue');
  const inRepo = path.join(inRepoDir, 'state.json');
  if (process.env.KIRO_QUEUE_IN_REPO === '1' || fs.existsSync(inRepo) || fs.existsSync(inRepoDir)) {
    return inRepo;
  }
  return path.join(home, '.kiro', 'queues', `${workspaceKey(root)}.json`);
}

/** Everything a caller needs to talk to one workspace's queue. */
function resolveTarget(opts = {}) {
  const workspaceRoot = resolveWorkspaceRoot(opts);
  const statePath = resolveStatePath(workspaceRoot, opts);
  return { workspaceRoot, statePath };
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

function emptyState(workspaceRoot) {
  return {
    version: STATE_VERSION,
    workspaceRoot: workspaceRoot || null,
    seq: 0,
    paused: false,
    agent: { busy: false, sessionId: null, lastPromptAt: null, lastStopAt: null },
    tasks: [],
    dispatch: null,
    updatedAt: null,
  };
}

/** Fill in anything a older or hand-edited file is missing, so callers can
 *  assume the shape without defensive checks everywhere. */
function normaliseState(raw, workspaceRoot) {
  const base = emptyState(workspaceRoot);
  if (!raw || typeof raw !== 'object') return base;
  const state = { ...base, ...raw };
  const rawVersion = Number.isFinite(raw.version) ? raw.version : 1;
  state.version = STATE_VERSION;
  state.workspaceRoot = raw.workspaceRoot || workspaceRoot || null;
  state.seq = Number.isFinite(raw.seq) ? raw.seq : 0;
  state.paused = raw.paused === true;
  state.agent = { ...base.agent, ...(raw.agent && typeof raw.agent === 'object' ? raw.agent : {}) };
  state.agent.busy = state.agent.busy === true;
  state.tasks = Array.isArray(raw.tasks) ? raw.tasks.filter((t) => t && typeof t === 'object') : [];
  state.dispatch = raw.dispatch && typeof raw.dispatch === 'object' ? raw.dispatch : null;
  if (rawVersion < 2) {
    // Version 1 -> 2. The migration lives in the queue module (it owns the
    // state semantics); lazy require keeps store.js self-contained otherwise.
    const { migrateV1ToV2 } = require('./queue.js');
    migrateV1ToV2(state);
  }
  return state;
}

/** Never throws. A missing file is the normal "no queue yet" case. */
function readState(statePath, workspaceRoot) {
  try {
    return normaliseState(JSON.parse(fs.readFileSync(statePath, 'utf8')), workspaceRoot);
  } catch {
    return emptyState(workspaceRoot);
  }
}

function writeStateAtomic(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, statePath);
  return state;
}

// ---------------------------------------------------------------------------
// Locking. mkdir is atomic everywhere, which is all we need.
// ---------------------------------------------------------------------------

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* spin, only on exotic runtimes */ }
  }
}

function acquireLock(statePath) {
  const lockDir = `${statePath}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lockDir), { recursive: true });
      fs.mkdirSync(lockDir);
      return lockDir;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Break a lock left behind by a killed process.
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lockDir).mtimeMs;
      } catch {
        continue;
      }
      if (age > LOCK_STALE_MS) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* raced */ }
        continue;
      }
      if (Date.now() > deadline) {
        // Better to proceed than to drop the user's task on the floor.
        return null;
      }
      sleepSync(25);
    }
  }
}

function releaseLock(lockDir) {
  if (!lockDir) return;
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* already gone */ }
}

/**
 * Read-modify-write under the lock.
 *
 * `mutator(state)` may return a result; the (possibly mutated) state is written
 * back unless the mutator returns `{ skipWrite: true }`.
 */
function update(target, mutator) {
  const { statePath, workspaceRoot } = target;
  const lock = acquireLock(statePath);
  try {
    const state = readState(statePath, workspaceRoot);
    const result = mutator(state) || {};
    if (result.skipWrite) return { state, result };
    state.workspaceRoot = state.workspaceRoot || workspaceRoot || null;
    state.updatedAt = Date.now();
    writeStateAtomic(statePath, state);
    return { state, result };
  } finally {
    releaseLock(lock);
  }
}

module.exports = {
  STATE_VERSION,
  normaliseRoot,
  workspaceKey,
  resolveWorkspaceRoot,
  resolveStatePath,
  resolveTarget,
  emptyState,
  normaliseState,
  readState,
  writeStateAtomic,
  update,
};
