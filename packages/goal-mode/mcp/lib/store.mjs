/**
 * Durable, workspace-scoped storage for goal state.
 *
 * Mirrors the persistence layer of Codex's `/goal` (one goal per thread, stored
 * in SQLite) with the constraint that an MCP server cannot see the chat thread
 * id. We therefore scope one active goal per *workspace* and keep a bounded
 * history of finished goals. See README.md "Known differences from Codex".
 *
 * Zero dependencies on purpose: this file must run on a bare Node >= 18.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const STATE_VERSION = 1;
const HISTORY_LIMIT = 20;

/**
 * Bumped whenever a change makes older writers unsafe to mix with.
 * 2 = workspace attribution: every goal records the project it belongs to.
 */
export const WRITER_VERSION = 2;

/**
 * Does this directory look like a Kiro installation rather than a project?
 *
 * This matters because Kiro spawns MCP servers with `cwd: undefined`, so the
 * child inherits the Kiro process's own working directory -- the install dir --
 * for EVERY window. Using process.cwd() as the workspace key would therefore
 * silently merge the goals of every open project into one slot.
 */
export function looksLikeKiroInstallDir(dir) {
  const markers = [
    path.join(dir, 'resources', 'app', 'extensions', 'kiro.kiro-agent'),
    path.join(dir, 'Kiro.exe'),
    path.join(dir, 'resources', 'app', 'product.json'),
  ];
  return markers.some((m) => {
    try {
      return fs.existsSync(m);
    } catch {
      return false;
    }
  });
}

/**
 * Work out which workspace this call belongs to.
 *
 * Order of trust:
 *   1. KIRO_GOAL_WORKSPACE  -- pinned in a workspace-level mcp.json. Exact.
 *   2. the caller's declared workspaceRoot -- the agent knows where it is.
 *   3. process.cwd() -- only when it is not a Kiro install dir.
 *   4. unresolved -- refuse to guess rather than merge two projects.
 */
export function resolveWorkspace(declared) {
  const fromEnv = process.env.KIRO_GOAL_WORKSPACE?.trim();
  const fromArg = declared ? String(declared).trim() : '';
  const same = (a, b) => a.split(path.sep).join('/').toLowerCase() === b.split(path.sep).join('/').toLowerCase();

  if (fromEnv && fromArg && !same(path.resolve(fromEnv), path.resolve(fromArg))) {
    // Pinned to one project but asked about another. Silently preferring either
    // one is how goals leak across projects, so surface it instead.
    return {
      root: null,
      source: 'conflict',
      trusted: false,
      reason:
        `This server is pinned to ${path.resolve(fromEnv)} via KIRO_GOAL_WORKSPACE, but the call declared ${path.resolve(fromArg)}. ` +
        'Re-check which workspace you are in. If the pin is wrong, fix KIRO_GOAL_WORKSPACE in that workspace\'s .kiro/settings/mcp.json.',
    };
  }
  if (fromEnv) return { root: path.resolve(fromEnv), source: 'env', trusted: true };
  if (fromArg) return { root: path.resolve(fromArg), source: 'declared', trusted: true };
  const cwd = path.resolve(process.cwd());
  if (!looksLikeKiroInstallDir(cwd)) {
    return { root: cwd, source: 'cwd', trusted: true };
  }
  return {
    root: null,
    source: 'unresolved',
    trusted: false,
    reason:
      `The server's working directory (${cwd}) is a Kiro installation, not a project. ` +
      'Kiro starts MCP servers without a cwd, so every window would otherwise share one goal. ' +
      'Pass workspaceRoot (an absolute path) with this call, or pin KIRO_GOAL_WORKSPACE in the workspace-level .kiro/settings/mcp.json.',
  };
}

/** Backwards-compatible helper for --where and the legacy single-workspace path. */
export function resolveWorkspaceRoot() {
  return resolveWorkspace().root ?? path.resolve(process.cwd());
}

/**
 * Where state lives.
 *
 * Default is OUTSIDE the repo (`~/.kiro/goals/<name>-<hash>.json`) so goal
 * bookkeeping never shows up in `git status`. Set KIRO_GOAL_IN_REPO=1 to store
 * it at `<workspace>/.kiro/goal/state.json` instead (useful if you want the
 * goal contract reviewed in a PR).
 */
export function resolveStatePath(workspaceRoot) {
  if (!workspaceRoot) throw new Error('resolveStatePath needs a workspace root');
  if (process.env.KIRO_GOAL_IN_REPO === '1') {
    return path.join(workspaceRoot, '.kiro', 'goal', 'state.json');
  }
  const storeDir =
    process.env.KIRO_GOAL_STORE_DIR && process.env.KIRO_GOAL_STORE_DIR.trim()
      ? path.resolve(process.env.KIRO_GOAL_STORE_DIR.trim())
      : path.join(os.homedir(), '.kiro', 'goals');

  // The path IS the goal's identity, so every spelling of the same folder must
  // produce one filename: resolve away trailing separators and `..`, unify the
  // separators, and lowercase. The label is lowercased too -- otherwise
  // `D:\Code` and `D:\code` would hash the same but land in two different files
  // on a case-sensitive filesystem.
  const resolved = path.resolve(String(workspaceRoot));
  const normalised = resolved.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const hash = crypto.createHash('sha1').update(normalised).digest('hex').slice(0, 10);
  const label = (path.basename(resolved) || 'workspace').toLowerCase().replace(/[^a-z0-9._-]/g, '_').slice(0, 40);
  return path.join(storeDir, `${label}-${hash}.json`);
}

function emptyState(workspaceRoot) {
  return { version: STATE_VERSION, workspaceRoot, active: null, history: [] };
}

/**
 * The file a pre-fix install would have used: keyed on the inherited cwd, which
 * in Kiro is the install dir. Only used by the one-shot `--adopt` migration.
 */
export function legacyStatePath() {
  return resolveStatePath(path.resolve(process.cwd()));
}

export class GoalStore {
  constructor(options = {}) {
    this.workspaceRoot = options.workspaceRoot ?? resolveWorkspaceRoot();
    this.statePath = options.statePath ?? resolveStatePath(this.workspaceRoot);
  }

  read() {
    let raw;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return emptyState(this.workspaceRoot);
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // A corrupt state file must never wedge the loop. Quarantine and restart.
      try {
        fs.renameSync(this.statePath, `${this.statePath}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      return emptyState(this.workspaceRoot);
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STATE_VERSION) {
      return emptyState(this.workspaceRoot);
    }
    parsed.workspaceRoot = parsed.workspaceRoot ?? this.workspaceRoot;
    parsed.history = Array.isArray(parsed.history) ? parsed.history : [];
    return parsed;
  }

  write(state) {
    state.version = STATE_VERSION;
    // Who wrote this last. Lets `doctor` spot a stale pre-fix server process
    // still writing into the store from another Kiro window.
    state.writerVersion = WRITER_VERSION;
    if (state.history.length > HISTORY_LIMIT) {
      state.history = state.history.slice(-HISTORY_LIMIT);
    }
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.statePath); // atomic within the same directory
    return state;
  }

  /**
   * Read → mutate → write, under an exclusive lock.
   *
   * The lock matters because every Kiro window spawns its own server process,
   * and two chat tabs in one workspace share a goal. Atomic rename alone stops
   * torn files but not lost updates: two concurrent read-modify-writes would
   * silently drop one side's evidence entry or iteration count.
   */
  update(mutator) {
    return withLock(`${this.statePath}.lock`, () => {
      const state = this.read();
      const result = mutator(state);
      this.write(state);
      return result;
    });
  }

  /** Move the active goal into history (if any) and clear the slot. */
  archiveActive(state, reason) {
    if (!state.active) return null;
    const archived = { ...state.active, archivedReason: reason, archivedAtMs: Date.now() };
    state.history.push(archived);
    state.active = null;
    return archived;
  }
}

export function newGoalId() {
  return crypto.randomUUID();
}

// ---------------------------------------------------------------------------
// Cross-process mutex
// ---------------------------------------------------------------------------

const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 25;
const LOCK_MAX_WAIT_MS = 5_000;

/** Block this thread. The store API is synchronous, so the wait must be too. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Exclusive lock built on atomic create-if-absent.
 *
 * A crashed process would otherwise leave the lock forever, so a lock older
 * than LOCK_STALE_MS is taken over. Failing to acquire is not fatal: proceeding
 * unlocked is better than refusing to record evidence, and the write itself is
 * still atomic.
 */
export function withLock(lockPath, fn) {
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let fd = null;

  while (fd === null) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    } catch (err) {
      if (err.code !== 'EEXIST') break; // unwritable dir: fall through unlocked
      let age = Infinity;
      try {
        age = Date.now() - fs.statSync(lockPath).mtimeMs;
      } catch {
        continue; // holder released it between open and stat
      }
      if (age > LOCK_STALE_MS) {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          /* someone else won the race; retry */
        }
        continue;
      }
      if (Date.now() > deadline) break;
      sleepSync(LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
        fs.rmSync(lockPath, { force: true });
      } catch {
        /* best effort */
      }
    }
  }
}
