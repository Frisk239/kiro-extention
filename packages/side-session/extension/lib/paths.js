/**
 * Path resolution for Kiro's on-disk session store.
 *
 * Everything here is pure: pass in `home` and `root` explicitly so the same
 * code runs inside the extension host and inside the test harness against a
 * sandbox HOME. Nothing in this file touches the real filesystem.
 *
 * Verified against Kiro 1.0.428 -- see docs/FINDINGS.md section 1.
 */

'use strict';

const path = require('node:path');
const crypto = require('node:crypto');

/** Directory name Kiro derives from a workspace root. */
function workspaceHash(root) {
  if (typeof root !== 'string' || root === '') {
    throw new TypeError('workspaceHash: root must be a non-empty string');
  }
  const normalised = root.replace(/\\/g, '/').toLowerCase();
  return crypto.createHash('sha256').update(normalised, 'utf8').digest('hex').slice(0, 16);
}

/** `~/.kiro` */
function kiroHome(home) {
  return path.join(home, '.kiro');
}

/** `~/.kiro/sessions` -- owned by Kiro. We only ever read from here. */
function sessionsRoot(home) {
  return path.join(kiroHome(home), 'sessions');
}

/** `~/.kiro/sessions/<hash>` for one workspace. */
function workspaceSessionsDir(home, root) {
  return path.join(sessionsRoot(home), workspaceHash(root));
}

/** `~/.kiro/sessions/<hash>/<sessionId>` */
function sessionDir(home, root, sessionId) {
  return path.join(workspaceSessionsDir(home, root), sessionId);
}

function sessionMetaFile(home, root, sessionId) {
  return path.join(sessionDir(home, root, sessionId), 'session.json');
}

function sessionMessagesFile(home, root, sessionId) {
  return path.join(sessionDir(home, root, sessionId), 'messages.jsonl');
}

/**
 * `~/.kiro/side-sessions` -- owned by us. Deliberately a sibling of Kiro's
 * `sessions/` rather than a child, so a buggy glob in our own cleanup code can
 * never walk into Kiro's data.
 */
function sideSessionsRoot(home) {
  return path.join(kiroHome(home), 'side-sessions');
}

/** `~/.kiro/side-sessions/<auxSessionId>` */
function sideSessionDir(home, auxSessionId) {
  assertSessionId(auxSessionId);
  return path.join(sideSessionsRoot(home), auxSessionId);
}

/** `~/.kiro/side-sessions/registry.json` -- which aux sessions we created. */
function registryFile(home) {
  return path.join(sideSessionsRoot(home), 'registry.json');
}

const SESSION_ID_RE = /^sess_[A-Za-z0-9._-]{1,120}$/;

/**
 * Session ids come back from another process, and we use them to build paths we
 * later delete. Validate the shape before it ever reaches the filesystem.
 */
function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

function assertSessionId(value) {
  if (!isSessionId(value)) {
    throw new Error(`not a valid Kiro session id: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * True when `child` is inside `parent`. Used as the last gate before any
 * recursive delete.
 */
function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

module.exports = {
  workspaceHash,
  kiroHome,
  sessionsRoot,
  workspaceSessionsDir,
  sessionDir,
  sessionMetaFile,
  sessionMessagesFile,
  sideSessionsRoot,
  sideSessionDir,
  registryFile,
  isSessionId,
  assertSessionId,
  isInside,
};
