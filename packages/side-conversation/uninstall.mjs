#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const KEEP_STATE = argv.includes('--keep-state');

const changes = [];
function note(line) {
  changes.push(line);
}

const cliCandidates = [
  process.env.KIRO_CLI,
  'D:\\Tools\\Kiro\\bin\\kiro.cmd',
  process.platform === 'win32' ? 'C:\\Program Files\\Kiro\\bin\\kiro.cmd' : '/usr/local/bin/kiro',
].filter(Boolean);
const cli = cliCandidates.find((c) => fs.existsSync(c));

if (cli && !DRY) {
  spawnSync(cli, ['--uninstall-extension', 'local.kiro-side-conversation'], { encoding: 'utf8' });
  note(`uninstall extension via ${cli}`);
} else {
  note('skip extension uninstall (no kiro cli or dry-run)');
}

if (!KEEP_STATE) {
  const state = path.join(os.homedir(), '.kiro', 'side-conversations');
  if (fs.existsSync(state)) {
    note(`remove ${state}`);
    if (!DRY) fs.rmSync(state, { recursive: true, force: true });
  }
}

console.log(`\n${DRY ? 'Planned:' : 'Removed:'}\n`);
for (const line of changes) console.log(`  ${line}`);
