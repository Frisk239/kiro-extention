/**
 * Find the main session whose context the aux session should inherit.
 *
 * Getting this wrong is the worst failure mode of the whole feature -- you would
 * silently inherit some other window's conversation. This user really does run
 * several Kiro windows on one folder (4 concurrent `in_progress` sessions were
 * observed in `d:\Tools\Kiro`), so precision matters more than convenience.
 *
 * Order of trust:
 *   1. `sessionPanels.focused` from kiro-agent's own memento -- authoritative.
 *   2. The hashed workspace directory, ranked by liveness then mtime.
 *   3. A full scan matching `session.json.workspacePaths` -- survives a change
 *      to Kiro's hashing.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function statOr(file, fallback) {
  try {
    return fs.statSync(file);
  } catch {
    return fallback;
  }
}

function normalisePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** Does this session's own metadata claim the given workspace root? */
function claimsWorkspace(meta, root) {
  const wanted = normalisePath(root);
  const list = Array.isArray(meta?.workspacePaths) ? meta.workspacePaths : [];
  return list.some((p) => normalisePath(p) === wanted);
}

function describeSession(dir, id) {
  const meta = readJson(path.join(dir, 'session.json'));
  const messages = path.join(dir, 'messages.jsonl');
  const st = statOr(messages, null);
  return {
    id,
    dir,
    messagesFile: messages,
    exists: st !== null,
    bytes: st ? st.size : 0,
    mtimeMs: st ? st.mtimeMs : 0,
    meta,
    title: typeof meta?.title === 'string' ? meta.title : '',
    status: typeof meta?.status === 'string' ? meta.status : '',
    modelId: typeof meta?.modelId === 'string' ? meta.modelId : '',
    workspacePaths: Array.isArray(meta?.workspacePaths) ? meta.workspacePaths : [],
  };
}

function listDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Sessions under the hashed directory for this workspace. */
function listByHash(home, root) {
  const wsDir = paths.workspaceSessionsDir(home, root);
  const out = [];
  for (const entry of listDirSafe(wsDir)) {
    if (!entry.isDirectory() || !paths.isSessionId(entry.name)) continue;
    out.push(describeSession(path.join(wsDir, entry.name), entry.name));
  }
  return out;
}

/** Sessions anywhere under `~/.kiro/sessions` that claim this workspace. */
function listByScan(home, root) {
  const base = paths.sessionsRoot(home);
  const out = [];
  for (const bucket of listDirSafe(base)) {
    if (!bucket.isDirectory()) continue;
    const bucketDir = path.join(base, bucket.name);
    for (const entry of listDirSafe(bucketDir)) {
      if (!entry.isDirectory() || !paths.isSessionId(entry.name)) continue;
      const dir = path.join(bucketDir, entry.name);
      const info = describeSession(dir, entry.name);
      if (claimsWorkspace(info.meta, root)) out.push(info);
    }
  }
  return out;
}

/**
 * All sessions belonging to this workspace, best-effort deduplicated.
 * `source` records which strategy found it, which the tests assert on.
 */
function listWorkspaceSessions({ home, root, excludeIds = [] }) {
  const exclude = new Set(excludeIds);
  const seen = new Map();

  for (const s of listByHash(home, root)) {
    if (exclude.has(s.id)) continue;
    seen.set(s.id, { ...s, source: 'hash' });
  }
  // The scan is a superset in principle, but only overwrite when the hash pass
  // missed the session entirely -- so `source` stays truthful.
  for (const s of listByScan(home, root)) {
    if (exclude.has(s.id) || seen.has(s.id)) continue;
    seen.set(s.id, { ...s, source: 'scan' });
  }

  return [...seen.values()].sort((a, b) => {
    const liveness = Number(b.status === 'in_progress') - Number(a.status === 'in_progress');
    if (liveness !== 0) return liveness;
    return b.mtimeMs - a.mtimeMs;
  });
}

/**
 * Pick the session to inherit from.
 *
 * `ambiguous` is set when we had to guess between several live sessions -- the
 * caller is expected to ask the user rather than pick for them.
 */
function findMainSession({ home, root, focusedId = null, excludeIds = [] }) {
  const candidates = listWorkspaceSessions({ home, root, excludeIds });

  if (focusedId && paths.isSessionId(focusedId)) {
    const hit = candidates.find((c) => c.id === focusedId);
    if (hit) {
      return { session: hit, candidates, reason: 'focused', ambiguous: false };
    }
  }

  if (candidates.length === 0) {
    return { session: null, candidates, reason: 'none', ambiguous: false };
  }

  const live = candidates.filter((c) => c.status === 'in_progress' && c.exists);
  const pool = live.length > 0 ? live : candidates;
  return {
    session: pool[0],
    candidates,
    reason: focusedId ? 'focused-not-found' : live.length > 0 ? 'most-recent-live' : 'most-recent',
    ambiguous: pool.length > 1,
  };
}

module.exports = {
  claimsWorkspace,
  describeSession,
  listWorkspaceSessions,
  findMainSession,
  normalisePath,
};
