import fs from 'node:fs';
import path from 'node:path';
import { findFiles, readTextSafe, parseJsonl, sessionsDir } from './paths.mjs';
import { classifyChars } from './tokens.mjs';

/**
 * Parse ~/.kiro/sessions/<workspaceHash>/<sessionId>/ into turns.
 *
 * Per-turn ground truth lives in the `usage_summary` payload that Kiro's
 * ACPEventAdapter persists at turn completion:
 *
 *   { type: "usage_summary",
 *     promptTurnSummaries: [{ unit: "credit", unitPlural: "credits",
 *                             usage: 2.9926562256716416, usedTools: [...] }],
 *     elapsedTime: 124105, status: "success", executionId: "..." }
 *
 * `usage` is the exact metered credit cost of that turn. `elapsedTime` is exact
 * wall-clock milliseconds for the turn including tool execution and any waiting.
 *
 * Sub-agent transcripts live in sub-executions/*.jsonl and carry NO usage_summary
 * of their own -- their cost rolls up into the parent turn -- so counting only
 * messages.jsonl gives the true total with no double counting.
 */

export function listSessionDirs(kiroHome) {
  const root = sessionsDir(kiroHome);
  const files = findFiles(root, (_p, name) => name === 'session.json');
  return files.map((f) => path.dirname(f));
}

export function readSessionMeta(dir) {
  const raw = readTextSafe(path.join(dir, 'session.json'));
  let j = {};
  try {
    j = JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return {
    sessionId: j.id ?? path.basename(dir),
    title: j.title ?? null,
    // effortLevel / modelId in session.json are the CURRENT setting for the
    // session, not a per-turn record. Turns get their model from the log when
    // available (attribution: "log"); otherwise this is the fallback ("session").
    sessionModelId: j.modelId ?? null,
    effortLevel: j.effortLevel ?? null,
    agentMode: j.agentMode ?? null,
    autopilot: j.autopilot ?? null,
    specWorkflow: j.specWorkflow ?? null,
    workspacePaths: j.workspacePaths ?? [],
    createdAt: j.createdAt ?? null,
    lastModifiedAt: j.lastModifiedAt ?? null,
    dir,
  };
}

/**
 * Walk messages.jsonl and produce one record per completed turn.
 * Output volume is attributed to the turn that was open when the message landed.
 */
export function readSessionTurns(dir) {
  const p = path.join(dir, 'messages.jsonl');
  if (!fs.existsSync(p)) return { turns: [], skippedLines: 0 };
  const { records, skipped } = parseJsonl(readTextSafe(p));

  /** @type {Map<string, object>} */
  const open = new Map();
  const turns = [];
  let currentExec = null;

  const ensure = (execId) => {
    if (!execId) return null;
    let t = open.get(execId);
    if (!t) {
      t = {
        executionId: execId,
        startedAt: null,
        endedAt: null,
        userChars: 0,
        userCjk: 0,
        userOther: 0,
        userImages: 0,
        userDocuments: 0,
        assistantChars: 0,
        assistantCjk: 0,
        assistantOther: 0,
        assistantMessages: 0,
        toolArgChars: 0,
        toolArgCjk: 0,
        toolArgOther: 0,
        toolCalls: 0,
        toolFailures: 0,
        toolResultChars: 0,
        toolNames: [],
        subAgents: [],
        contextUsagePct: null,
        stopReason: null,
        firstAssistantAt: null,
        lastAssistantAt: null,
      };
      open.set(execId, t);
    }
    return t;
  };

  const addChars = (t, s, prefix) => {
    if (!s) return;
    const { cjk, other } = classifyChars(s);
    t[prefix + 'Chars'] += cjk + other;
    t[prefix + 'Cjk'] += cjk;
    t[prefix + 'Other'] += other;
  };

  for (const r of records) {
    const pl = r.payload;
    if (!pl || typeof pl !== 'object') continue;
    const ts = r.timestamp ? Date.parse(r.timestamp) : null;

    switch (pl.type) {
      case 'turn_start': {
        currentExec = pl.executionId ?? null;
        const t = ensure(currentExec);
        if (t) t.startedAt = ts;
        break;
      }
      case 'user': {
        const t = ensure(currentExec);
        if (!t) break;
        addChars(t, typeof pl.content === 'string' ? pl.content : '', 'user');
        t.userImages += Array.isArray(pl.images) ? pl.images.length : 0;
        t.userDocuments += Array.isArray(pl.documents) ? pl.documents.length : 0;
        break;
      }
      case 'assistant': {
        const t = ensure(pl.executionId ?? currentExec);
        if (!t) break;
        addChars(t, typeof pl.content === 'string' ? pl.content : '', 'assistant');
        t.assistantMessages++;
        if (ts != null) {
          if (t.firstAssistantAt == null) t.firstAssistantAt = ts;
          t.lastAssistantAt = ts;
        }
        break;
      }
      case 'tool_call': {
        const t = ensure(pl.executionId ?? currentExec);
        if (!t) break;
        t.toolCalls++;
        if (pl.toolName) t.toolNames.push(pl.toolName);
        // Tool arguments are generated tokens too -- they belong in output volume.
        let argStr = '';
        try {
          argStr = JSON.stringify(pl.args ?? {});
        } catch {
          argStr = '';
        }
        addChars(t, argStr, 'toolArg');
        break;
      }
      case 'tool_result': {
        const t = ensure(pl.executionId ?? currentExec);
        if (!t) break;
        if (pl.success === false) t.toolFailures++;
        const c = typeof pl.content === 'string' ? pl.content.length : 0;
        t.toolResultChars += c;
        break;
      }
      case 'session_metadata': {
        const t = ensure(pl.executionId ?? currentExec);
        if (!t) break;
        if (pl.key === 'contextUsage' && pl.value && typeof pl.value.usagePercentage === 'number') {
          t.contextUsagePct = pl.value.usagePercentage;
        }
        break;
      }
      case 'sub_agent_start': {
        const t = ensure(pl.parentExecutionId ?? currentExec);
        if (!t) break;
        t.subAgents.push(pl.subAgentName ?? 'unknown');
        break;
      }
      case 'usage_summary': {
        const execId = pl.executionId ?? currentExec;
        const t = ensure(execId);
        if (!t) break;
        t.endedAt = ts;
        t.elapsedMs = typeof pl.elapsedTime === 'number' ? pl.elapsedTime : null;
        t.status = pl.status ?? null;
        t.requestIds = Array.isArray(pl.requestIds) ? pl.requestIds : [];
        const summaries = Array.isArray(pl.promptTurnSummaries) ? pl.promptTurnSummaries : [];
        t.credits = summaries.reduce((a, s) => a + (typeof s.usage === 'number' ? s.usage : 0), 0);
        t.creditUnit = summaries[0]?.unit ?? null;
        t.usedTools = summaries.flatMap((s) => (Array.isArray(s.usedTools) ? s.usedTools : []));
        turns.push(t);
        open.delete(execId);
        break;
      }
      case 'turn_end': {
        const t = open.get(pl.executionId ?? currentExec);
        if (t) t.stopReason = pl.stopReason ?? null;
        // turn_end can arrive after usage_summary; patch the already-pushed turn too
        const done = turns.find((x) => x.executionId === (pl.executionId ?? currentExec));
        if (done && !done.stopReason) done.stopReason = pl.stopReason ?? null;
        break;
      }
      default:
        break;
    }
  }

  return { turns, skippedLines: skipped };
}

/** Read everything: session metadata plus its turns. */
export function readAllSessions(kiroHome) {
  const out = [];
  let skippedLines = 0;
  for (const dir of listSessionDirs(kiroHome)) {
    const meta = readSessionMeta(dir);
    const { turns, skippedLines: s } = readSessionTurns(dir);
    skippedLines += s;
    out.push({ ...meta, turns });
  }
  return { sessions: out, skippedLines };
}
