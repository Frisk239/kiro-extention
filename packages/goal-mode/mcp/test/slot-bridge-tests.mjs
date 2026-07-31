// Verify the hook -> context -> tool-call bridge that makes session isolation
// work: a hook receives session_id on stdin and must print GOAL_SLOT so the
// agent can pass it back as sessionId.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-slot-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const env = { ...process.env, KIRO_GOAL_STORE_DIR: path.join(tmp, 'store'), KIRO_GOAL_WORKSPACE: ws };
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const cli = process.argv[2] ?? path.join(HERE, '..', 'goal-cli.mjs');
const server = process.argv[3] ?? path.join(HERE, '..', 'goal-server.mjs');

const SESSION_A = 'sess_11111111-1111-4111-8111-111111111111';
const SESSION_B = 'sess_22222222-2222-4222-8222-222222222222';

const fails = [];
const check = (label, cond, detail = '') => {
  process.stdout.write(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${detail ? ` -> ${detail}` : ''}\n`);
  if (!cond) fails.push(label);
};

/** Run a hook the way Kiro does: JSON payload on stdin, no arguments. */
const hook = (args, sessionId) =>
  spawnSync(process.execPath, [cli, ...args], {
    env,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: sessionId, hook_event_name: 'x', cwd: ws }),
  });

const tool = (name, args) => {
  const rpc = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  ]
    .map((m) => JSON.stringify(m))
    .join('\n');
  const r = spawnSync(process.execPath, [server], { env, encoding: 'utf8', input: `${rpc}\n` });
  const line = r.stdout.trim().split('\n').find((l) => l.includes('"id":2'));
  return JSON.parse(JSON.parse(line).result.content[0].text);
};

// 1. SessionStart must announce the slot even with no goal yet.
let r = hook(['status', '--brief'], SESSION_A);
check('SessionStart announces the slot with no goal present', r.stdout.includes(`GOAL_SLOT=${SESSION_A}`), r.stdout.trim().split('\n')[0] || '(empty)');
check('and tells the agent what to do with it', /pass this as .?sessionId/i.test(r.stdout));

// 2. UserPromptSubmit stays silent in a workspace that does not use goal mode.
r = hook(['user-took-over'], SESSION_A);
check('UserPromptSubmit is silent before any goal exists', r.stdout.trim() === '', r.stdout.trim().slice(0, 40) || '(empty)');

// 3. Create per-session goals through the real MCP path.
tool('goal_set', { workspaceRoot: ws, sessionId: SESSION_A, objective: 'Goal for tab A', acceptanceCriteria: [{ text: 'x' }] });
tool('goal_set', { workspaceRoot: ws, sessionId: SESSION_B, objective: 'Goal for tab B', acceptanceCriteria: [{ text: 'y' }] });
check('tab A sees its own goal', tool('goal_get', { workspaceRoot: ws, sessionId: SESSION_A }).goal.objective === 'Goal for tab A');
check('tab B sees its own goal', tool('goal_get', { workspaceRoot: ws, sessionId: SESSION_B }).goal.objective === 'Goal for tab B');

// 4. Now UserPromptSubmit re-announces, so the id survives compaction.
r = hook(['user-took-over'], SESSION_B);
check('UserPromptSubmit re-announces the slot once goals exist', r.stdout.includes(`GOAL_SLOT=${SESSION_B}`), r.stdout.trim().split('\n')[0] || '(empty)');

// 5. SessionStart on a session with a goal reports that goal, not another's.
r = hook(['status', '--brief'], SESSION_A);
check('SessionStart reports this slot\'s goal', r.stdout.includes('Goal for tab A'));
check('and not the other tab\'s', !r.stdout.includes('Goal for tab B'));
check('and refuses to self-resume', /do not resume it on your own/i.test(r.stdout));

// 6. A bare tool call lands in the shared slot and is warned about.
const bare = tool('goal_get', { workspaceRoot: ws });
check('a call without sessionId is warned', !!bare.slotWarning, bare.slot?.resolvedFrom);
check('the warning names sessionId', /sessionId/.test(bare.slotWarning ?? ''));

// 7. The Stop hook acts on the calling session only.
tool('goal_next', { workspaceRoot: ws, sessionId: SESSION_A });
hook(['turn-end', '--on-interrupt', 'pause'], SESSION_A);
check('Stop hook paused only tab A', tool('goal_get', { workspaceRoot: ws, sessionId: SESSION_A }).goal.status === 'paused');
check('tab B is untouched', tool('goal_get', { workspaceRoot: ws, sessionId: SESSION_B }).goal.status === 'active');

// 8. No hook may ever exit 1 -- Kiro reads that as "keep working".
for (const args of [['status', '--brief'], ['user-took-over'], ['turn-end']]) {
  check(`\`${args.join(' ')}\` never exits 1`, hook(args, SESSION_A).status !== 1);
}

fs.rmSync(tmp, { recursive: true, force: true });
process.stdout.write(`\n${fails.length === 0 ? 'slot bridge verified' : `FAILED: ${fails.join('; ')}`}\n`);
process.exit(fails.length ? 1 : 0);
