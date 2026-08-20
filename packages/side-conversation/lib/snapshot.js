/**
 * Point-in-time snapshot of a main session, and its destruction.
 *
 * Two invariants this file exists to protect:
 *
 *   1. `~/.kiro/sessions` is read-only to us, with exactly one exception: the
 *      aux session directory that *we* asked Kiro to create. Every delete goes
 *      through `assertDeletable`, which checks five independent things before a
 *      single byte is removed.
 *   2. The snapshot is a frozen copy, not a live view. The main session keeps
 *      appending after the click; the aux session must keep seeing the moment it
 *      was created. A single `readFileSync` is the cut.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');
const transcript = require('./transcript');

const REGISTRY_VERSION = 1;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** Write via temp + rename so a crash can never leave a half-written file. */
function writeAtomic(file, contents) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function emptyRegistry() {
  return { version: REGISTRY_VERSION, entries: [] };
}

function loadRegistry(home) {
  const data = readJson(paths.registryFile(home), null);
  if (!data || !Array.isArray(data.entries)) return emptyRegistry();
  return { version: REGISTRY_VERSION, entries: data.entries.filter((e) => paths.isSessionId(e?.auxSessionId)) };
}

function saveRegistry(home, registry) {
  writeAtomic(paths.registryFile(home), `${JSON.stringify(registry, null, 2)}\n`);
}

function upsertEntry(home, entry) {
  const registry = loadRegistry(home);
  const idx = registry.entries.findIndex((e) => e.auxSessionId === entry.auxSessionId);
  if (idx === -1) registry.entries.push(entry);
  else registry.entries[idx] = { ...registry.entries[idx], ...entry };
  saveRegistry(home, registry);
  return registry;
}

function getEntry(home, auxSessionId) {
  return loadRegistry(home).entries.find((e) => e.auxSessionId === auxSessionId) || null;
}

/** Aux sessions we created and have not destroyed, for this workspace. */
function liveEntries(home, root) {
  const wanted = String(root || '').replace(/\\/g, '/').toLowerCase();
  return loadRegistry(home).entries.filter(
    (e) => !e.destroyedAt && String(e.workspaceRoot || '').replace(/\\/g, '/').toLowerCase() === wanted,
  );
}

/**
 * Copy the main session at this instant.
 *
 * `auxSessionId` names the snapshot directory, so the snapshot and the Kiro
 * session it feeds share one identity and one lifetime.
 */
function createSnapshot({ home, root, mainSessionId, auxSessionId, now = new Date(), digestOptions = {} }) {
  paths.assertSessionId(mainSessionId);
  paths.assertSessionId(auxSessionId);
  if (mainSessionId === auxSessionId) {
    throw new Error('createSnapshot: aux session must differ from the main session');
  }

  const mainDir = paths.sessionDir(home, root, mainSessionId);
  const metaFile = path.join(mainDir, 'session.json');
  const messagesFile = path.join(mainDir, 'messages.jsonl');

  if (!fs.existsSync(messagesFile)) {
    throw new Error(`main session has no messages.jsonl: ${messagesFile}`);
  }

  // The cut. Everything downstream derives from these two buffers.
  const rawMessages = fs.readFileSync(messagesFile);
  const rawMeta = fs.existsSync(metaFile) ? fs.readFileSync(metaFile) : Buffer.from('{}');

  const meta = readJson(metaFile, {}) || {};
  const parsed = transcript.parseTranscript(rawMessages.toString('utf8'));
  const summary = transcript.summarise(parsed.events);
  const digest = transcript.renderDigest(parsed.events, digestOptions);

  const dir = paths.sideSessionDir(home, auxSessionId);
  ensureDir(dir);

  const files = {
    manifest: path.join(dir, 'manifest.json'),
    mainMeta: path.join(dir, 'main-session.json'),
    mainMessages: path.join(dir, 'main-messages.jsonl'),
    digest: path.join(dir, 'transcript.md'),
  };

  const manifest = {
    version: 1,
    auxSessionId,
    mainSessionId,
    workspaceRoot: root,
    capturedAt: now.toISOString(),
    capturedBytes: rawMessages.length,
    main: {
      title: typeof meta.title === 'string' ? meta.title : '',
      modelId: typeof meta.modelId === 'string' ? meta.modelId : '',
      agentMode: typeof meta.agentMode === 'string' ? meta.agentMode : '',
      autopilot: meta.autopilot === true,
      effortLevel: typeof meta.effortLevel === 'string' ? meta.effortLevel : '',
      status: typeof meta.status === 'string' ? meta.status : '',
      createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : '',
      lastModifiedAt: typeof meta.lastModifiedAt === 'string' ? meta.lastModifiedAt : '',
      workspacePaths: Array.isArray(meta.workspacePaths) ? meta.workspacePaths : [],
    },
    summary,
    digest: {
      keptEvents: digest.keptEvents,
      droppedEvents: digest.droppedEvents,
      truncated: digest.truncated,
      chars: digest.text.length,
    },
    parseProblems: parsed.problems,
    files: {
      manifest: 'manifest.json',
      mainMeta: 'main-session.json',
      mainMessages: 'main-messages.jsonl',
      digest: 'transcript.md',
    },
  };

  fs.writeFileSync(files.mainMessages, rawMessages);
  fs.writeFileSync(files.mainMeta, rawMeta);
  writeAtomic(files.digest, renderDigestFile(manifest, digest));
  writeAtomic(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`);

  upsertEntry(home, {
    auxSessionId,
    mainSessionId,
    workspaceRoot: root,
    createdAt: manifest.capturedAt,
    mainTitle: manifest.main.title,
    snapshotDir: dir,
    destroyedAt: null,
  });

  return { manifest, dir, files, digestText: digest.text, events: parsed.events };
}

function renderDigestFile(manifest, digest) {
  const m = manifest.main;
  const head = [
    `# 主会话上下文快照`,
    ``,
    `- 主会话: \`${manifest.mainSessionId}\``,
    `- 标题: ${m.title || '(无标题)'}`,
    `- 模型: ${m.modelId || '?'} · 模式: ${m.agentMode || '?'} · autopilot: ${m.autopilot ? '开' : '关'} · effort: ${m.effortLevel || '?'}`,
    `- workspace: ${m.workspacePaths.join(' , ') || manifest.workspaceRoot}`,
    `- 快照时刻: ${manifest.capturedAt}（截取 ${manifest.capturedBytes} 字节）`,
    `- 事件总数: ${manifest.summary.events}（用户 ${manifest.summary.userMessages} · 回复 ${manifest.summary.assistantMessages} · 工具调用 ${manifest.summary.toolCalls} · 回合 ${manifest.summary.turns}）`,
    manifest.digest.droppedEvents > 0
      ? `- 摘要保留最近 ${manifest.digest.keptEvents} 条会话事件，省略 ${manifest.digest.droppedEvents} 条（完整流水见 main-messages.jsonl）`
      : `- 摘要包含全部 ${manifest.digest.keptEvents} 条会话事件`,
    ``,
    `---`,
    ``,
  ].join('\n');
  return `${head}${digest.text}\n`;
}

/**
 * Five gates before any recursive delete inside Kiro's session store.
 * Returns a reason string when the delete must not happen, or null when safe.
 */
function assertDeletable({ home, root, auxSessionId, entry }) {
  if (!paths.isSessionId(auxSessionId)) return 'not a valid session id';
  if (!entry) return 'not in our registry -- we did not create this session';
  if (entry.mainSessionId === auxSessionId) return 'registry says aux === main; refusing';
  if (discoverRootMismatch(entry.workspaceRoot, root)) return 'registry workspace does not match';

  const dir = paths.sessionDir(home, root, auxSessionId);
  const wsDir = paths.workspaceSessionsDir(home, root);
  if (!paths.isInside(wsDir, dir)) return 'resolved path escapes the workspace session dir';
  if (path.resolve(dir) === path.resolve(wsDir)) return 'resolved path is the workspace session dir itself';

  if (fs.existsSync(dir)) {
    const meta = readJson(path.join(dir, 'session.json'), null);
    if (meta && typeof meta.id === 'string' && meta.id !== auxSessionId) {
      return `session.json id mismatch (${meta.id})`;
    }
  }
  return null;
}

function discoverRootMismatch(a, b) {
  const norm = (v) => String(v || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) !== norm(b);
}

/** Windows keeps handles open briefly after Kiro closes a session tab. */
function removeTree(dir, attempts = 4) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
    } catch {
      /* retry */
    }
    if (i < attempts - 1) sleep(60 * (i + 1));
  }
  return !fs.existsSync(dir);
}

function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* deliberately synchronous: dispose handlers cannot await */
  }
}

/**
 * Destroy an aux session: its snapshot, and (unless told otherwise) the Kiro
 * session directory it created. Never touches the main session.
 */
function destroySnapshot({ home, root, auxSessionId, removeKiroSession = false }) {
  const entry = getEntry(home, auxSessionId);
  const result = {
    auxSessionId,
    snapshotRemoved: false,
    kiroSessionRemoved: false,
    refused: null,
    snapshotDir: null,
    kiroSessionDir: null,
  };

  if (paths.isSessionId(auxSessionId)) {
    const dir = paths.sideSessionDir(home, auxSessionId);
    result.snapshotDir = dir;
    if (paths.isInside(paths.sideSessionsRoot(home), dir)) {
      result.snapshotRemoved = !fs.existsSync(dir) ? true : removeTree(dir);
    }
  } else {
    result.refused = 'not a valid session id';
    return result;
  }

  if (removeKiroSession) {
    const refusal = assertDeletable({ home, root, auxSessionId, entry });
    if (refusal) {
      result.refused = refusal;
    } else {
      const dir = paths.sessionDir(home, root, auxSessionId);
      result.kiroSessionDir = dir;
      result.kiroSessionRemoved = !fs.existsSync(dir) ? true : removeTree(dir);
    }
  }

  if (entry) {
    upsertEntry(home, {
      auxSessionId,
      destroyedAt: new Date().toISOString(),
      lastDestroyResult: {
        snapshotRemoved: result.snapshotRemoved,
        kiroSessionRemoved: result.kiroSessionRemoved,
        refused: result.refused,
      },
    });
  }

  return result;
}

/**
 * Destroy aux sessions that are no longer open as a Kiro session tab.
 * `openSessionIds` comes from kiro-agent's `sessionPanels.entries`.
 */
function reapOrphans({ home, root, openSessionIds, removeKiroSession = false }) {
  if (!Array.isArray(openSessionIds)) {
    return { refused: 'openSessionIds must be a successful array; missing list is not "everything closed"', reaped: [] };
  }
  const open = new Set(openSessionIds);
  const reaped = [];
  for (const entry of liveEntries(home, root)) {
    if (open.has(entry.auxSessionId)) continue;
    reaped.push(destroySnapshot({ home, root, auxSessionId: entry.auxSessionId, removeKiroSession }));
  }
  return { refused: null, reaped };
}

function loadManifest(home, auxSessionId) {
  if (!paths.isSessionId(auxSessionId)) return null;
  return readJson(path.join(paths.sideSessionDir(home, auxSessionId), 'manifest.json'), null);
}

module.exports = {
  REGISTRY_VERSION,
  createSnapshot,
  destroySnapshot,
  reapOrphans,
  assertDeletable,
  loadRegistry,
  saveRegistry,
  getEntry,
  liveEntries,
  loadManifest,
  writeAtomic,
  removeTree,
};
