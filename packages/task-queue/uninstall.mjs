#!/usr/bin/env node
/**
 * Remove the task queue.
 *
 *   node uninstall.mjs                     # remove CLI, skill, extension
 *   node uninstall.mjs --dry-run
 *   node uninstall.mjs --hook <workspace>   # also remove that project's hooks
 *   node uninstall.mjs --state              # also delete queued tasks
 *   node uninstall.mjs --home <dir>
 *
 * Queue state is kept by default: uninstalling the tooling should not throw away
 * work you lined up. Pass --state to delete it too.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1] ?? null;
};

const DRY = flag('--dry-run');
const DROP_STATE = flag('--state');
const HOOK_TARGET = value('--hook');
const HOME = path.resolve(value('--home') || os.homedir());
const HOME_KIRO = path.join(HOME, '.kiro');
const EXTENSION_ID = 'local.kiro-task-queue';

const changes = [];
const warnings = [];

function note(action, target, detail = '') {
  changes.push(`${action.padEnd(9)} ${target}${detail ? `  (${detail})` : ''}`);
}

function removeTree(target, label) {
  if (!fs.existsSync(target)) {
    note('skip', target, 'not present');
    return;
  }
  note('remove', target, label);
  if (!DRY) fs.rmSync(target, { recursive: true, force: true });
}

function findKiroCli() {
  const candidates = [
    process.env.KIRO_CLI,
    path.resolve(HERE, '..', 'bin', process.platform === 'win32' ? 'kiro.cmd' : 'kiro'),
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) || null;
}

removeTree(path.join(HOME_KIRO, 'task-queue'), 'hook CLI and queue engine');
removeTree(path.join(HOME_KIRO, 'skills', 'queue'), '/queue slash command');

const cli = findKiroCli();
if (cli) {
  note('uninstall', EXTENSION_ID, `via ${path.basename(cli)} --uninstall-extension`);
  if (!DRY) {
    const res = spawnSync(cli, ['--uninstall-extension', EXTENSION_ID], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (res.status !== 0) {
      warnings.push(`kiro --uninstall-extension exited ${res.status}: ${`${res.stdout || ''}${res.stderr || ''}`.trim().slice(0, 300)}`);
    }
  }
} else {
  warnings.push(`Could not find the Kiro CLI. Remove the extension "${EXTENSION_ID}" from the Extensions view.`);
}

if (HOOK_TARGET) {
  const hookFile = path.join(path.resolve(HOOK_TARGET), '.kiro', 'hooks', 'task-queue.json');
  if (fs.existsSync(hookFile)) {
    note('remove', hookFile, 'turn-boundary hooks');
    if (!DRY) fs.rmSync(hookFile, { force: true });
  } else {
    note('skip', hookFile, 'not present');
  }
}

const queuesDir = path.join(HOME_KIRO, 'queues');
if (DROP_STATE) {
  removeTree(queuesDir, 'all queued tasks, deleted on request');
} else if (fs.existsSync(queuesDir)) {
  note('keep', queuesDir, 'queued tasks preserved; pass --state to delete');
}

console.log(`\n${DRY ? 'Planned removals (nothing written):' : 'Done. Changes:'}\n`);
for (const line of changes) console.log(`  ${line}`);
if (warnings.length) {
  console.log('\nNotes:');
  for (const w of warnings) console.log(`  - ${w}`);
}
console.log('\nRestart Kiro so the extension unloads.\n');
