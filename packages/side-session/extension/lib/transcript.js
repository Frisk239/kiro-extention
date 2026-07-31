/**
 * Parse and flatten Kiro's `messages.jsonl` into something a model can read.
 *
 * Event vocabulary was taken from 1525 real lines across 4 sessions rather than
 * guessed -- see docs/FINDINGS.md section 1. Unknown types are kept as
 * `{ kind: 'other' }` instead of dropped, so a Kiro upgrade that adds an event
 * degrades the digest rather than breaking the parse.
 */

'use strict';

/** Every payload.type observed in the wild, mapped to how we render it. */
const KNOWN_TYPES = new Set([
  'user',
  'assistant',
  'tool_call',
  'tool_result',
  'turn_start',
  'turn_end',
  'session_metadata',
  'usage_summary',
  'session_event',
  'ContextualHookInvoked',
  'sub_agent_start',
  'sub_agent_complete',
]);

/** Types that carry conversational meaning; everything else is bookkeeping. */
const CONVERSATIONAL = new Set(['user', 'assistant', 'tool_call', 'tool_result', 'sub_agent_start', 'sub_agent_complete']);

function clip(value, max) {
  if (value === undefined || value === null) return '';
  let text = typeof value === 'string' ? value : safeStringify(value);
  text = text.replace(/\r\n/g, '\n');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[截断，原长 ${text.length} 字符]`;
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Parse the raw file text.
 *
 * The main session is appended to while we read it, so the final line may be a
 * partial write. A single `readFileSync` is our point-in-time cut; here we drop
 * the torn tail rather than throwing.
 */
function parseTranscript(rawText) {
  const events = [];
  const problems = { unparseable: 0, tornTail: false };

  const lines = String(rawText).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    let env;
    try {
      env = JSON.parse(line);
    } catch {
      // A parse failure on the very last line is the expected torn-write case.
      const isLast = lines.slice(i + 1).every((l) => l.trim() === '');
      if (isLast) problems.tornTail = true;
      else problems.unparseable += 1;
      continue;
    }
    const payload = env && typeof env === 'object' ? env.payload : null;
    const type = payload && typeof payload.type === 'string' ? payload.type : '<untyped>';
    events.push({
      id: typeof env.id === 'string' ? env.id : '',
      timestamp: typeof env.timestamp === 'string' ? env.timestamp : '',
      type,
      known: KNOWN_TYPES.has(type),
      conversational: CONVERSATIONAL.has(type),
      payload: payload || {},
    });
  }

  return { events, problems };
}

/** Counts per payload.type, plus turn/message tallies used in the summary. */
function summarise(events) {
  const byType = {};
  for (const e of events) byType[e.type] = (byType[e.type] || 0) + 1;

  const firstTs = events.find((e) => e.timestamp)?.timestamp || '';
  let lastTs = '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].timestamp) {
      lastTs = events[i].timestamp;
      break;
    }
  }

  return {
    events: events.length,
    byType,
    userMessages: byType.user || 0,
    assistantMessages: byType.assistant || 0,
    toolCalls: byType.tool_call || 0,
    turns: byType.turn_start || 0,
    subAgentRuns: byType.sub_agent_start || 0,
    unknownTypes: [...new Set(events.filter((e) => !e.known).map((e) => e.type))],
    firstTimestamp: firstTs,
    lastTimestamp: lastTs,
  };
}

function renderEvent(event, limits) {
  const p = event.payload;
  switch (event.type) {
    case 'user':
      return { role: '用户', text: clip(p.content, limits.message) };
    case 'assistant':
      return { role: 'Kiro', text: clip(p.content, limits.message) };
    case 'tool_call': {
      const name = p.toolName || p.title || 'tool';
      return { role: `工具·${name}`, text: clip(p.args, limits.tool) };
    }
    case 'tool_result': {
      const ok = p.success === false ? '失败' : '成功';
      return { role: `结果·${ok}`, text: clip(p.content, limits.tool) };
    }
    case 'sub_agent_start':
      return { role: `子agent·${p.subAgentName || '?'}`, text: clip(p.prompt, limits.tool) };
    case 'sub_agent_complete':
      return { role: `子agent返回`, text: clip(p.response, limits.tool) };
    default:
      return null;
  }
}

const DEFAULT_LIMITS = {
  /** Max chars kept from a user/assistant message. */
  message: 4000,
  /** Max chars kept from tool args / tool output. */
  tool: 700,
  /** Max conversational events rendered into the digest. */
  maxEvents: 90,
  /** Hard ceiling on the whole digest, applied last. */
  maxChars: 60000,
};

/**
 * Build the human/model-readable digest.
 *
 * Keeps the tail of the conversation (most recent is most relevant to a
 * decision) and says so explicitly when it drops the head, so the aux agent
 * knows its view is partial and can read the full snapshot file instead.
 */
function renderDigest(events, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const convo = events.filter((e) => e.conversational);
  const dropped = Math.max(0, convo.length - limits.maxEvents);
  const kept = convo.slice(convo.length - limits.maxEvents);

  const lines = [];
  if (dropped > 0) {
    lines.push(`…（更早的 ${dropped} 条已省略，完整流水见快照文件）`, '');
  }
  for (const event of kept) {
    const rendered = renderEvent(event, limits);
    if (!rendered) continue;
    const stamp = event.timestamp ? event.timestamp.slice(11, 19) : '--:--:--';
    lines.push(`### [${stamp}] ${rendered.role}`);
    lines.push(rendered.text === '' ? '（空）' : rendered.text);
    lines.push('');
  }

  let text = lines.join('\n').trimEnd();
  let truncated = false;
  if (text.length > limits.maxChars) {
    text = `${text.slice(text.length - limits.maxChars)}`;
    truncated = true;
  }
  return { text, keptEvents: kept.length, droppedEvents: dropped, truncated };
}

module.exports = {
  KNOWN_TYPES,
  CONVERSATIONAL,
  DEFAULT_LIMITS,
  parseTranscript,
  summarise,
  renderDigest,
  clip,
};
