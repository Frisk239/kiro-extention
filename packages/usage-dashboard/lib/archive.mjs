import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonl, readTextSafe } from './paths.mjs';

/**
 * Durable archive of log-derived LLM call spans.
 *
 * Kiro rotates ~/.kiro/logs aggressively -- on this machine only ~13 of 69
 * historical turns still had a matching kiro.log. Timing data (TTFT, generation
 * window, payload size) exists ONLY in those logs, so without an archive the
 * speed half of the dashboard can never accumulate enough samples to compare
 * models fairly.
 *
 * So: every time we collect, we append newly-seen executions to
 * data/calls-archive.jsonl and never delete. Later collects union the archive
 * with whatever the live logs still hold. Append-only, one JSON object per line,
 * keyed by executionId.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ARCHIVE = path.join(HERE, '..', 'data', 'calls-archive.jsonl');

export function loadArchive(file = DEFAULT_ARCHIVE) {
  const byExecution = new Map();
  if (!fs.existsSync(file)) return { byExecution, file, existed: false };
  const { records } = parseJsonl(readTextSafe(file));
  for (const r of records) {
    if (!r.executionId || !Array.isArray(r.calls)) continue;
    // later entries win; they were written by a later, more complete collect
    byExecution.set(r.executionId, r.calls);
  }
  return { byExecution, file, existed: true };
}

/**
 * Append every execution present in `callsByExecution` that the archive does not
 * already have (or that we now have MORE calls for).
 * @returns {{added: number, updated: number, total: number, file: string}}
 */
export function updateArchive(callsByExecution, file = DEFAULT_ARCHIVE) {
  const { byExecution } = loadArchive(file);
  const lines = [];
  let added = 0;
  let updated = 0;
  const now = new Date().toISOString();

  for (const [executionId, calls] of callsByExecution) {
    if (!calls || !calls.length) continue;
    const existing = byExecution.get(executionId);
    if (!existing) {
      added++;
    } else if (calls.length > existing.length) {
      updated++;
    } else {
      continue;
    }
    lines.push(JSON.stringify({ executionId, archivedAt: now, calls }));
  }

  if (lines.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8');
  }
  return { added, updated, total: byExecution.size + added, file };
}

/** Union live log data with the archive. Live data wins when it has more calls. */
export function mergeWithArchive(liveByExecution, file = DEFAULT_ARCHIVE) {
  const { byExecution: archived, existed } = loadArchive(file);
  const merged = new Map(archived);
  let fromLive = 0;
  for (const [id, calls] of liveByExecution) {
    const prev = merged.get(id);
    if (!prev || calls.length >= prev.length) {
      merged.set(id, calls);
      fromLive++;
    }
  }
  return {
    merged,
    stats: {
      archiveFile: file,
      archiveExisted: existed,
      archivedExecutions: archived.size,
      liveExecutions: liveByExecution.size,
      mergedExecutions: merged.size,
      fromLive,
      recoveredFromArchiveOnly: merged.size - fromLive,
    },
  };
}
