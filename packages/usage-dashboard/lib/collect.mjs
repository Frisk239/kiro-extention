import fs from 'node:fs';
import path from 'node:path';
import { resolveKiroHome } from './paths.mjs';
import { readAllSessions } from './sessions.mjs';
import { parseLogs, summarizeCalls } from './logs.mjs';
import { mergeWithArchive, updateArchive, DEFAULT_ARCHIVE } from './archive.mjs';
import { tokensFromCounts, DEFAULT_CHARS_PER_TOKEN, blendedRatio } from './tokens.mjs';

/**
 * Build the normalized dataset: one record per completed turn, joining
 * usage_summary (exact credits + wall time) to the kiro.log LLM-call spans
 * (exact modelId, TTFT, generation window, payload size) via executionId === rootTurnId.
 */
export function collect({
  kiroHome: kiroHomeOverride,
  ratios = DEFAULT_CHARS_PER_TOKEN,
  archiveFile = DEFAULT_ARCHIVE,
  writeArchive = true,
} = {}) {
  const kiroHome = resolveKiroHome(kiroHomeOverride);
  const { sessions, skippedLines } = readAllSessions(kiroHome);
  const { callsByExecution: liveCalls, filesRead, linesParsed, logRunIds } = parseLogs(kiroHome);

  // Logs rotate; the archive is what makes timing data accumulate over time.
  let archiveWrite = null;
  if (writeArchive && archiveFile) {
    try {
      archiveWrite = updateArchive(liveCalls, archiveFile);
    } catch (e) {
      archiveWrite = { error: String(e && e.message ? e.message : e) };
    }
  }
  const { merged: callsByExecution, stats: archiveStats } = archiveFile
    ? mergeWithArchive(liveCalls, archiveFile)
    : { merged: liveCalls, stats: null };

  const turns = [];
  const seenExecutions = new Set();
  let duplicateExecutions = 0;

  for (const s of sessions) {
    for (const t of s.turns) {
      if (seenExecutions.has(t.executionId)) {
        duplicateExecutions++;
        continue;
      }
      seenExecutions.add(t.executionId);

      const calls = callsByExecution.get(t.executionId) ?? null;
      const cs = summarizeCalls(calls);

      const outputCjk = t.assistantCjk + t.toolArgCjk;
      const outputOther = t.assistantOther + t.toolArgOther;
      const outputChars = outputCjk + outputOther;
      const estOutputTokens = tokensFromCounts(outputCjk, outputOther, ratios);

      const genMs = cs?.genMsTotal ?? null;
      const elapsedMs = t.elapsedMs ?? null;

      turns.push({
        executionId: t.executionId,
        sessionId: s.sessionId,
        sessionTitle: s.title,
        workspace: s.workspacePaths?.[0] ?? null,

        // --- model / effort attribution -------------------------------------
        modelId: cs?.modelId ?? s.sessionModelId ?? 'unknown',
        modelAttribution: cs?.modelId ? 'log' : s.sessionModelId ? 'session' : 'none',
        effortLevel: s.effortLevel ?? 'default',
        effortAttribution: s.effortLevel ? 'session' : 'none',
        agentMode: s.agentMode ?? null,
        autopilot: s.autopilot ?? null,
        subAgentModes: cs?.agentModes?.filter((m) => m !== s.agentMode) ?? [],

        // --- measured -------------------------------------------------------
        credits: t.credits ?? 0,
        creditUnit: t.creditUnit ?? 'credit',
        status: t.status ?? null,
        stopReason: t.stopReason ?? null,
        startedAt: t.startedAt ?? null,
        endedAt: t.endedAt ?? null,
        elapsedMs,
        contextUsagePct: t.contextUsagePct,

        userChars: t.userChars,
        userImages: t.userImages,
        userDocuments: t.userDocuments,

        assistantChars: t.assistantChars,
        assistantMessages: t.assistantMessages,
        toolCalls: t.toolCalls,
        toolFailures: t.toolFailures,
        toolArgChars: t.toolArgChars,
        toolResultChars: t.toolResultChars,
        outputChars,
        outputCjk,
        outputOther,
        subAgents: t.subAgents,
        usedTools: t.usedTools ?? [],

        // --- measured, log-only (null when the log has rotated away) ---------
        hasLogData: !!cs,
        llmCalls: cs?.llmCalls ?? null,
        mainAgentCalls: cs?.mainAgentCalls ?? null,
        subAgentCalls: cs?.subAgentCalls ?? null,
        inputCharsTotal: cs?.inputCharsTotal ?? null,
        inputCharsLast: cs?.inputCharsLast ?? null,
        historyMessagesLast: cs?.historyMessagesLast ?? null,
        ttftMsTotal: cs?.ttftMsTotal ?? null,
        ttftMsAvg: cs?.ttftMsAvg ?? null,
        ttftMsMedian: cs?.ttftMsMedian ?? null,
        genMs,
        reasoningMs: cs?.reasoningMsTotal ?? null,
        sayMs: cs?.sayMsTotal ?? null,
        chunkCount: cs?.chunkCountTotal ?? null,
        reasoningChunks: cs?.reasoningChunksTotal ?? null,
        sayChunks: cs?.sayChunksTotal ?? null,

        // --- derived / estimated -------------------------------------------
        outputCharsPerSec: genMs && genMs > 0 ? (outputChars / genMs) * 1000 : null,
        estOutputTokens,
        estTokensPerSec: genMs && genMs > 0 ? (estOutputTokens / genMs) * 1000 : null,
        creditsPerMinute: elapsedMs && elapsedMs > 0 ? (t.credits / elapsedMs) * 60000 : null,
        estCreditsPer1kOutputTokens: estOutputTokens > 0 ? (t.credits / estOutputTokens) * 1000 : null,
        toolTimeMs: elapsedMs != null && genMs != null ? Math.max(0, elapsedMs - genMs - (cs?.ttftMsTotal ?? 0)) : null,
      });
    }
  }

  turns.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));

  const totalCjk = turns.reduce((a, t) => a + t.outputCjk, 0);
  const totalOther = turns.reduce((a, t) => a + t.outputOther, 0);

  return {
    meta: {
      generatedAt: new Date().toISOString(),
      kiroHome,
      sessionsFound: sessions.length,
      turnsFound: turns.length,
      turnsWithLogData: turns.filter((t) => t.hasLogData).length,
      duplicateExecutions,
      skippedSessionLines: skippedLines,
      logFilesRead: filesRead,
      logLinesParsed: linesParsed,
      logRunIds,
      archive: archiveStats,
      archiveWrite,
      charsPerToken: ratios,
      observedBlendedCharsPerToken: blendedRatio(totalCjk, totalOther, ratios),
    },
    sessions: sessions.map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      sessionModelId: s.sessionModelId,
      effortLevel: s.effortLevel,
      agentMode: s.agentMode,
      autopilot: s.autopilot,
      workspace: s.workspacePaths?.[0] ?? null,
      createdAt: s.createdAt,
      lastModifiedAt: s.lastModifiedAt,
      turnCount: s.turns.length,
      credits: s.turns.reduce((a, t) => a + (t.credits ?? 0), 0),
    })),
    turns,
  };
}

/**
 * Deliberately independent re-implementation used by `cli.mjs verify`.
 * It re-reads the raw files with a dumb regex scan and no shared code path,
 * so any drift between it and collect() means the pipeline is wrong.
 */
export function independentCreditTotal(kiroHomeOverride) {
  const kiroHome = resolveKiroHome(kiroHomeOverride);
  let total = 0;
  let count = 0;
  const stack = [kiroHome + path.sep + 'sessions'];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = dir + path.sep + e.name;
      if (e.isDirectory()) {
        if (e.name !== 'snapshots') stack.push(p);
        continue;
      }
      if (e.name !== 'messages.jsonl') continue;
      let text = '';
      try {
        text = fs.readFileSync(p, 'utf8');
      } catch {
        continue;
      }
      // Dumb scan: find every "type":"usage_summary" and pull the usage numbers
      // out of the promptTurnSummaries block that follows it.
      const re = /"type":"usage_summary","promptTurnSummaries":(\[.*?\]),"elapsedTime"/g;
      let m;
      while ((m = re.exec(text))) {
        count++;
        const usages = m[1].match(/"usage":(-?[0-9.eE+]+)/g) ?? [];
        for (const u of usages) total += Number(u.slice(8));
      }
    }
  }
  return { total, count, kiroHome };
}
