/**
 * Origin snapshot: the main conversation as it existed at create time.
 * User/assistant text only. Frozen. Later main turns are not added.
 * Same idea as dsh-sidepanel origin-snapshot.ts.
 */

'use strict';

const transcript = require('./transcript');

const ORIGIN_SNAPSHOT_MAX_BYTES = 32 * 1024;
const TRUNCATION_MARK = '…(truncated)';
const SNAPSHOT_HEADER =
  'The main conversation history at the moment this side conversation was created. Later main-conversation turns are not added to this snapshot.';

function payloadText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const content = payload.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
        return '';
      })
      .join('');
  }
  return '';
}

function projectTurns(events) {
  const turns = [];
  for (const event of events) {
    if (event.type !== 'user' && event.type !== 'assistant') continue;
    const text = payloadText(event.payload).trim();
    if (text.length === 0) continue;
    turns.push({ role: event.type === 'user' ? 'user' : 'assistant', text });
  }
  return turns;
}

function buildOriginSnapshot(events) {
  let snapshot = SNAPSHOT_HEADER;
  for (const turn of projectTurns(events)) {
    const line = `\n${turn.role}: ${turn.text}`;
    if (snapshot.length + line.length > ORIGIN_SNAPSHOT_MAX_BYTES) {
      snapshot += `\n${TRUNCATION_MARK}`;
      break;
    }
    snapshot += line;
  }
  return snapshot;
}

function buildOriginSnapshotFromRaw(rawText) {
  const parsed = transcript.parseTranscript(rawText);
  return {
    text: buildOriginSnapshot(parsed.events),
    problems: parsed.problems,
    turns: projectTurns(parsed.events).length,
  };
}

function buildSeedPrompt(originText) {
  return [
    originText,
    '',
    'Treat the history above as background context only. Do not continue the main task.',
    'Reply with a single word: ready. Then wait for the user in this conversation.',
  ].join('\n');
}

module.exports = {
  ORIGIN_SNAPSHOT_MAX_BYTES,
  SNAPSHOT_HEADER,
  TRUNCATION_MARK,
  projectTurns,
  buildOriginSnapshot,
  buildOriginSnapshotFromRaw,
  buildSeedPrompt,
};
