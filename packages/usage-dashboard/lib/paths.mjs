import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Resolve the Kiro home directory (the one that holds sessions/ and logs/).
 * Override with KIRO_HOME or --kiro-home.
 */
export function resolveKiroHome(override) {
  const candidates = [override, process.env.KIRO_HOME, path.join(os.homedir(), '.kiro')].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'sessions'))) return c;
  }
  throw new Error(
    `Could not find a Kiro home containing a sessions/ directory. Tried: ${candidates.join(', ')}. ` +
      `Set KIRO_HOME or pass --kiro-home <dir>.`
  );
}

export function sessionsDir(kiroHome) {
  return path.join(kiroHome, 'sessions');
}

export function logsDir(kiroHome) {
  return path.join(kiroHome, 'logs');
}

/** Recursively collect files matching a predicate, skipping directories we never care about. */
export function findFiles(root, predicate, { skipDirs = new Set(['snapshots']) } = {}) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        stack.push(p);
      } else if (predicate(p, e.name, dir)) {
        out.push(p);
      }
    }
  }
  return out;
}

/** Read a file as UTF-8, returning '' instead of throwing. */
export function readTextSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/** Iterate JSONL lines, skipping unparsable ones. Returns { records, skipped }. */
export function parseJsonl(text) {
  const records = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) !== 123 /* { */) {
      if (line.trim()) skipped++;
      continue;
    }
    try {
      records.push(JSON.parse(line));
    } catch {
      skipped++;
    }
  }
  return { records, skipped };
}
