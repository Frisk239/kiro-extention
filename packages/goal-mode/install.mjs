#!/usr/bin/env node
/**
 * Installer for the goal-mode pack.
 *
 *   node install.mjs                 # install skill + MCP server + agent
 *   node install.mjs --dry-run       # show every change without touching disk
 *   node install.mjs --no-agent      # skip the goal-runner custom agent
 *   node install.mjs --hook <path>   # enable Stop / SessionStart / UserPromptSubmit hooks in a workspace
 *   node install.mjs --pin <path>    # pin a workspace so isolation is automatic there
 *   node install.mjs --force         # overwrite an existing install
 *
 * What it touches:
 *   ~/.kiro/goal-mode/mcp/**            the MCP server (copied)
 *   ~/.kiro/skills/goal/**              the /goal slash command
 *   ~/.kiro/agents/goal-runner.md       optional custom agent
 *   ~/.kiro/settings/mcp.json           one new "goalmode" server entry, merged
 *
 * The mcp.json merge is additive and backed up first. Existing servers, keys and
 * env values are left exactly as they are.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME_KIRO = path.join(os.homedir(), '.kiro');
const SERVER_KEY = 'goalmode';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1] ?? null;
};

const DRY = flag('--dry-run');
const FORCE = flag('--force');
const WITH_AGENT = !flag('--no-agent');
const HOOK_TARGET = value('--hook');
const PIN_TARGET = value('--pin');

const changes = [];
const warnings = [];

function note(action, target, detail = '') {
  changes.push(`${action.padEnd(9)} ${target}${detail ? `  (${detail})` : ''}`);
}

function ensureNodeVersion() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (major < 18) {
    console.error(`goal-mode needs Node 18 or newer. This is Node ${process.versions.node}.`);
    process.exit(1);
  }
}

function copyTree(from, to, label) {
  if (!fs.existsSync(from)) {
    console.error(`Missing source: ${from}. Run this from inside the kiro-goal-mode folder.`);
    process.exit(1);
  }
  const exists = fs.existsSync(to);
  if (exists && !FORCE) {
    note('update', to, 'existing files overwritten');
  } else {
    note(exists ? 'overwrite' : 'create', to, label);
  }
  if (DRY) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, force: true });
}

function copyFile(from, to, label) {
  if (!fs.existsSync(from)) {
    warnings.push(`skipped ${label}: ${from} not found`);
    return;
  }
  note(fs.existsSync(to) ? 'overwrite' : 'create', to, label);
  if (DRY) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/**
 * Additive merge into mcp.json. Never rewrites other servers, never touches
 * secrets that already live in the file.
 */
function patchMcpConfig(serverEntryPath) {
  const configPath = path.join(HOME_KIRO, 'settings', 'mcp.json');
  let config = { mcpServers: {} };
  let existedBefore = false;

  if (fs.existsSync(configPath)) {
    existedBefore = true;
    const raw = fs.readFileSync(configPath, 'utf8');
    try {
      config = JSON.parse(raw);
    } catch (err) {
      console.error(`\n${configPath} is not valid JSON (${err.message}).`);
      console.error('Fix or move that file, then re-run. Refusing to overwrite it.');
      process.exit(1);
    }
    if (!config.mcpServers || typeof config.mcpServers !== 'object') config.mcpServers = {};
    const backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    note('backup', backup, 'copy of your current mcp.json');
    if (!DRY) fs.copyFileSync(configPath, backup);
  }

  const already = config.mcpServers[SERVER_KEY];
  if (already && !FORCE) {
    warnings.push(`mcp.json already has a "${SERVER_KEY}" server; its command will be pointed at the new path.`);
  }

  config.mcpServers[SERVER_KEY] = {
    command: 'node',
    args: [serverEntryPath],
    env: {},
    disabled: false,
    autoApprove: [
      'goal_get',
      'goal_next',
      'goal_record_evidence',
    ],
  };

  note(existedBefore ? 'merge' : 'create', configPath, `adds mcpServers.${SERVER_KEY}`);
  if (DRY) return configPath;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return configPath;
}

/**
 * Pin a workspace by writing a workspace-level mcp.json entry that sets
 * KIRO_GOAL_WORKSPACE. Kiro merges workspace config over user config, so this
 * overrides the global entry for that project only.
 *
 * This exists because Kiro spawns MCP servers with no working directory: every
 * window would otherwise inherit the Kiro install dir and share one goal slot.
 * Pinning makes isolation automatic, so the agent never has to remember to pass
 * workspaceRoot.
 */
function pinWorkspace(workspace, serverEntryPath) {
  const root = path.resolve(workspace);
  if (!fs.existsSync(root)) {
    warnings.push(`--pin target does not exist: ${root}`);
    return;
  }
  const configPath = path.join(root, '.kiro', 'settings', 'mcp.json');
  let config = { mcpServers: {} };

  if (fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      warnings.push(`${configPath} is not valid JSON (${err.message}); skipped pinning. Add the entry by hand.`);
      return;
    }
    if (!config.mcpServers || typeof config.mcpServers !== 'object') config.mcpServers = {};
    const backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    note('backup', backup, 'copy of the workspace mcp.json');
    if (!DRY) fs.copyFileSync(configPath, backup);
  }

  config.mcpServers[SERVER_KEY] = {
    command: 'node',
    args: [serverEntryPath],
    env: { KIRO_GOAL_WORKSPACE: root },
    disabled: false,
    autoApprove: ['goal_get', 'goal_next', 'goal_record_evidence'],
  };

  note('pin', configPath, `KIRO_GOAL_WORKSPACE=${root}`);
  if (DRY) return;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/**
 * Install the workspace hooks.
 *
 * Two of them are safe and go in enabled, because they only do bookkeeping the
 * MCP server cannot do for itself:
 *
 *   Stop         -> freeze the wall-clock at turn end, so an aborted or
 *                   abandoned turn stops charging the time budget.
 *   SessionStart -> print the active goal so a fresh session knows it exists.
 *                   Kiro forwards SessionStart stdout into the agent's context.
 *
 * The third (continuation after an interrupted turn) uses an `agent` action that
 * fires unconditionally, so it ships disabled -- see README.
 */
function installHook(workspace, cliPath) {
  const root = path.resolve(workspace);
  if (!fs.existsSync(root)) {
    warnings.push(`--hook target does not exist: ${root}`);
    return;
  }
  const hookDir = path.join(root, '.kiro', 'hooks');
  const quoted = `node "${cliPath}"`;

  const bookkeeping = {
    version: 'v1',
    hooks: [
      {
        // Freezes the wall-clock, and treats a loop that was cut short as the
        // user's intent to pause. Change --on-interrupt to `continue` to opt
        // into bounded auto-resume, or `nothing` to only freeze the clock.
        name: 'Goal mode: turn ended (freeze clock, pause if interrupted)',
        trigger: 'Stop',
        enabled: true,
        timeout: 20,
        action: { type: 'command', command: `${quoted} turn-end --on-interrupt pause` },
      },
      {
        name: 'Goal mode: report the active goal on session start',
        trigger: 'SessionStart',
        enabled: true,
        timeout: 15,
        action: { type: 'command', command: `${quoted} status --brief` },
      },
      {
        name: 'Goal mode: reset the auto-resume budget when the user speaks',
        trigger: 'UserPromptSubmit',
        enabled: true,
        timeout: 15,
        action: { type: 'command', command: `${quoted} user-took-over` },
      },
    ],
  };

  const target = path.join(hookDir, 'goal-mode.json');
  note(fs.existsSync(target) ? 'overwrite' : 'create', target, 'Stop + SessionStart + UserPromptSubmit bookkeeping (enabled)');
  if (!DRY) {
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(bookkeeping, null, 2)}\n`, 'utf8');
  }

  // A previous version shipped a second, agent-action Stop hook for auto-resume.
  // Reading Kiro's implementation showed that path has no recursion guard, so it
  // was an unbounded loop. Remove it if it is still lying around.
  const stale = path.join(hookDir, 'goal-continue.json');
  if (fs.existsSync(stale)) {
    note('remove', stale, 'superseded: auto-resume is now a flag on the Stop hook');
    if (!DRY) fs.rmSync(stale, { force: true });
  }
}

// ---------------------------------------------------------------------------

ensureNodeVersion();

const serverDir = path.join(HOME_KIRO, 'goal-mode', 'mcp');
const serverEntry = path.join(serverDir, 'goal-server.mjs');

copyTree(path.join(HERE, 'mcp'), serverDir, 'MCP server, zero dependencies');
copyTree(path.join(HERE, 'skills', 'goal'), path.join(HOME_KIRO, 'skills', 'goal'), '/goal slash command');
if (WITH_AGENT) {
  copyFile(path.join(HERE, 'agents', 'goal-runner.md'), path.join(HOME_KIRO, 'agents', 'goal-runner.md'), 'goal-runner agent');
}
const configPath = patchMcpConfig(serverEntry);
if (PIN_TARGET) pinWorkspace(PIN_TARGET, serverEntry);
if (HOOK_TARGET) installHook(HOOK_TARGET, path.join(serverDir, 'goal-cli.mjs'));

// ---------------------------------------------------------------------------

const header = DRY ? 'Planned changes (nothing written):' : 'Done. Changes:';
console.log(`\n${header}\n`);
for (const line of changes) console.log(`  ${line}`);

if (warnings.length) {
  console.log('\nNotes:');
  for (const w of warnings) console.log(`  - ${w}`);
}

console.log(`
Next steps:

  1. Sanity-check the server without Kiro:
       node "${serverEntry}" --selftest
       node "${path.join(serverDir, 'test', 'run-tests.mjs')}"

  2. Restart Kiro, or reconnect the "${SERVER_KEY}" server from the MCP Servers
     view in the Kiro panel. Confirm it shows as connected and lists 9 tools.

  3. In chat, run:
       /goal
     with no arguments. It should report that no goal is active.

  4. Then give it a real objective, for example:
       /goal Make the test suite pass on this branch, verified by \`npm test\` exiting 0, without changing public API behaviour --max 6

State is stored per workspace, outside your repos, at:
  ${path.join(HOME_KIRO, 'goals')}
Set KIRO_GOAL_IN_REPO=1 in the server's env in ${configPath}
to keep it at <workspace>/.kiro/goal/state.json instead.

Workspace isolation: Kiro starts MCP servers with no working directory, so the
server cannot infer the project on its own. Two ways to give it one:

  a) the agent passes workspaceRoot on each call (the /goal skill does this), or
  b) pin the project, which needs no cooperation from the model:
       node install.mjs --pin "D:\\path\\to\\project"

Check what a server would resolve, from any directory:
  node "${serverEntry}" --where
`);
