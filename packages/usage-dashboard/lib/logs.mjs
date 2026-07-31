import path from 'node:path';
import { findFiles, readTextSafe, logsDir } from './paths.mjs';

/**
 * Parse ~/.kiro/logs/<runId>/kiro.log into per-LLM-call spans.
 *
 * The log emits a very regular sequence around every model round-trip:
 *
 *   [AgentIterator] Parallel invoking agent
 *   [q-developer-converse] Sending GenerateAssistantResponse modelId=X agentMode=Y origin=Z streaming=true
 *   [q-developer-converse] Request payload: N chars, M history messages
 *   ... gap ...                                        <- prefill / thinking latency
 *   [ChatAgent] Processing model response stream        <- first stream event
 *   [ACPEventAdapter] Tool missing rawInput ... {"actionType":"reasoning"|"say"|...}   <- one per streamed chunk
 *   [ACPEventAdapter] Execution yielded|succeeded|aborted
 *
 * Every line that belongs to a turn carries rootTurnId, which equals the
 * executionId used by usage_summary records in messages.jsonl. That is the join key.
 */

const RE_SENDING =
  /Sending GenerateAssistantResponse modelId=(\S+) agentMode=(\S+) origin=(\S+) streaming=(\S+)/;
const RE_PAYLOAD = /Request payload: (\d+) chars, (\d+) history messages/;
const RE_STREAM_START = /\[ChatAgent\] Processing model response stream/;
const RE_CHUNK = /Tool missing rawInput, falling back to input\.\s*\{"actionType":"([^"]+)"\}/;
const RE_TERMINATOR = /\[ACPEventAdapter\] Execution (yielded|succeeded|aborted|failed)/;

export function listLogFiles(kiroHome) {
  return findFiles(logsDir(kiroHome), (_p, name) => name === 'kiro.log').sort();
}

/**
 * @returns {{
 *   callsByExecution: Map<string, Array<object>>,
 *   filesRead: number,
 *   linesParsed: number,
 *   logRunIds: string[],
 * }}
 */
export function parseLogs(kiroHome) {
  const files = listLogFiles(kiroHome);
  /** @type {Map<string, Array<object>>} raw per-execution log events */
  const eventsByExecution = new Map();
  let linesParsed = 0;
  const logRunIds = [];

  for (const file of files) {
    logRunIds.push(path.basename(path.dirname(file)));
    const text = readTextSafe(file);
    for (const line of text.split('\n')) {
      if (!line || line.charCodeAt(0) !== 123) continue;
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      linesParsed++;
      const exec = j.rootTurnId;
      if (!exec || typeof j.message !== 'string') continue;
      const msg = j.message;
      // Cheap prefilter: only keep lines we know how to interpret.
      if (
        !msg.includes('GenerateAssistantResponse') &&
        !msg.includes('Request payload:') &&
        !msg.includes('Processing model response stream') &&
        !msg.includes('Tool missing rawInput') &&
        !msg.includes('Execution ')
      ) {
        continue;
      }
      let arr = eventsByExecution.get(exec);
      if (!arr) eventsByExecution.set(exec, (arr = []));
      arr.push({ t: Date.parse(j.timestamp), msg, conversationId: j.conversationId });
    }
  }

  const callsByExecution = new Map();
  for (const [exec, events] of eventsByExecution) {
    events.sort((a, b) => a.t - b.t);
    callsByExecution.set(exec, buildCalls(exec, events));
  }

  return { callsByExecution, filesRead: files.length, linesParsed, logRunIds };
}

function buildCalls(executionId, events) {
  const calls = [];
  let cur = null;

  const close = (call) => {
    if (!call) return;
    // Prefer an explicit terminator; otherwise fall back to the last stream chunk.
    const lastChunk = call.chunks.length ? call.chunks[call.chunks.length - 1].t : null;
    const end = call.terminatorAt ?? lastChunk ?? call.streamStartAt ?? call.sendAt;
    call.genEndAt = end;
    call.ttftMs = call.streamStartAt != null ? call.streamStartAt - call.sendAt : null;
    call.genMs = call.streamStartAt != null && end != null ? Math.max(0, end - call.streamStartAt) : null;
    call.totalMs = end != null ? end - call.sendAt : null;
    call.chunkCount = call.chunks.length;
    call.reasoningChunks = call.chunks.filter((c) => c.actionType === 'reasoning').length;
    call.sayChunks = call.chunks.filter((c) => c.actionType === 'say').length;
    // Time spent emitting reasoning chunks vs say chunks, as a rough split of the
    // generation window. Measured from chunk timestamps, so it is real wall time.
    call.reasoningMs = spanOf(call.chunks, 'reasoning', call.streamStartAt);
    call.sayMs = spanOf(call.chunks, 'say', call.streamStartAt);
    delete call.terminatorAt;
    calls.push(call);
  };

  for (const e of events) {
    const sending = RE_SENDING.exec(e.msg);
    if (sending) {
      close(cur);
      cur = {
        executionId,
        conversationId: e.conversationId ?? null,
        modelId: sending[1],
        agentMode: sending[2],
        origin: sending[3],
        streaming: sending[4] === 'true',
        sendAt: e.t,
        streamStartAt: null,
        terminatorAt: null,
        inputChars: null,
        historyMessages: null,
        chunks: [],
      };
      continue;
    }
    if (!cur) continue;

    const payload = RE_PAYLOAD.exec(e.msg);
    if (payload) {
      cur.inputChars = Number(payload[1]);
      cur.historyMessages = Number(payload[2]);
      continue;
    }
    if (RE_STREAM_START.test(e.msg)) {
      if (cur.streamStartAt == null) cur.streamStartAt = e.t;
      continue;
    }
    const chunk = RE_CHUNK.exec(e.msg);
    if (chunk) {
      cur.chunks.push({ t: e.t, actionType: chunk[1] });
      continue;
    }
    const term = RE_TERMINATOR.exec(e.msg);
    if (term) {
      cur.terminatorAt = e.t;
      cur.stopKind = term[1];
      close(cur);
      cur = null;
      continue;
    }
  }
  close(cur);
  // strip raw chunk arrays; they are large and only the aggregates matter downstream
  for (const c of calls) delete c.chunks;
  return calls;
}

/** Wall-clock span covered by chunks of a given actionType inside the generation window. */
function spanOf(chunks, actionType, streamStartAt) {
  const hits = chunks.filter((c) => c.actionType === actionType);
  if (!hits.length || streamStartAt == null) return 0;
  // Attribute the interval preceding each chunk to that chunk's actionType.
  let total = 0;
  let prev = streamStartAt;
  for (const c of chunks) {
    const dt = Math.max(0, c.t - prev);
    if (c.actionType === actionType) total += dt;
    prev = c.t;
  }
  return total;
}

/** Roll a list of calls up into per-execution totals. */
export function summarizeCalls(calls) {
  if (!calls || !calls.length) return null;
  const main = calls.filter((c) => c.agentMode !== 'context-gatherer');
  const models = [...new Set(calls.map((c) => c.modelId))];
  const sum = (arr, f) => arr.reduce((a, x) => a + (f(x) ?? 0), 0);
  const nums = (arr, f) => arr.map(f).filter((v) => typeof v === 'number' && Number.isFinite(v));

  const ttfts = nums(calls, (c) => c.ttftMs);
  return {
    llmCalls: calls.length,
    mainAgentCalls: main.length,
    subAgentCalls: calls.length - main.length,
    // modelId of the main-agent calls wins; sub-agent profiles can differ.
    modelId: (main[0] ?? calls[0]).modelId,
    modelIds: models,
    agentModes: [...new Set(calls.map((c) => c.agentMode))],
    inputCharsTotal: sum(calls, (c) => c.inputChars),
    inputCharsLast: calls[calls.length - 1].inputChars ?? null,
    historyMessagesLast: calls[calls.length - 1].historyMessages ?? null,
    ttftMsTotal: sum(calls, (c) => c.ttftMs),
    ttftMsAvg: ttfts.length ? ttfts.reduce((a, b) => a + b, 0) / ttfts.length : null,
    ttftMsMedian: median(ttfts),
    genMsTotal: sum(calls, (c) => c.genMs),
    reasoningMsTotal: sum(calls, (c) => c.reasoningMs),
    sayMsTotal: sum(calls, (c) => c.sayMs),
    chunkCountTotal: sum(calls, (c) => c.chunkCount),
    reasoningChunksTotal: sum(calls, (c) => c.reasoningChunks),
    sayChunksTotal: sum(calls, (c) => c.sayChunks),
    firstSendAt: calls[0].sendAt,
    lastEndAt: calls[calls.length - 1].genEndAt,
  };
}

export function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
