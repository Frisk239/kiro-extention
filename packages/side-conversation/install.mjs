#!/usr/bin/env node
/**
 *   node install.mjs
 *   node install.mjs --dry-run
 *   node install.mjs --no-extension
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
const DRY = argv.includes('--dry-run');
const WITH_EXTENSION = !argv.includes('--no-extension');

const changes = [];
const warnings = [];

function note(action, target, detail = '') {
  changes.push(`${action.padEnd(10)} ${target}${detail ? `  (${detail})` : ''}`);
}

function findKiroCli() {
  const candidates = [
    process.env.KIRO_CLI,
    path.resolve(HERE, '..', '..', 'bin', process.platform === 'win32' ? 'kiro.cmd' : 'kiro'),
    process.platform === 'win32' ? 'C:\\Program Files\\Kiro\\bin\\kiro.cmd' : '/usr/local/bin/kiro',
    'D:\\Tools\\Kiro\\bin\\kiro.cmd',
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) || null;
}

const outFile = path.join(HERE, 'dist', 'kiro-side-conversation.vsix');
note(fs.existsSync(outFile) ? 'rebuild' : 'build', outFile, 'side conversation extension');

let vsix = { outFile, id: 'local.kiro-side-conversation', bytes: 0 };
if (!DRY) {
  vsix = packVsix({
    extensionDir: path.join(HERE, 'vscode-extension'),
    extra: [{ from: path.join(HERE, 'lib'), to: 'lib' }],
    outFile,
  });
}

if (WITH_EXTENSION && !DRY) {
  const cli = findKiroCli();
  if (!cli) {
    warnings.push('Kiro CLI not found. Install the vsix by hand: kiro --install-extension dist/kiro-side-conversation.vsix');
  } else {
    note('install', cli, vsix.id);
    const result = spawnSync(cli, ['--install-extension', outFile], { encoding: 'utf8' });
    if (result.status !== 0) {
      warnings.push(result.stderr || result.stdout || 'kiro --install-extension failed');
    }
  }
}

console.log(`\n${DRY ? 'Planned:' : 'Done:'}\n`);
for (const line of changes) console.log(`  ${line}`);
if (warnings.length) {
  console.log('\nWarnings:');
  for (const w of warnings) console.log(`  ${w}`);
}
console.log(`
Reload the Kiro window. In Agent Focus Mode run:
  Ctrl+Alt+B   or   Command Palette → Kiro Side: Open Side Conversation
`);
