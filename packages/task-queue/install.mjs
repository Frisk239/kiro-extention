#!/usr/bin/env node
/**
 * Installer for the Kiro task queue.
 *
 *   node install.mjs                        # CLI + skill + build & install the extension
 *   node install.mjs --dry-run              # print every change, touch nothing
 *   node install.mjs --hook <workspace>     # also wire the hooks into that project
 *   node install.mjs --no-extension         # build the .vsix but do not install it
 *   node install.mjs --home <dir>           # install into a sandbox instead of ~
 *   node install.mjs --extensions-dir <dir> # install the extension somewhere else
 *   node install.mjs --force
 *
 * What it touches:
 *   ~/.kiro/task-queue/{core,cli}/**   the CLI the hooks call
 *   ~/.kiro/skills/queue/SKILL.md      the /queue slash command
 *   dist/kiro-task-queue-<v>.vsix      the packaged extension
 *   <workspace>/.kiro/hooks/task-queue.json   turn-boundary hooks
 *
 * The hooks file is backed up before being replaced, never silently overwritten.
 * Nothing here edits Kiro's own installation.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { packVsix } = require('./tools/vsix.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1] ?? null;
};

const DRY = flag('--dry-run');
const FORCE = flag('--force');
const WITH_EXTENSION = !flag('--no-extension');
const HOOK_TARGET = value('--hook');
const HOME = path.resolve(value('--home') || os.homedir());
const EXTENSIONS_DIR = value('--extensions-dir');
const HOME_KIRO = path.join(HOME, '.kiro');

const changes = [];
const warnings = [];
const nextSteps = [];

function note(action, target, detail = '') {
  changes.push(`${action.padEnd(10)} ${target}${detail ? `  (${detail})` : ''}`);
}

function ensureNodeVersion() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (major < 18) {
    console.error(`The task queue needs Node 18 or newer. This is Node ${process.versions.node}.`);
    process.exit(1);
  }
}

function copyTree(from, to, label) {
  if (!fs.existsSync(from)) {
    console.error(`Missing source: ${from}. Run this from inside the kiro-task-queue folder.`);
    process.exit(1);
  }
  note(fs.existsSync(to) ? 'overwrite' : 'create', to, label);
  if (DRY) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, force: true });
}

function backup(file, why) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${file}.bak-${stamp}`;
  note('backup', target, why);
  if (!DRY) fs.copyFileSync(file, target);
  return target;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/**
 * Build the workspace hook file.
 *
 * All three are `command` hooks, which run a child process and cannot start an
 * agent turn, so none of them can loop.
 *
 *   UserPromptSubmit  marks the agent busy. Without this the extension cannot
 *                     tell a hand-typed turn is running and auto-start would
 *                     interrupt it -- the exact bug the queue exists to avoid.
 *                     Prints nothing: this hook's stdout is injected into the
 *                     model's context.
 *   Stop              the turn ended. Completes the task that was running and
 *                     promotes the next one into the hand-off slot.
 *   SessionStart      tells a fresh session that work is waiting. Only prints
 *                     when the queue is non-empty.
 */
function buildHookFile(cliPath) {
  const run = (sub) => `node "${cliPath}" ${sub}`;
  return {
    version: 'v1',
    hooks: [
      {
        name: 'Task queue: mark the agent busy when a turn starts',
        trigger: 'UserPromptSubmit',
        enabled: true,
        timeout: 15,
        action: { type: 'command', command: run('on-prompt-submit') },
      },
      {
        name: 'Task queue: advance the queue when a turn ends',
        trigger: 'Stop',
        enabled: true,
        timeout: 20,
        action: { type: 'command', command: run('on-stop') },
      },
      {
        name: 'Task queue: report waiting tasks on session start',
        trigger: 'SessionStart',
        enabled: true,
        timeout: 15,
        action: { type: 'command', command: run('on-session-start') },
      },
    ],
  };
}

function installHooks(workspace, cliPath) {
  const root = path.resolve(workspace);
  if (!fs.existsSync(root)) {
    warnings.push(`--hook target does not exist: ${root}`);
    return null;
  }
  const hookDir = path.join(root, '.kiro', 'hooks');
  const target = path.join(hookDir, 'task-queue.json');

  if (fs.existsSync(target)) {
    if (!FORCE) {
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(target, 'utf8'));
      } catch {
        warnings.push(`${target} is not valid JSON; backing it up and writing a fresh one.`);
      }
      backup(target, existing ? 'previous task-queue hooks' : 'unparseable previous file');
    } else {
      backup(target, 'replaced by --force');
    }
  }

  const payload = buildHookFile(cliPath);
  note(fs.existsSync(target) ? 'overwrite' : 'create', target, `${payload.hooks.length} command hooks, enabled`);
  if (!DRY) {
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }
  return target;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

/** Find Kiro's CLI so we can hand it the .vsix. */
function findKiroCli() {
  const fromEnv = process.env.KIRO_CLI;
  const candidates = [
    fromEnv,
    path.resolve(HERE, '..', 'bin', process.platform === 'win32' ? 'kiro.cmd' : 'kiro'),
    process.platform === 'win32' ? 'C:\\Program Files\\Kiro\\bin\\kiro.cmd' : '/usr/local/bin/kiro',
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) || null;
}

function buildExtension() {
  const outFile = path.join(HERE, 'dist', 'kiro-task-queue.vsix');
  note(fs.existsSync(outFile) ? 'rebuild' : 'build', outFile, 'extension + bundled core');
  if (DRY) return { outFile, id: 'local.kiro-task-queue', entries: [], bytes: 0 };

  return packVsix({
    extensionDir: path.join(HERE, 'vscode-extension'),
    // The extension requires the shared core; ship a copy inside the package so
    // it is self-contained once installed.
    extra: [{ from: path.join(HERE, 'core'), to: 'core' }],
    outFile,
  });
}

function installExtension(vsix) {
  const cli = findKiroCli();
  if (!cli) {
    warnings.push('Could not find the Kiro CLI, so the extension was built but not installed.');
    nextSteps.push(`Install it by hand: Command Palette -> "Extensions: Install from VSIX…" -> ${vsix.outFile}`);
    return false;
  }

  const args = ['--install-extension', vsix.outFile, '--force'];
  if (EXTENSIONS_DIR) args.push('--extensions-dir', path.resolve(EXTENSIONS_DIR));

  note('install', vsix.id, `via ${path.basename(cli)} --install-extension`);
  if (DRY) return true;

  const res = spawnSync(cli, args, { encoding: 'utf8', shell: process.platform === 'win32' });
  const output = `${res.stdout || ''}${res.stderr || ''}`.trim();
  if (res.status !== 0) {
    warnings.push(`kiro --install-extension exited ${res.status}: ${output.slice(0, 400)}`);
    nextSteps.push(`Install it by hand: Command Palette -> "Extensions: Install from VSIX…" -> ${vsix.outFile}`);
    return false;
  }
  if (output) console.log(`\n  ${output.split('\n').join('\n  ')}`);
  return true;
}

// ---------------------------------------------------------------------------

ensureNodeVersion();

const queueHome = path.join(HOME_KIRO, 'task-queue');
const cliPath = path.join(queueHome, 'cli', 'queue-cli.mjs');

copyTree(path.join(HERE, 'core'), path.join(queueHome, 'core'), 'queue engine and store');
copyTree(path.join(HERE, 'cli'), path.join(queueHome, 'cli'), 'hook CLI');
copyTree(path.join(HERE, 'skills', 'queue'), path.join(HOME_KIRO, 'skills', 'queue'), '/queue slash command');

let vsix = null;
if (WITH_EXTENSION) {
  vsix = buildExtension();
  installExtension(vsix);
} else {
  vsix = buildExtension();
  nextSteps.push(`Extension built but not installed: ${vsix.outFile}`);
}

const hookFile = HOOK_TARGET ? installHooks(HOOK_TARGET, cliPath) : null;
if (!HOOK_TARGET) {
  warnings.push('No --hook target given, so no project is wired up yet. The queue cannot advance without the hooks.');
  nextSteps.push('Wire up a project:  node install.mjs --hook "D:\\path\\to\\project"');
}

// ---------------------------------------------------------------------------

console.log(`\n${DRY ? 'Planned changes (nothing written):' : 'Done. Changes:'}\n`);
for (const line of changes) console.log(`  ${line}`);

if (warnings.length) {
  console.log('\nNotes:');
  for (const w of warnings) console.log(`  - ${w}`);
}

console.log(`
How it works:

  You add a task            -> written to the queue file, nothing else happens
  Kiro finishes its turn    -> the Stop hook promotes the next task
  The extension notices     -> submits it through Kiro's own chat composer

Next steps:
${nextSteps.map((s) => `  - ${s}`).join('\n') || '  - none'}
  - Restart Kiro (or run "Developer: Reload Window") so the extension loads.
  - Check the "Task Queue" view in the Kiro panel, and the status bar item.
  - Queue something with Ctrl+Alt+Q. It runs when the current task finishes.

Verify without Kiro:
  node "${path.join(HERE, 'test', 'run-tests.mjs')}"
  node "${cliPath}" where
  node "${cliPath}" status
  node "${cliPath}" doctor      # explains why the queue is not advancing
${hookFile ? `\nHooks installed at:\n  ${hookFile}\nThey show up in the Agent Hooks view; disable them there to switch the queue off.\n` : ''}
Queue state lives outside your repos, at:
  ${path.join(HOME_KIRO, 'queues')}
Create <workspace>/.kiro/queue/ if you would rather keep it in the project.
`);
