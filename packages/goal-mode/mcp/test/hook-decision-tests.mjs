/**
 * Hook-decision tests: what Kiro actually sees on the Stop hook's stdout.
 *
 *   node mcp/test/hook-decision-tests.mjs
 *
 * The unit suite covers the state machine; this one covers the wire format,
 * which is the part Kiro consumes:
 *
 *   exit 0 + {"decision":"block","reason":...}  -> Kiro restarts the turn
 *   exit 1                                      -> Kiro restarts the turn (reason from stderr)
 *   anything else                               -> turn ends
 *
 * Getting this wrong in either direction is bad: a stray exit 1 would loop the
 * agent, and a malformed decision would silently never resume.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-cont-'));
const ws = path.join(tmp, 'ws');
const storeDir = path.join(tmp, 'store');
fs.mkdirSync(ws, { recursive: true });

const env = { ...process.env, KIRO_GOAL_STORE_DIR: storeDir, KIRO_GOAL_WORKSPACE: ws };
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const cli = path.join(HERE, '..', 'goal-cli.mjs');
const server = path.join(HERE, '..', 'goal-server.mjs');

// Ask the library where the state lives rather than scanning: state is now one
// file per slot inside a per-workspace directory, and guessing the layout in a
// test is how a test starts passing for the wrong reason.
const { resolveStatePath, WORKSPACE_SLOT } = await import('../lib/store.mjs');

function statePath() {
  const saved = process.env.KIRO_GOAL_STORE_DIR;
  process.env.KIRO_GOAL_STORE_DIR = storeDir;
  try {
    return resolveStatePath(ws, WORKSPACE_SLOT);
  } finally {
    if (saved === undefined) delete process.env.KIRO_GOAL_STORE_DIR;
    else process.env.KIRO_GOAL_STORE_DIR = saved;
  }
}
function patch(fn) {
  const p = statePath();
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  fn(s.active);
  fs.writeFileSync(p, JSON.stringify(s, null, 2));
}
function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', input: '' });
}

// Create a goal through the real MCP path so the record is authentic.
const rpc = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
  {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'goal_set', arguments: { objective: 'Probe objective', acceptanceCriteria: [{ text: 'x' }], maxIterations: 20 } },
  },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'goal_next', arguments: {} } },
]
  .map((m) => JSON.stringify(m))
  .join('\n');
spawnSync(process.execPath, [server], { env, encoding: 'utf8', input: `${rpc}\n` });

const fails = [];
const check = (label, cond, detail = '') => {
  process.stdout.write(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${detail ? ` -> ${detail}` : ''}\n`);
  if (!cond) fails.push(label);
};

const read = () => JSON.parse(fs.readFileSync(statePath(), 'utf8')).active;
const midLoop = (extra = {}) =>
  patch((g) => {
    g.status = 'active';
    g.lastVerdict = 'continue';
    g.autoContinuations = 0;
    Object.assign(g, extra);
  });

// --- default policy: an interrupted loop means the user wanted to pause ------

midLoop();
let r = run('turn-end');
check('default: interrupted loop pauses the goal', read().status === 'paused', read().status);
check('default: nothing on stdout, so Kiro ends the turn', r.stdout.trim() === '', r.stdout.trim() || '(empty)');
check('default: explains itself on stderr', /cut short, goal paused/.test(r.stderr), r.stderr.trim().slice(0, 70));
check('default: records when it was interrupted', typeof read().interruptedAtMs === 'number');

// A normal finish must not be mistaken for an interruption.
patch((g) => {
  g.status = 'active';
  g.lastVerdict = 'stop_budget';
});
r = run('turn-end');
check('finished loop is left active', read().status === 'active', read().status);
check('finished loop produces no output', r.stdout.trim() === '');

// --- opt-in auto-resume ------------------------------------------------------

midLoop();
r = run('turn-end', '--on-interrupt', 'continue');
let out = r.stdout.trim();
check('continue policy asks Kiro to resume', out.includes('"decision":"block"'), out.slice(0, 55) || '(empty)');
check('reason names the objective', out.includes('Probe objective'));
check('reason warns about deliberate aborts', out.includes('do not resume'));
check('goal stays active while resuming', read().status === 'active', read().status);
check('counter incremented to 1', read().autoContinuations === 1);

midLoop({ autoContinuations: 3 });
r = run('turn-end', '--on-interrupt', 'continue');
check('budget spent falls back to pausing', read().status === 'paused', read().status);
check('budget spent produces no continuation', r.stdout.trim() === '', r.stdout.trim() || '(empty)');
check('budget spent is explained', /budget spent/.test(r.stderr));

// --- nothing policy ---------------------------------------------------------

midLoop();
r = run('turn-end', '--on-interrupt', 'nothing');
check('nothing policy leaves the goal alone', read().status === 'active', read().status);
check('nothing policy produces no output', r.stdout.trim() === '');

// An unknown policy must degrade to the safe default rather than to continue.
midLoop();
r = run('turn-end', '--on-interrupt', 'go-wild');
check('unknown policy degrades to pause', read().status === 'paused', read().status);
check('unknown policy never resumes', r.stdout.trim() === '');

// --- already paused / no goal ------------------------------------------------

patch((g) => {
  g.status = 'paused';
  g.lastVerdict = 'continue';
});
r = run('turn-end', '--on-interrupt', 'continue');
check('an already paused goal is not resumed', r.stdout.trim() === '', r.stdout.trim() || '(empty)');

// --- user takes over --------------------------------------------------------

patch((g) => {
  g.status = 'active';
  g.autoContinuations = 2;
});
run('user-took-over');
check('user-took-over resets the counter', read().autoContinuations === 0);

// --- the one thing that must never happen -----------------------------------
// exit 1 on a Stop hook means "keep working" to Kiro, so no command may exit 1
// by accident.
for (const args of [['turn-end'], ['status', '--brief'], ['status'], ['list'], ['where'], ['user-took-over']]) {
  const res = run(...args);
  check(`\`${args.join(' ')}\` does not exit 1`, res.status !== 1, `exit ${res.status}`);
}

fs.rmSync(tmp, { recursive: true, force: true });
process.stdout.write(`\n${fails.length === 0 ? 'continuation checks passed' : `FAILED: ${fails.join('; ')}`}\n`);
process.exit(fails.length ? 1 : 0);
