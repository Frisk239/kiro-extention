import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const paths = require('../lib/paths.js');
const discover = require('../lib/discover.js');
const transcript = require('../lib/transcript.js');
const snapshot = require('../lib/snapshot.js');
const origin = require('../lib/origin-snapshot.js');
const orchestrate = require('../lib/orchestrate.js');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'side-convo-'));
  const root = path.join(home, 'proj');
  fs.mkdirSync(root);
  return { home, root };
}

function writeSession(home, root, id, { title = 'main', status = 'in_progress', messages = [] } = {}) {
  const dir = paths.sessionDir(home, root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'session.json'),
    JSON.stringify({
      id,
      title,
      status,
      workspacePaths: [root],
    }),
  );
  const lines = messages.map((m, i) =>
    JSON.stringify({
      id: `e${i}`,
      timestamp: `2026-08-20T12:00:0${i}.000Z`,
      payload: m,
    }),
  );
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), `${lines.join('\n')}\n`);
}

test('workspaceHash strips trailing slashes', () => {
  const a = paths.workspaceHash('D:/Tools/Kiro');
  const b = paths.workspaceHash('D:/Tools/Kiro/');
  assert.equal(a, b);
});

test('torn jsonl tail is dropped, not thrown', () => {
  const parsed = transcript.parseTranscript('{"id":"1","payload":{"type":"user","content":"hi"}}\n{not json');
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.problems.tornTail, true);
});

test('origin snapshot is user/assistant only and frozen header', () => {
  const parsed = transcript.parseTranscript(
    [
      JSON.stringify({ payload: { type: 'user', content: 'fix the bug' } }),
      JSON.stringify({ payload: { type: 'tool_call', toolName: 'read', args: { path: 'x' } } }),
      JSON.stringify({ payload: { type: 'assistant', content: 'looking' } }),
    ].join('\n'),
  );
  const text = origin.buildOriginSnapshot(parsed.events);
  assert.match(text, /main conversation history at the moment/);
  assert.match(text, /user: fix the bug/);
  assert.match(text, /assistant: looking/);
  assert.doesNotMatch(text, /tool_call/);
});

test('origin snapshot truncates at the byte cap', () => {
  const events = [];
  for (let i = 0; i < 80; i += 1) {
    events.push({ type: 'user', payload: { type: 'user', content: 'x'.repeat(800) } });
  }
  const text = origin.buildOriginSnapshot(events);
  assert.ok(text.length <= origin.ORIGIN_SNAPSHOT_MAX_BYTES + 20);
  assert.match(text, /truncated/);
});

test('findMainSession marks ambiguous live sessions', () => {
  const { home, root } = tmpHome();
  writeSession(home, root, 'sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', { title: 'A' });
  writeSession(home, root, 'sess_bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', { title: 'B' });
  const found = discover.findMainSession({ home, root });
  assert.equal(found.ambiguous, true);
  assert.equal(found.session.id.startsWith('sess_'), true);
});

test('focused id wins when present', () => {
  const { home, root } = tmpHome();
  writeSession(home, root, 'sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', { title: 'A' });
  writeSession(home, root, 'sess_bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', { title: 'B' });
  const found = discover.findMainSession({
    home,
    root,
    focusedId: 'sess_bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
  });
  assert.equal(found.ambiguous, false);
  assert.equal(found.reason, 'focused');
  assert.equal(found.session.title, 'B');
});

test('createSnapshot then destroy does not delete Kiro session by default', () => {
  const { home, root } = tmpHome();
  const mainId = 'sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const auxId = 'sess_cccccccc-3333-4333-8333-cccccccccccc';
  writeSession(home, root, mainId, {
    messages: [{ type: 'user', content: 'hello' }],
  });
  writeSession(home, root, auxId, { title: 'aux' });
  snapshot.createSnapshot({ home, root, mainSessionId: mainId, auxSessionId: auxId });
  const result = snapshot.destroySnapshot({ home, root, auxSessionId: auxId });
  assert.equal(result.snapshotRemoved, true);
  assert.equal(result.kiroSessionRemoved, false);
  assert.equal(fs.existsSync(paths.sessionDir(home, root, auxId)), true);
});

test('assertDeletable refuses a session not in the registry', () => {
  const { home, root } = tmpHome();
  const reason = snapshot.assertDeletable({
    home,
    root,
    auxSessionId: 'sess_dddddddd-4444-4444-8444-dddddddddddd',
    entry: null,
  });
  assert.match(reason, /not in our registry/);
});

test('reapOrphans refuses a missing open list', () => {
  const { home, root } = tmpHome();
  const out = snapshot.reapOrphans({ home, root, openSessionIds: undefined });
  assert.match(out.refused, /must be a successful array/);
  assert.equal(out.reaped.length, 0);
});

test('orchestrate asks the user when several live sessions exist', async () => {
  const { home, root } = tmpHome();
  writeSession(home, root, 'sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', {
    title: 'A',
    messages: [{ type: 'user', content: 'a' }],
  });
  writeSession(home, root, 'sess_bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', {
    title: 'B',
    messages: [{ type: 'user', content: 'b' }],
  });
  const calls = [];
  const result = await orchestrate.createSideConversation({
    home,
    root,
    askUser: async (candidates) => candidates.find((c) => c.title === 'B'),
    adapter: {
      async createSession() {
        calls.push('create');
        return { sessionId: 'sess_eeeeeeee-5555-4555-8555-eeeeeeeeeeee' };
      },
      async sendPrompt(id, text) {
        calls.push(['seed', id, text.slice(0, 40)]);
      },
      async viewSession(id, title) {
        calls.push(['view', id, title]);
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mainSessionId, 'sess_bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb');
  assert.equal(calls[0], 'create');
  assert.equal(calls[1][0], 'seed');
  assert.match(calls[1][2], /main conversation history/);
  assert.equal(calls[2][0], 'view');
  assert.match(calls[2][2], /↳ B/);
});

test('orchestrate does not guess when askUser is missing and sessions are ambiguous', async () => {
  const { home, root } = tmpHome();
  writeSession(home, root, 'sess_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', {
    messages: [{ type: 'user', content: 'a' }],
  });
  writeSession(home, root, 'sess_bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', {
    messages: [{ type: 'user', content: 'b' }],
  });
  const result = await orchestrate.createSideConversation({ home, root, adapter: { createSession() {}, sendPrompt() {} } });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ambiguous');
});

test('seed prompt tells the model to wait', () => {
  const seed = origin.buildSeedPrompt('user: hi');
  assert.match(seed, /Reply with a single word: ready/);
  assert.match(seed, /Do not continue the main task/);
});

let passed = 0;
const failures = [];
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n`);
  }
}
process.stdout.write(`\n${passed}/${tests.length} passed\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`\n--- ${f.name}\n${f.err.stack}\n`);
  process.exit(1);
}
