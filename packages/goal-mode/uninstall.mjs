#!/usr/bin/env node
/**
 * Remove the goal-mode pack.
 *
 *   node uninstall.mjs
 *   node uninstall.mjs --dry-run
 *   node uninstall.mjs --keep-state          # leave ~/.kiro/goals alone
 *   node uninstall.mjs --hook <workspace>    # also remove that project's hooks
 *   node uninstall.mjs --pin <workspace>     # also drop the project-level pin
 *
 * mcp.json is backed up before the "goalmode" entry is removed. Nothing else in
 * it is touched.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME_KIRO = path.join(os.homedir(), '.kiro');
const SERVER_KEY = 'goalmode';
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const KEEP_STATE = argv.includes('--keep-state');

function value(name) {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1] ?? null;
}

const HOOK_TARGET = value('--hook');
const PIN_TARGET = value('--pin');

const changes = [];

function removePath(target, label) {
  if (!fs.existsSync(target)) return;
  changes.push(`remove   ${target}  (${label})`);
  if (DRY) return;
  fs.rmSync(target, { recursive: true, force: true });
}

function dropServerKey(configPath, label) {
  if (!fs.existsSync(configPath)) return;
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.error(`${configPath} is not valid JSON (${err.message}). Remove the "${SERVER_KEY}" entry by hand.`);
    process.exit(1);
  }
  if (!config?.mcpServers?.[SERVER_KEY]) return;
  const backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  changes.push(`backup   ${backup}`);
  changes.push(`edit     ${configPath}  (${label})`);
  if (DRY) return;
  fs.copyFileSync(configPath, backup);
  delete config.mcpServers[SERVER_KEY];
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

removePath(path.join(HOME_KIRO, 'skills', 'goal'), '/goal skill');
removePath(path.join(HOME_KIRO, 'agents', 'goal-runner.md'), 'goal-runner agent');
removePath(path.join(HOME_KIRO, 'goal-mode'), 'MCP server');
if (!KEEP_STATE) removePath(path.join(HOME_KIRO, 'goals'), 'recorded goal state and history');

dropServerKey(path.join(HOME_KIRO, 'settings', 'mcp.json'), `drops mcpServers.${SERVER_KEY}`);

if (HOOK_TARGET) {
  const root = path.resolve(HOOK_TARGET);
  removePath(path.join(root, '.kiro', 'hooks', 'goal-mode.json'), 'workspace hooks');
  removePath(path.join(root, '.kiro', 'hooks', 'goal-continue.json'), 'stale auto-resume hook');
}

if (PIN_TARGET) {
  dropServerKey(path.join(path.resolve(PIN_TARGET), '.kiro', 'settings', 'mcp.json'), 'drops workspace pin');
}

console.log(`\n${DRY ? 'Planned removals (nothing written):' : 'Removed:'}\n`);
if (changes.length === 0) console.log('  nothing to do -- goal-mode is not installed');
for (const line of changes) console.log(`  ${line}`);
console.log(`
Workspace hooks and pins are only removed when you pass --hook / --pin with that
project path. Restart Kiro to drop the MCP connection.
`);
